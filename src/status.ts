// Pure, dependency-free logic for the extension.
// Kept separate from extension.ts (which imports `vscode`) so it can be unit-tested
// with plain Node, without spinning up an Extension Host.

export type Circle = 'success' | 'failure' | 'pending' | 'neutral' | 'unknown';

export const EMOJI: Record<Circle, string> = {
  success: '🟢',
  failure: '🔴',
  pending: '🟡',
  neutral: '⚪',
  unknown: '⚪',
};

export interface Run {
  databaseId: number;
  status: string; // queued | in_progress | completed | waiting | requested | pending
  conclusion: string | null; // success | failure | cancelled | skipped | ...
  displayTitle: string;
  workflowName: string;
  workflowDatabaseId?: number; // identifies the workflow file (name is not unique)
  url: string;
  headBranch: string;
  createdAt: string;
}

/** Map a GitHub Actions run to a circle + short label. */
export function mapRun(run: Pick<Run, 'status' | 'conclusion'>): {
  circle: Circle;
  label: string;
} {
  if (run.status !== 'completed') {
    return { circle: 'pending', label: run.status };
  }
  switch (run.conclusion) {
    case 'success':
      return { circle: 'success', label: 'success' };
    case 'failure':
    case 'timed_out':
    case 'startup_failure':
      return { circle: 'failure', label: run.conclusion };
    default:
      // cancelled, skipped, neutral, action_required, stale, null
      return { circle: 'neutral', label: run.conclusion ?? 'completed' };
  }
}

/** Severity order for picking the "worst" status across workflows (lower = worse). */
const CIRCLE_RANK: Record<Circle, number> = {
  failure: 0,
  pending: 1,
  neutral: 2,
  unknown: 3,
  success: 4,
};

export interface WorkflowStatus {
  name: string;
  circle: Circle;
  label: string;
  run: Run;
}

export interface Aggregate {
  circle: Circle; // the worst status across all workflows
  label: string; // the worst workflow's raw label
  primary: Run; // the run a click should open (the worst one, else the latest)
  total: number; // number of distinct workflows
  failing: number; // how many are currently failing
  workflows: WorkflowStatus[]; // latest run per workflow, newest-first
}

/**
 * Collapse a newest-first list of runs (as `gh run list` returns) into one status.
 * Keeps the latest run per workflow so a passing run can't hide a failing sibling,
 * and surfaces the worst status across them.
 */
export function aggregateRuns(runs: Run[]): Aggregate | undefined {
  if (runs.length === 0) {
    return undefined;
  }
  const seen = new Set<string>();
  const workflows: WorkflowStatus[] = [];
  for (const run of runs) {
    // Key on the workflow's database id where available — two workflow files can
    // share the same display `name:`, so deduping by name alone could drop one.
    const key = run.workflowDatabaseId != null ? `#${run.workflowDatabaseId}` : run.workflowName;
    if (seen.has(key)) {
      continue; // runs are newest-first, so the first per workflow is the latest
    }
    seen.add(key);
    const { circle, label } = mapRun(run);
    workflows.push({ name: run.workflowName, circle, label, run });
  }

  let worst = workflows[0];
  for (const w of workflows) {
    if (CIRCLE_RANK[w.circle] < CIRCLE_RANK[worst.circle]) {
      worst = w;
    }
  }

  return {
    circle: worst.circle,
    label: worst.label,
    primary: worst.run,
    total: workflows.length,
    failing: workflows.filter((w) => w.circle === 'failure').length,
    workflows,
  };
}

/** Turn a raw gh enum (`in_progress`, `startup_failure`) into display text. */
export function humanizeLabel(label: string): string {
  const spaced = label.replace(/_/g, ' ').trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : spaced;
}

/** How a status bar item should look for a given circle. */
export interface BarStyle {
  icon: string; // a codicon, e.g. '$(circle-filled)'
  color?: string; // ThemeColor id for statusBarItem.color
  background?: 'error' | 'warning'; // maps to statusBarItem.backgroundColor
}

/** Bar style for a real run outcome. Keeps the traffic-light circle motif. */
export function barStyle(circle: Circle): BarStyle {
  switch (circle) {
    case 'success':
      return { icon: '$(circle-filled)', color: 'charts.green' };
    case 'failure':
      // The whole pill goes red (errorBackground) — the strongest "look here" cue.
      return { icon: '$(circle-filled)', background: 'error' };
    case 'pending':
      return { icon: '$(sync~spin)', color: 'charts.yellow' };
    case 'neutral':
      return { icon: '$(circle-outline)' };
    case 'unknown':
      return { icon: '$(circle-outline)' };
  }
}

/** Bar style for an actionable problem (no gh, not authed, no repo). */
export const BAR_ERROR: BarStyle = { icon: '$(warning)', background: 'warning' };

/** Bar style for a benign "nothing to show" state (no runs, no file open). */
export const BAR_IDLE: BarStyle = { icon: '$(circle-outline)' };

