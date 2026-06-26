import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mapRun,
  branchArgsFor,
  classifyError,
  formatWhen,
  repoNameFromRemoteUrl,
  escapeMarkdown,
  escapeInlineCode,
  isHttpsUrl,
  aggregateRuns,
  humanizeLabel,
  barStyle,
  buildTooltipBody,
  shortStatus,
  workflowArgsFor,
  failureMessage,
  Run,
} from '../status';

function makeRun(over: Partial<Run> = {}): Run {
  return {
    databaseId: 1,
    status: 'completed',
    conclusion: 'success',
    displayTitle: 'Some commit',
    workflowName: 'CI',
    url: 'https://github.com/o/r/actions/runs/1',
    headBranch: 'main',
    createdAt: '2026-01-01T00:00:00Z',
    ...over,
  };
}

test('mapRun: in-progress run is pending', () => {
  assert.deepEqual(mapRun({ status: 'in_progress', conclusion: null }), {
    circle: 'pending',
    label: 'in_progress',
  });
});

test('mapRun: queued run is pending', () => {
  assert.equal(mapRun({ status: 'queued', conclusion: null }).circle, 'pending');
});

test('mapRun: completed + success is green', () => {
  assert.deepEqual(mapRun({ status: 'completed', conclusion: 'success' }), {
    circle: 'success',
    label: 'success',
  });
});

test('mapRun: completed + failure is red', () => {
  assert.equal(mapRun({ status: 'completed', conclusion: 'failure' }).circle, 'failure');
  assert.equal(mapRun({ status: 'completed', conclusion: 'timed_out' }).circle, 'failure');
  assert.equal(mapRun({ status: 'completed', conclusion: 'startup_failure' }).circle, 'failure');
});

test('mapRun: cancelled/skipped/null are neutral', () => {
  assert.equal(mapRun({ status: 'completed', conclusion: 'cancelled' }).circle, 'neutral');
  assert.equal(mapRun({ status: 'completed', conclusion: 'skipped' }).circle, 'neutral');
  assert.equal(mapRun({ status: 'completed', conclusion: null }).circle, 'neutral');
});

test('branchArgsFor: "*" means all branches (no filter)', () => {
  assert.deepEqual(branchArgsFor('*', 'main'), []);
});

test('branchArgsFor: explicit name pins that branch', () => {
  assert.deepEqual(branchArgsFor('release', 'main'), ['--branch', 'release']);
});

test('branchArgsFor: empty uses the current branch', () => {
  assert.deepEqual(branchArgsFor('', 'feature/x'), ['--branch', 'feature/x']);
});

test('branchArgsFor: empty + detached/unknown falls back to all', () => {
  assert.deepEqual(branchArgsFor('', 'HEAD'), []);
  assert.deepEqual(branchArgsFor('', undefined), []);
});

test('classifyError: missing gh binary', () => {
  assert.equal(classifyError({ code: 'ENOENT' }).label, 'no gh');
});

test('classifyError: not authenticated', () => {
  assert.equal(classifyError({ stderr: 'You are not logged into any GitHub hosts' }).label, 'auth');
});

test('classifyError: no repo', () => {
  assert.equal(classifyError({ stderr: 'no git remotes found' }).label, 'no repo');
});

test('classifyError: generic error falls through', () => {
  assert.equal(classifyError({ stderr: 'boom' }).label, 'error');
});

test('classifyError: escapes markdown in the raw error tooltip', () => {
  const info = classifyError({ stderr: 'failed on [x](https://evil.example)' });
  assert.equal(info.label, 'error');
  // The link syntax must not survive into the (untrusted) Markdown tooltip.
  assert.ok(!/\[[^\]]*\]\([^)]*\)/.test(info.tooltip));
  assert.ok(info.tooltip.startsWith('gh error: '));
});

test('formatWhen: recent is "just now"', () => {
  const now = Date.parse('2026-01-01T00:00:30Z');
  assert.equal(formatWhen('2026-01-01T00:00:00Z', now), 'just now');
});

test('formatWhen: minutes, hours, days', () => {
  const base = Date.parse('2026-01-02T00:00:00Z');
  assert.equal(formatWhen('2026-01-01T23:55:00Z', base), '5m ago');
  assert.equal(formatWhen('2026-01-01T22:00:00Z', base), '2h ago');
  assert.equal(formatWhen('2025-12-30T00:00:00Z', base), '3d ago');
});

test('formatWhen: invalid date is empty', () => {
  assert.equal(formatWhen('not-a-date', 0), '');
});

test('repoNameFromRemoteUrl: https with .git', () => {
  assert.equal(
    repoNameFromRemoteUrl('https://github.com/SamuelLawrence876/gh-pipeline-status.git'),
    'SamuelLawrence876/gh-pipeline-status',
  );
});

