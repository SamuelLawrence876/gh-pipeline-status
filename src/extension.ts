import * as vscode from 'vscode';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import {
  Run,
  Circle,
  Aggregate,
  BarStyle,
  branchArgsFor,
  workflowArgsFor,
  classifyError,
  repoNameFromRemoteUrl,
  escapeInlineCode,
  isHttpsUrl,
  aggregateRuns,
  buildTooltipBody,
  shortStatus,
  humanizeLabel,
  failureMessage,
  barStyle,
  BAR_ERROR,
  BAR_IDLE,
} from './status';

const execFileAsync = promisify(execFile);

let statusBarItem: vscode.StatusBarItem;
let timer: NodeJS.Timeout | undefined;
let editorDebounce: NodeJS.Timeout | undefined;
let latestRunUrl: string | undefined;
let stopped = false; // set on deactivate so a settling poll tick doesn't re-arm
let wasFocused = false; // to refresh only on an actual unfocused -> focused edge

// Single-flight state for refresh(): never run two `gh` queries at once; if a
// refresh is requested while one is in flight, run exactly one more afterwards
// (so a repo switch mid-flight still gets painted).
let refreshing = false;
let refreshRequested = false;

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

// Last seen worst-status per repo+branch+workflow scope, so we only toast on an
// actual transition INTO failure (never when merely focusing an already-red repo).
const lastConclusions = new Map<string, Circle>();

function config() {
  return vscode.workspace.getConfiguration('ghPipelineStatus');
}