/** Build the hover tooltip body (Markdown) for an aggregated status. */
export function buildTooltipBody(agg: Aggregate, now: number): string {
  if (agg.workflows.length === 1) {
    const w = agg.workflows[0];
    const when = formatWhen(w.run.createdAt, now);
    return [
      `**${escapeMarkdown(w.name)}** — ${escapeMarkdown(humanizeLabel(w.label))}`,
      '',
      escapeMarkdown(w.run.displayTitle),
      '',
      `Branch: \`${escapeInlineCode(w.run.headBranch)}\`${when ? `  ·  ${when}` : ''}`,
      '',
      '_Click to open this run on GitHub._',
    ].join('\n');
  }

  const header =
    agg.failing > 0
      ? `**${agg.failing} of ${agg.total} workflows failing**`
      : `**${agg.total} workflows**`;
  const lines = agg.workflows.map((w) => {
    const when = formatWhen(w.run.createdAt, now);
    return `${EMOJI[w.circle]} **${escapeMarkdown(w.name)}** — ${escapeMarkdown(
      humanizeLabel(w.label),
    )} · \`${escapeInlineCode(w.run.headBranch)}\`${when ? ` · ${when}` : ''}`;
  });
  const footer =
    agg.failing > 0 ? '_Click to open the failing run._' : '_Click to open the latest run._';
  return [header, '', ...lines, '', footer].join('\n');
}

/** Short status text for the status bar (when showText is on). */
export function shortStatus(agg: Aggregate): string {
  if (agg.failing > 0 && agg.total > 1) {
    return `${agg.failing}/${agg.total} failing`;
  }
  return humanizeLabel(agg.label);
}

/** The `--workflow` filter args for `gh run list`, from the user's setting. */
export function workflowArgsFor(setting: string): string[] {
  const s = setting.trim();
  return s ? ['--workflow', s] : [];
}

/** The failure-notification text, naming the actual failing workflow(s). */
export function failureMessage(agg: Aggregate): string {
  if (agg.failing > 1) {
    // With branch:"*" the failing runs can span branches, so only name a branch
    // when they all share one (otherwise "on <branch>" would be misleading).
    const branches = new Set(
      agg.workflows.filter((w) => w.circle === 'failure').map((w) => w.run.headBranch),
    );
    const where = branches.size === 1 ? ` on ${agg.primary.headBranch}` : '';
    return `${agg.failing} of ${agg.total} workflows failing${where}`;
  }
  return `${agg.primary.workflowName} failed on ${agg.primary.headBranch}`;
}

/**
 * Decide the `--branch` args for `gh run list` from the user's setting and the
 * detected current branch.
 *  - "*"           → all branches (no filter)
 *  - "<name>"      → that branch
 *  - "" (empty)    → the current branch, unless detached / unknown
 */
export function branchArgsFor(setting: string, currentBranch: string | undefined): string[] {
  const s = setting.trim();
  if (s === '*') {
    return [];
  }
  if (s !== '') {
    return ['--branch', s];
  }
  if (currentBranch && currentBranch !== 'HEAD') {
    return ['--branch', currentBranch];
  }
  return [];
}

export interface ErrorInfo {
  circle: Circle;
  label: string;
  tooltip: string;
}

/** Turn an exec error from `gh` into a user-facing circle + explanation. */
export function classifyError(err: unknown): ErrorInfo {
  const e = err as { code?: string; stderr?: string; message?: string };
  const text = `${e?.stderr ?? ''} ${e?.message ?? ''}`.toLowerCase();

  if (e?.code === 'ENOENT' || text.includes('command not found')) {
    return {
      circle: 'unknown',
      label: 'no gh',
      tooltip: 'GitHub CLI (gh) not found on PATH. Install it from https://cli.github.com.',
    };
  }
  if (text.includes('not logged') || text.includes('authentication') || text.includes('gh auth')) {
    return {
      circle: 'unknown',
      label: 'auth',
      tooltip: 'Not authenticated. Run `gh auth login` in a terminal, then refresh.',
    };
  }
  if (
    text.includes('no git remotes') ||
    text.includes('not a git repository') ||
    text.includes('could not determine')
  ) {
    return {
      circle: 'unknown',
      label: 'no repo',
      tooltip: 'No GitHub repository detected in this folder.',
    };
  }
  return {
    circle: 'unknown',
    label: 'error',
    // The raw gh stderr/message can echo branch names, URLs or parse output, so
    // escape it before it lands (unescaped) in the Markdown tooltip via render().
    tooltip: `gh error: ${escapeMarkdown((e?.stderr || e?.message || 'unknown').toString().trim())}`,
  };
}

/**
 * Extract `owner/repo` from a git remote URL.
 * Handles https, scp-style ssh (`git@host:owner/repo`) and `ssh://` forms.
 * Returns undefined if it can't find a two-segment path.
 */
export function repoNameFromRemoteUrl(url: string): string | undefined {
  const cleaned = url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  const m = cleaned.match(/[:/]([^/:]+\/[^/]+)$/);
  return m ? m[1] : undefined;
}

/**
 * Escape characters that have structural meaning in Markdown, so that
 * attacker-controllable strings (commit titles, branch names, workflow names)
 * rendered in the hover tooltip can't inject links, code spans, emphasis,
 * headings, tables, raw HTML, or — historically — `command:` links.
 */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+.!|<>~-]/g, '\\$&');
}

/**
 * Make a string safe to drop inside a Markdown inline code span (between
 * backticks). Backslash escapes are NOT processed inside code spans, so the only
 * way out of one is a literal backtick — strip those, plus newlines that would
 * break the span across lines.
 */
export function escapeInlineCode(text: string): string {
  return text
    .replace(/`/g, '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

/** True only if `url` parses as an `https:` URL. Used to gate `openExternal`. */
export function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/** Human-friendly age of an ISO timestamp relative to `now` (ms). */
export function formatWhen(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) {
    return '';
  }
  const mins = Math.floor((now - t) / 60000);
  if (mins < 1) {
    return 'just now';
  }
  if (mins < 60) {
    return `${mins}m ago`;
  }
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  return `${Math.floor(hours / 24)}d ago`;
}