test('repoNameFromRemoteUrl: scp-style ssh', () => {
  assert.equal(repoNameFromRemoteUrl('git@github.com:Owner/Repo.git'), 'Owner/Repo');
});

test('repoNameFromRemoteUrl: ssh:// url', () => {
  assert.equal(repoNameFromRemoteUrl('ssh://git@github.com/Owner/Repo.git'), 'Owner/Repo');
});

test('repoNameFromRemoteUrl: trailing slash, no .git', () => {
  assert.equal(repoNameFromRemoteUrl('https://github.com/Owner/Repo/'), 'Owner/Repo');
});

test('repoNameFromRemoteUrl: unparseable returns undefined', () => {
  assert.equal(repoNameFromRemoteUrl('not-a-url'), undefined);
});

test('escapeMarkdown: neutralises a command-link injection in a commit title', () => {
  const malicious = '[click me](command:workbench.action.terminal.new)';
  const escaped = escapeMarkdown(malicious);
  // No unescaped link syntax survives, so Markdown renders it as inert text.
  assert.ok(!/\[[^\]]*\]\([^)]*\)/.test(escaped));
  assert.ok(escaped.includes('\\['));
  assert.ok(escaped.includes('\\('));
});

test('escapeMarkdown: escapes emphasis, code, html and heading characters', () => {
  assert.equal(escapeMarkdown('*x*'), '\\*x\\*');
  assert.equal(escapeMarkdown('`x`'), '\\`x\\`');
  assert.equal(escapeMarkdown('<img>'), '\\<img\\>');
  assert.equal(escapeMarkdown('# h'), '\\# h');
});

test('escapeMarkdown: leaves plain text untouched', () => {
  assert.equal(escapeMarkdown('Fix the thing'), 'Fix the thing');
});

test('escapeInlineCode: strips backticks that would break out of the span', () => {
  assert.equal(escapeInlineCode('main`](command:x)'), 'main](command:x)');
});

test('escapeInlineCode: collapses newlines and trims', () => {
  assert.equal(escapeInlineCode('  feature/\r\nx  '), 'feature/ x');
});

test('isHttpsUrl: accepts https, rejects everything else', () => {
  assert.equal(isHttpsUrl('https://github.com/o/r/actions/runs/1'), true);
  assert.equal(isHttpsUrl('http://github.com'), false);
  assert.equal(isHttpsUrl('command:workbench.action.terminal.new'), false);
  assert.equal(isHttpsUrl('file:///etc/passwd'), false);
  assert.equal(isHttpsUrl('not a url'), false);
});

test('aggregateRuns: empty list is undefined', () => {
  assert.equal(aggregateRuns([]), undefined);
});

test('aggregateRuns: keeps the latest run per workflow (newest-first input)', () => {
  const agg = aggregateRuns([
    makeRun({ workflowName: 'CI', conclusion: 'success', databaseId: 3 }),
    makeRun({ workflowName: 'CI', conclusion: 'failure', databaseId: 2 }), // older, ignored
    makeRun({ workflowName: 'Lint', conclusion: 'success', databaseId: 1 }),
  ])!;
  assert.equal(agg.total, 2);
  assert.equal(agg.failing, 0);
  assert.equal(agg.circle, 'success');
});

test('aggregateRuns: a failing sibling drives the worst status and the click target', () => {
  const agg = aggregateRuns([
    makeRun({ workflowName: 'Lint', conclusion: 'success', url: 'https://x/ok' }),
    makeRun({ workflowName: 'CI', conclusion: 'failure', url: 'https://x/bad' }),
    makeRun({ workflowName: 'Deploy', status: 'in_progress', conclusion: null }),
  ])!;
  assert.equal(agg.circle, 'failure');
  assert.equal(agg.failing, 1);
  assert.equal(agg.total, 3);
  assert.equal(agg.primary.url, 'https://x/bad'); // click opens the failing run
});

test('aggregateRuns: pending outranks success but not failure', () => {
  const pendingOnly = aggregateRuns([
    makeRun({ workflowName: 'A', conclusion: 'success' }),
    makeRun({ workflowName: 'B', status: 'queued', conclusion: null }),
  ])!;
  assert.equal(pendingOnly.circle, 'pending');
});

test('humanizeLabel: underscores to spaces, sentence case', () => {
  assert.equal(humanizeLabel('in_progress'), 'In progress');
  assert.equal(humanizeLabel('startup_failure'), 'Startup failure');
  assert.equal(humanizeLabel('success'), 'Success');
  assert.equal(humanizeLabel(''), '');
});

