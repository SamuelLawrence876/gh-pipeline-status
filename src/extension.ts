import * as vscode from 'vscode';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import {
  EMOJI,
  Run,
  mapRun,
  branchArgsFor,
  classifyError,
  formatWhen,
  repoNameFromRemoteUrl,
  escapeMarkdown,
  escapeInlineCode,
  isHttpsUrl,
} from './status';

const execFileAsync = promisify(execFile);

let statusBarItem: vscode.StatusBarItem;
let timer: NodeJS.Timeout | undefined;
let editorDebounce: NodeJS.Timeout | undefined;
let latestRunUrl: string | undefined;

// The directory we run `gh`/`git` in (a folder inside the current repo), and the
// resolved repo top-level — used to skip redundant queries when you switch files
// within the same repo.
let currentCwd: string | undefined;
let currentRepoRoot: string | undefined;
let currentRepoLabel: string | undefined; // "owner/repo" shown in the tooltip

// The last file-backed directory we saw, so focusing a non-file editor (output
// panel, settings, etc.) keeps showing the repo you were just in rather than
// jumping back to the first workspace folder.
let lastFileDir: string | undefined;

// Orders overlapping updateContext() calls so a slower one that resolves late
// can't clobber the repo a newer one already committed. The background poll does
// NOT touch this — refresh() keys its own staleness off currentCwd instead, so a
// same-repo file switch never cancels a still-valid in-flight poll.
let contextSeq = 0;

// Whether the most recent refresh ended in an error, so we retry eagerly on the
// next same-repo editor change instead of waiting a whole poll interval.
let lastRefreshErrored = false;

