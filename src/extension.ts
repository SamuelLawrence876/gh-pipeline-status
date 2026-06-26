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

export function activate(context: vscode.ExtensionContext) {
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.command = 'ghPipelineStatus.openRun';
  context.subscriptions.push(statusBarItem);
  statusBarItem.show();

  context.subscriptions.push(
    vscode.commands.registerCommand('ghPipelineStatus.refresh', () => updateContext(true)),
    vscode.commands.registerCommand('ghPipelineStatus.openRun', () => {
      if (latestRunUrl) {
        vscode.env.openExternal(vscode.Uri.parse(latestRunUrl));
      } else {
        updateContext(true);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('ghPipelineStatus')) {
        schedulePolling();
        updateContext(true);
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      if (editorDebounce) {
        clearTimeout(editorDebounce);
      }
      editorDebounce = setTimeout(() => updateContext(false), 300);
    }),
  );

  schedulePolling();
  updateContext(true);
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

/** Where to look for a repo: the active file's folder, else the first workspace folder. */
function pickCwd(): string | undefined {
  const fromEditor = activeFileDir();
  if (fromEditor) {
    return fromEditor;
  }
  const folders = vscode.workspace.workspaceFolders;
  return folders && folders.length > 0 ? folders[0].uri.fsPath : undefined;
}

/**
 * Work out which repo we're in based on the active file, and refresh the status.
 * When `force` is false, we skip the network call if we're still in the same repo.
 */
async function updateContext(force: boolean) {
  const dir = pickCwd();
  if (!dir) {
    currentCwd = undefined;
    currentRepoRoot = undefined;
    currentRepoLabel = undefined;
    latestRunUrl = undefined;
    render(EMOJI.unknown, 'Open a file inside a GitHub repository.');
    return;
  }

  const root = await gitTopLevel(dir);
  if (!force && root === currentRepoRoot) {
    return; // same repo (or same "not a repo") — nothing changed
  }

  currentCwd = dir;
  currentRepoRoot = root;
  currentRepoLabel = await repoLabel(dir, root);
  await refresh();
}

async function refresh() {
  if (!currentCwd) {
    return;
  }
  const cwd = currentCwd;

  try {
    const branchArgs = branchArgsFor(
      vscode.workspace.getConfiguration('ghPipelineStatus').get<string>('branch', ''),
      await currentBranch(cwd),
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

    const runs: Run[] = JSON.parse(stdout);
    if (!Array.isArray(runs) || runs.length === 0) {
      latestRunUrl = undefined;
      render(EMOJI.unknown, 'No workflow runs found for this repository/branch yet.');
      return;
    }

    applyRun(runs[0]);
  } catch (err: unknown) {
    latestRunUrl = undefined;
    const { circle, tooltip } = classifyError(err);
    render(EMOJI[circle], tooltip);
  }
}

function applyRun(run: Run) {
  latestRunUrl = run.url;
  const { circle, label } = mapRun(run);

  const when = formatWhen(run.createdAt, Date.now());
  const body = [
    `**${run.workflowName}** — ${label}`,
    '',
    `${run.displayTitle}`,
    '',
    `Branch: \`${run.headBranch}\`${when ? `  ·  ${when}` : ''}`,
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

  const md = new vscode.MarkdownString();
  md.isTrusted = true;
  if (currentRepoLabel) {
    md.appendMarkdown(`📁 \`${currentRepoLabel}\`\n\n---\n\n`);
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