test('barStyle: traffic-light mapping', () => {
  assert.deepEqual(barStyle('success'), { icon: '$(circle-filled)', color: 'charts.green' });
  assert.deepEqual(barStyle('failure'), { icon: '$(circle-filled)', background: 'error' });
  assert.equal(barStyle('pending').icon, '$(sync~spin)');
  assert.equal(barStyle('neutral').background, undefined);
});

test('shortStatus: failing count when many, humanized label otherwise', () => {
  const failing = aggregateRuns([
    makeRun({ workflowName: 'A', conclusion: 'failure' }),
    makeRun({ workflowName: 'B', conclusion: 'success' }),
  ])!;
  assert.equal(shortStatus(failing), '1/2 failing');

  const single = aggregateRuns([makeRun({ status: 'in_progress', conclusion: null })])!;
  assert.equal(shortStatus(single), 'In progress');
});

test('buildTooltipBody: single workflow shows the commit title and a click hint', () => {
  const agg = aggregateRuns([makeRun({ displayTitle: 'Fix the bug', conclusion: 'success' })])!;
  const body = buildTooltipBody(agg, Date.parse('2026-01-01T00:00:00Z'));
  assert.ok(body.includes('**CI** — Success'));
  assert.ok(body.includes('Fix the bug'));
  assert.ok(body.includes('Click to open this run'));
});

test('buildTooltipBody: multi-workflow shows the failing count and per-workflow lines', () => {
  const agg = aggregateRuns([
    makeRun({ workflowName: 'CI', conclusion: 'failure' }),
    makeRun({ workflowName: 'Lint', conclusion: 'success' }),
  ])!;
  const body = buildTooltipBody(agg, Date.parse('2026-01-01T00:00:00Z'));
  assert.ok(body.includes('1 of 2 workflows failing'));
  assert.ok(body.includes('Click to open the failing run'));
});

test('buildTooltipBody: escapes attacker-controlled run metadata', () => {
  const agg = aggregateRuns([
    makeRun({ displayTitle: '[x](command:evil)', conclusion: 'success' }),
  ])!;
  const body = buildTooltipBody(agg, Date.parse('2026-01-01T00:00:00Z'));
  assert.ok(!/\[[^\]]*\]\([^)]*\)/.test(body));
});

test('workflowArgsFor: empty means no filter, a name pins one workflow', () => {
  assert.deepEqual(workflowArgsFor(''), []);
  assert.deepEqual(workflowArgsFor('  '), []);
  assert.deepEqual(workflowArgsFor('ci.yml'), ['--workflow', 'ci.yml']);
});

test('aggregateRuns: same display name but different workflow ids are not merged', () => {
  const agg = aggregateRuns([
    makeRun({ workflowName: 'CI', workflowDatabaseId: 1, conclusion: 'success' }),
    makeRun({ workflowName: 'CI', workflowDatabaseId: 2, conclusion: 'failure' }),
  ])!;
  assert.equal(agg.total, 2); // not collapsed into one
  assert.equal(agg.failing, 1);
  assert.equal(agg.circle, 'failure'); // the failing sibling is not masked
});

test('aggregateRuns: same workflow id keeps only the latest run', () => {
  const agg = aggregateRuns([
    makeRun({ workflowName: 'CI', workflowDatabaseId: 1, conclusion: 'success' }),
    makeRun({ workflowName: 'CI', workflowDatabaseId: 1, conclusion: 'failure' }),
  ])!;
  assert.equal(agg.total, 1);
  assert.equal(agg.circle, 'success');
});

test('failureMessage: names the failing workflow, or counts when several fail', () => {
  const one = aggregateRuns([
    makeRun({ workflowName: 'Deploy', conclusion: 'failure', headBranch: 'main' }),
    makeRun({ workflowName: 'CI', conclusion: 'success' }),
  ])!;
  assert.equal(failureMessage(one), 'Deploy failed on main');

  const many = aggregateRuns([
    makeRun({ workflowName: 'A', conclusion: 'failure', headBranch: 'dev' }),
    makeRun({ workflowName: 'B', conclusion: 'failure', headBranch: 'dev' }),
    makeRun({ workflowName: 'C', conclusion: 'success' }),
  ])!;
  assert.equal(failureMessage(many), '2 of 3 workflows failing on dev');
});

test('failureMessage: omits the branch when failures span multiple branches', () => {
  const agg = aggregateRuns([
    makeRun({ workflowName: 'A', conclusion: 'failure', headBranch: 'main' }),
    makeRun({ workflowName: 'B', conclusion: 'failure', headBranch: 'release' }),
  ])!;
  assert.equal(failureMessage(agg), '2 of 2 workflows failing');
});