export function activate(context: vscode.ExtensionContext) {
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.command = 'ghPipelineStatus.openRun';
  context.subscriptions.push(statusBarItem);
  statusBarItem.show();

  context.subscriptions.push(
    vscode.commands.registerCommand('ghPipelineStatus.refresh', () => void updateContext(true)),
    vscode.commands.registerCommand('ghPipelineStatus.openRun', () => {
      if (latestRunUrl && isHttpsUrl(latestRunUrl)) {
        void vscode.env.openExternal(vscode.Uri.parse(latestRunUrl));
      } else {
        void updateContext(true);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('ghPipelineStatus')) {
        schedulePolling();
        void updateContext(true);
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      if (editorDebounce) {
        clearTimeout(editorDebounce);
      }
      editorDebounce = setTimeout(() => void updateContext(false), 300);
    }),
  );

  schedulePolling();
  void updateContext(true);
}

export function deactivate() {
  if (timer) {
    clearInterval(timer);
  }
  if (editorDebounce) {
    clearTimeout(editorDebounce);
  }
}

/** Directory of the file in the active editor (if it's a real on-disk file). */
function activeFileDir(): string | undefined {
  const doc = vscode.window.activeTextEditor?.document;
  if (doc && doc.uri.scheme === 'file') {
    return path.dirname(doc.uri.fsPath);
  }
  return undefined;
}

/**
 * Where to look for a repo: the active file's folder, else the last file we saw,
 * else the first workspace folder. Falling back to `lastFileDir` means focusing a
 * non-file editor (output panel, settings, an extension webview) keeps showing the
 * repo you were just editing instead of snapping to `workspaceFolders[0]`.
 */
function pickCwd(): string | undefined {
  const fromEditor = activeFileDir();
  if (fromEditor) {
    lastFileDir = fromEditor;
    return fromEditor;
  }
  if (lastFileDir) {
    return lastFileDir;
  }
  const folders = vscode.workspace.workspaceFolders;
  return folders && folders.length > 0 ? folders[0].uri.fsPath : undefined;
}

/**
 * Work out which repo we're in based on the active file, and refresh the status.
 * When `force` is false, we skip the network call if we're still in the same repo.
 */
async function updateContext(force: boolean) {
  const seq = ++contextSeq;
  const dir = pickCwd();
  if (!dir) {
    currentCwd = undefined;
    currentRepoRoot = undefined;
    currentRepoLabel = undefined;
    latestRunUrl = undefined;
    lastRefreshErrored = false;
    render(EMOJI.unknown, 'Open a file inside a GitHub repository.');
    return;
  }

  const root = await gitTopLevel(dir);
  if (seq !== contextSeq) {
    return; // a newer updateContext superseded us while we resolved the repo
  }
  // Same repo and the last refresh succeeded — nothing to do. (If it errored, fall
  // through so a transient failure recovers on the next editor switch.) Crucially
  // we take this no-op path without disturbing any in-flight poll refresh.
  if (!force && root === currentRepoRoot && !lastRefreshErrored) {
    return;
  }

  const label = await repoLabel(dir, root);
  if (seq !== contextSeq) {
    return;
  }

  currentCwd = dir;
  currentRepoRoot = root;
  currentRepoLabel = label;
  await refresh();
}

async function refresh() {
  const cwd = currentCwd;
  if (!cwd) {
    return;
  }

  try {
    const branch = await currentBranch(cwd);
    if (cwd !== currentCwd) {
      return; // repo switched under us — let the new repo's refresh paint
    }
    const branchArgs = branchArgsFor(
      vscode.workspace.getConfiguration('ghPipelineStatus').get<string>('branch', ''),
      branch,
    );

    const { stdout } = await execFileAsync(
      'gh',
      [
        'run',
        'list',
        '--limit',
        '1',
        ...branchArgs,
        '--json',
        'databaseId,status,conclusion,displayTitle,workflowName,url,headBranch,createdAt',
      ],
      { cwd },
    );
    if (cwd !== currentCwd) {
      return; // user switched repos while gh was running — don't paint stale data
    }

    const runs: Run[] = JSON.parse(stdout);
    if (!Array.isArray(runs) || runs.length === 0) {
      latestRunUrl = undefined;
      lastRefreshErrored = false;
      render(EMOJI.unknown, 'No workflow runs found for this repository/branch yet.');
      return;
    }

    lastRefreshErrored = false;
    applyRun(runs[0]);
  } catch (err: unknown) {
    if (cwd !== currentCwd) {
      return;
    }
    latestRunUrl = undefined;
    lastRefreshErrored = true;
    const { circle, tooltip } = classifyError(err);
    render(EMOJI[circle], tooltip);
  }
}

function applyRun(run: Run) {
  latestRunUrl = run.url;
  const { circle, label } = mapRun(run);

  const when = formatWhen(run.createdAt, Date.now());
  // Everything interpolated here comes from `gh` (commit titles, branch names,
  // workflow names) and is attacker-controllable by anyone who can push to the
  // repo, so escape it before it lands in the Markdown tooltip.
  const body = [
    `**${escapeMarkdown(run.workflowName)}** — ${escapeMarkdown(label)}`,
    '',
    `${escapeMarkdown(run.displayTitle)}`,
    '',
    `Branch: \`${escapeInlineCode(run.headBranch)}\`${when ? `  ·  ${when}` : ''}`,
    '',
    '_Click to open this run on GitHub._',
  ].join('\n');

  render(EMOJI[circle], body, label);
}

/** Build the tooltip (repo header + body) and update the status bar item. */
function render(emoji: string, body: string, label = '') {
  const showText = vscode.workspace
    .getConfiguration('ghPipelineStatus')
    .get<boolean>('showText', false);
  statusBarItem.text = emoji + (showText && label ? ` ${label}` : '');

  // Note: isTrusted is intentionally left false. The tooltip has no command:
  // links of its own (the click is wired through statusBarItem.command), so
  // trusting it would only let attacker-controlled run metadata inject one.
  const md = new vscode.MarkdownString();
  if (currentRepoLabel) {
    md.appendMarkdown(`📁 \`${escapeInlineCode(currentRepoLabel)}\`\n\n---\n\n`);
  }
  md.appendMarkdown(body);
  statusBarItem.tooltip = md;
}

/** Resolve "owner/repo" from the remote, falling back to the repo folder name. */
async function repoLabel(dir: string, root: string | undefined): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], { cwd: dir });
    const name = repoNameFromRemoteUrl(stdout);
    if (name) {
      return name;
    }
  } catch {
    // no origin remote — fall back below
  }
  return root ? path.basename(root) : undefined;
}

function schedulePolling() {
  if (timer) {
    clearInterval(timer);
  }
  const seconds = vscode.workspace
    .getConfiguration('ghPipelineStatus')
    .get<number>('pollInterval', 60);
  timer = setInterval(() => refresh(), Math.max(10, seconds) * 1000);
}

async function gitTopLevel(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function currentBranch(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
    return stdout.trim();
  } catch {
    return undefined;
  }
}
