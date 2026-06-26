import * as vscode from 'vscode';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { EMOJI, Run, mapRun, branchArgsFor, classifyError, formatWhen } from './status';

const execFileAsync = promisify(execFile);

let statusBarItem: vscode.StatusBarItem;
let timer: NodeJS.Timeout | undefined;
let latestRunUrl: string | undefined;

export function activate(context: vscode.ExtensionContext) {
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.command = 'ghPipelineStatus.openRun';
  context.subscriptions.push(statusBarItem);
  statusBarItem.show();

  context.subscriptions.push(
    vscode.commands.registerCommand('ghPipelineStatus.refresh', () => refresh()),
    vscode.commands.registerCommand('ghPipelineStatus.openRun', () => {
      if (latestRunUrl) {
        vscode.env.openExternal(vscode.Uri.parse(latestRunUrl));
      } else {
        refresh();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('ghPipelineStatus')) {
        schedulePolling();
        refresh();
      }
    }),
  );

  schedulePolling();
  refresh();
}

export function deactivate() {
  if (timer) {
    clearInterval(timer);
  }
}

function getCwd(): string | undefined {
  const folders = vscode.workspace.workspaceFolders;
  return folders && folders.length > 0 ? folders[0].uri.fsPath : undefined;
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

async function refresh() {
  const cwd = getCwd();
  if (!cwd) {
    latestRunUrl = undefined;
    render(EMOJI.unknown, 'Open a folder containing a GitHub repository.');
    return;
  }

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
  const tooltip = new vscode.MarkdownString(
    [
      `**${run.workflowName}** — ${label}`,
      '',
      `${run.displayTitle}`,
      '',
      `Branch: \`${run.headBranch}\`${when ? `  ·  ${when}` : ''}`,
      '',
      '_Click to open this run on GitHub._',
    ].join('\n'),
  );
  tooltip.isTrusted = true;

  render(EMOJI[circle], tooltip, label);
}

function render(emoji: string, tooltip: string | vscode.MarkdownString, label = '') {
  const showText = vscode.workspace
    .getConfiguration('ghPipelineStatus')
    .get<boolean>('showText', false);
  statusBarItem.text = emoji + (showText && label ? ` ${label}` : '');
  statusBarItem.tooltip = tooltip;
}

async function currentBranch(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
    return stdout.trim();
  } catch {
    return undefined;
  }
}