export function activate(context: vscode.ExtensionContext) {
  stopped = false;
  statusBarItem = vscode.window.createStatusBarItem(
    'ghPipelineStatus.status',
    vscode.StatusBarAlignment.Left,
    100,
  );
  statusBarItem.name = 'GH Pipeline Status';
  statusBarItem.command = 'ghPipelineStatus.openRun';
  context.subscriptions.push(statusBarItem);
  statusBarItem.show();

  context.subscriptions.push(
    vscode.commands.registerCommand('ghPipelineStatus.refresh', () => void updateContext(true)),
    vscode.commands.registerCommand('ghPipelineStatus.openRun', () => {
      if (latestRunUrl && isHttpsUrl(latestRunUrl)) {
        void vscode.env.openExternal(vscode.Uri.parse(latestRunUrl));
      } else {
        // No run to open yet — give a visible cue while we re-check.
        void vscode.window.withProgress(
          { location: vscode.ProgressLocation.Window, title: 'GH Pipeline: checking…' },
          () => updateContext(true),
        );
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
    vscode.window.onDidChangeWindowState((state) => {
      // Only catch up on a real unfocused -> focused transition; the event also
      // fires on activity/idle toggles while the window stays focused.
      if (state.focused && !wasFocused) {
        void refresh();
      }
      wasFocused = state.focused;
    }),
  );

  wasFocused = vscode.window.state.focused;
  schedulePolling();
  void updateContext(true);
}

export function deactivate() {
  stopped = true;
  if (timer) {
    clearTimeout(timer);
    timer = undefined;
  }
  if (editorDebounce) {
    clearTimeout(editorDebounce);
    editorDebounce = undefined;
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
    render(BAR_IDLE, 'Open a file inside a GitHub repository.', '', 'no repository open');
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

/**
 * Single-flight wrapper: coalesces concurrent callers (poll tick, editor switch,
 * focus, config change, manual refresh) so at most one `gh` query runs at a time,
 * while still re-running once if a request arrives mid-flight (e.g. a repo switch).
 */
async function refresh() {
  if (refreshing) {
    refreshRequested = true;
    return;
  }
  refreshing = true;
  try {
    do {
      refreshRequested = false;
      await runRefresh();
    } while (refreshRequested);
  } finally {
    refreshing = false;
  }
}

async function runRefresh() {
  const cwd = currentCwd;
  if (!cwd) {
    return;
  }

  try {
    const branch = await currentBranch(cwd);
    if (cwd !== currentCwd) {
      return; // repo switched under us — let the new repo's refresh paint
    }
    const cfg = config();
    const args = [
      'run',
      'list',
      // A single bounded query (best-effort): the latest-per-workflow aggregation
      // only sees workflows whose latest run falls in this window. 100 covers the
      // realistic branch-scoped case without the cost of an N+1 per-workflow fetch.
      '--limit',
      '100',
      ...branchArgsFor(cfg.get<string>('branch', ''), branch),
      ...workflowArgsFor(cfg.get<string>('workflow', '')),
      '--json',
      'databaseId,status,conclusion,displayTitle,workflowName,workflowDatabaseId,url,headBranch,createdAt',
    ];

    const { stdout } = await execFileAsync('gh', args, { cwd });
    if (cwd !== currentCwd) {
      return; // user switched repos while gh was running — don't paint stale data
    }

    const runs: unknown = JSON.parse(stdout);
    const agg = Array.isArray(runs) ? aggregateRuns(runs as Run[]) : undefined;
    if (!agg) {
      latestRunUrl = undefined;
      lastRefreshErrored = false;
      render(BAR_IDLE, 'No workflow runs found for this repository/branch yet.', '', 'no runs yet');
      return;
    }

    lastRefreshErrored = false;
    applyAggregate(agg);

    // Only track failure transitions when we have a stable repo identity. The key
    // includes the branch and workflow filter so changing either starts fresh (no
    // spurious toast for a pre-existing failure) instead of reusing the old scope.
    if (currentRepoRoot) {
      const trackBranch = cfg.get<string>('branch', '').trim() || branch || '';
      const trackWorkflow = cfg.get<string>('workflow', '').trim();
      // JSON.stringify gives an unambiguous (collision-proof) composite key.
      maybeNotify(agg, JSON.stringify([currentRepoRoot, trackBranch, trackWorkflow]), cfg);
    }
  } catch (err: unknown) {
    if (cwd !== currentCwd) {
      return;
    }
    latestRunUrl = undefined;
    lastRefreshErrored = true;
    const { label, tooltip } = classifyError(err);
    render(BAR_ERROR, tooltip, label, label);
  }
}

function applyAggregate(agg: Aggregate) {
  latestRunUrl = agg.primary.url;
  const a11y =
    agg.failing > 0 && agg.total > 1
      ? `${agg.failing} of ${agg.total} workflows failing`
      : humanizeLabel(agg.label);
  render(barStyle(agg.circle), buildTooltipBody(agg, Date.now()), shortStatus(agg), a11y);
}

/** Toast once when a repo+branch+workflow scope transitions into failure. */
function maybeNotify(agg: Aggregate, key: string, cfg: vscode.WorkspaceConfiguration) {
  const prev = lastConclusions.get(key);
  lastConclusions.set(key, agg.circle);
  if (!cfg.get<boolean>('notifyOnFailure', true)) {
    return;
  }
  if (agg.circle !== 'failure' || prev === undefined || prev === 'failure') {
    return; // only fire on an actual non-failure -> failure transition
  }
  const url = agg.primary.url;
  void vscode.window.showWarningMessage(failureMessage(agg), 'Open run').then((choice) => {
    if (choice === 'Open run' && isHttpsUrl(url)) {
      void vscode.env.openExternal(vscode.Uri.parse(url));
    }
  });
}

/** Apply a bar style + tooltip + accessibility label to the status bar item. */
function render(bar: BarStyle, body: string, short: string, a11y: string) {
  const showText = config().get<boolean>('showText', false);
  statusBarItem.text = bar.icon + (showText && short ? ` ${short}` : '');
  statusBarItem.color = bar.color ? new vscode.ThemeColor(bar.color) : undefined;
  statusBarItem.backgroundColor =
    bar.background === 'error'
      ? new vscode.ThemeColor('statusBarItem.errorBackground')
      : bar.background === 'warning'
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
  statusBarItem.accessibilityInformation = {
    label: `GitHub Actions${currentRepoLabel ? ` ${currentRepoLabel}` : ''}: ${a11y || 'status'}`,
  };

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

/**
 * Arm the next poll. Uses a self-rescheduling setTimeout (armed only after the
 * previous tick fully settles) so a slow `gh` call can never let ticks stack up.
 */
function schedulePolling() {
  if (timer) {
    clearTimeout(timer);
    timer = undefined;
  }
  if (stopped) {
    return;
  }
  const seconds = Math.max(10, config().get<number>('pollInterval', 60));
  timer = setTimeout(() => void pollTick(), seconds * 1000);
}

async function pollTick() {
  timer = undefined;
  // Don't poll the network while the window is in the background; onDidChangeWindowState
  // triggers an immediate catch-up refresh when focus returns.
  if (vscode.window.state.focused) {
    await refresh();
  }
  schedulePolling(); // arm the next tick only now that this one has settled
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
