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
  return text.replace(/`/g, '').replace(/[\r\n]+/g, ' ').trim();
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
