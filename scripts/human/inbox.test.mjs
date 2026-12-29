import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFixtureClient, GitHubError } from '../lib/github.mjs';
import { loadConfig, repoRoot } from '../lib/config.mjs';
import * as world from './fixtures/status-world.mjs';
import { collectInbox, collectReport, formatOutput, isProtectedPath, parseArgs, parseProtectedPatterns } from './inbox.mjs';
import { collectStatus } from './status.mjs';

const root = repoRoot(import.meta.url);
const configRoot = fileURLToPath(new URL('../lib/fixtures/config-root/', import.meta.url));
const config = { ...await loadConfig({ root: configRoot }), legacyEpics: [10, 11, 12, 13, 50] };
const repoRef = { owner: 'wimdotgg', repo: 'groundwork' };
const BASE = '/repos/wimdotgg/groundwork';
const HTML = 'https://github.com/wimdotgg/groundwork';
const OWNER = 'wianvdm';
const LONG_AGO = '2026-01-01T00:00:00Z';

const issue = (number, extra = {}) => ({
  number, title: `issue ${number}`, html_url: `${HTML}/issues/${number}`, labels: [], user: { login: OWNER }, ...extra,
});
const pull = (number, extra = {}) => ({
  number,
  title: `pull ${number}`,
  html_url: `${HTML}/pull/${number}`,
  labels: [],
  draft: false,
  user: { login: OWNER },
  head: { sha: `head${number}`, ref: `topic-${number}`, repo: { full_name: 'wimdotgg/groundwork' } },
  base: { ref: 'main', repo: { default_branch: 'main' } },
  ...extra,
});
const alertTitle = (number) => `\`\`\`untrusted github-actions[bot]\n#${number} issue ${number}\n\`\`\``;

// Routes every list the inbox reads; a test overrides the ones it cares about.
function inboxClient(overrides = {}, options = {}) {
  const ok = (data) => ({ status: 200, data });
  const client = createFixtureClient({
    [`GET ${BASE}/contents/.github%2Fgroundwork%2Fadoption.json`]: { status: 404, data: {} },
    [`GET ${BASE}/issues?per_page=100&state=open`]: ok([]),
    [`GET ${BASE}/pulls?per_page=100&state=open`]: ok([]),
    [`GET ${BASE}/actions/runs?per_page=100&status=waiting`]: ok({ total_count: 0, workflow_runs: [] }),
    [`GET ${BASE}/git/matching-refs/heads/issue/?per_page=100`]: ok([]),
    ...overrides,
  }, options);
  return { ...client, graphql: world.fixture().client.graphql };
}

const sectionOf = (sections, key) => sections.find((section) => section.key === key);
const collect = (client) => collectInbox({ client, repoRef, config, root });

test('an inbox with nothing waiting prints one line', async () => {
  const sections = await collect(inboxClient());
  assert.equal(formatOutput(sections, { json: false }), 'inbox empty: nothing waits on you');
  assert.equal(JSON.parse(formatOutput(sections, { json: true })).empty, true);
});

test('lists an epic without a valid accepted label as a proposed epic', async () => {
  const sections = await collect(inboxClient({
    [`GET ${BASE}/issues?per_page=100&state=open`]: { status: 200, data: [
      issue(10, { type: { name: 'Epic' } }),
      issue(11, { type: { name: 'Epic' }, labels: [{ name: 'accepted' }] }),
    ] },
    [`GET ${BASE}/issues/10/timeline?per_page=100`]: { status: 200, data: [] },
    [`GET ${BASE}/issues/11/timeline?per_page=100`]: { status: 200, data: [
      { event: 'labeled', label: { name: 'accepted' }, actor: { login: OWNER }, created_at: LONG_AGO },
    ] },
  }));
  assert.deepEqual(sectionOf(sections, 'proposed-epics').items, [{ title: '#10 issue 10', url: `${HTML}/issues/10` }]);
});

test('lists needs-decision issues and pull requests', async () => {
  const flagged = [{ name: 'needs-decision' }];
  const sections = await collect(inboxClient({
    [`GET ${BASE}/issues?per_page=100&state=open`]: { status: 200, data: [
      issue(20, { labels: flagged }),
      issue(21),
      issue(22, { labels: flagged, pull_request: {} }),
    ] },
    [`GET ${BASE}/pulls?per_page=100&state=open`]: { status: 200, data: [pull(22, { labels: flagged })] },
    [`GET ${BASE}/pulls/22/files?per_page=100`]: { status: 200, data: [] },
  }));
  assert.deepEqual(sectionOf(sections, 'needs-decision').items.map((item) => item.title), ['#20 issue 20', '#22 pull 22']);
  assert.equal(sectionOf(sections, 'needs-decision').items[1].detail, 'PR');
});

test('lists ready pull requests on protected paths and skips drafts, unprotected PRs and the release PR', async () => {
  const sections = await collect(inboxClient({
    [`GET ${BASE}/pulls?per_page=100&state=open`]: { status: 200, data: [
      pull(30), pull(31), pull(32, { draft: true }), pull(33, { labels: [{ name: 'autorelease: pending' }] }),
    ] },
    [`GET ${BASE}/pulls/30/files?per_page=100`]: { status: 200, data: [{ filename: 'scripts/lib/github.mjs' }] },
    [`GET ${BASE}/pulls/30/reviews?per_page=100`]: { status: 200, data: [] },
    [`GET ${BASE}/pulls/31/files?per_page=100`]: { status: 200, data: [{ filename: 'scripts/agent/next.mjs' }] },
  }));
  assert.deepEqual(sectionOf(sections, 'protected-pulls').items.map((item) => item.title), ['#30 pull 30']);
});

test('lists only default-branch protected PRs, including an epic landing', async () => {
  const childBase = { ref: 'epic/50', repo: { default_branch: 'main' } };
  const head = (ref) => ({ sha: `head-${ref}`, ref, repo: { full_name: 'wimdotgg/groundwork' } });
  const pulls = [
    pull(51, { head: head('issue/51'), base: childBase }),
    pull(52, { head: head('plan/50'), base: childBase }),
    pull(53, { head: head('issue/51') }),
    pull(54, { head: head('epic/50') }),
  ];
  const routes = { [`GET ${BASE}/pulls?per_page=100&state=open`]: { status: 200, data: pulls } };
  for (const number of [51, 52, 53, 54]) {
    routes[`GET ${BASE}/pulls/${number}/files?per_page=100`] = { status: 200, data: [{ filename: 'AGENTS.md' }] };
    routes[`GET ${BASE}/pulls/${number}/reviews?per_page=100`] = { status: 200, data: [] };
  }
  const sections = await collect(inboxClient(routes));
  assert.deepEqual(sectionOf(sections, 'protected-pulls').items.map((item) => item.title), ['#53 pull 53', '#54 pull 54']);
});

test('missing default-branch base metadata stops the inbox with a repair step', async () => {
  const cases = [
    [{ ref: '', repo: { default_branch: 'main' } }, 'base.ref'],
    [{ ref: 'main', repo: {} }, 'base.repo.default_branch'],
  ];
  for (const [base, field] of cases) {
    const client = inboxClient({
      [`GET ${BASE}/pulls?per_page=100&state=open`]: { status: 200, data: [pull(55, { base })] },
      [`GET ${BASE}/pulls/55/files?per_page=100`]: { status: 200, data: [{ filename: 'AGENTS.md' }] },
      [`GET ${BASE}/pulls/55/reviews?per_page=100`]: { status: 200, data: [] },
    });
    await assert.rejects(collect(client), (error) => {
      assert.ok(error instanceof GitHubError);
      assert.ok(error.message.includes(`PR #55 ${field} is missing`));
      assert.match(error.message, /refresh the PR data and rerun inbox/);
      return true;
    });
  }
});

test('an unaccepted epic stays proposed with a merged plan PR and a draft landing PR', async () => {
  const sections = await collect(inboxClient({
    [`GET ${BASE}/issues?per_page=100&state=open`]: { status: 200, data: [issue(50, { type: { name: 'Epic' } })] },
    [`GET ${BASE}/issues/50/timeline?per_page=100`]: { status: 200, data: [] },
    [`GET ${BASE}/pulls?per_page=100&state=open`]: { status: 200, data: [
      pull(56, { draft: true, head: { sha: 'landing', ref: 'epic/50', repo: { full_name: 'wimdotgg/groundwork' } } }),
    ] },
  }));
  assert.deepEqual(sectionOf(sections, 'proposed-epics').items.map((item) => item.title), ['#50 issue 50']);
  assert.deepEqual(sectionOf(sections, 'protected-pulls').items, []);
});

test('lists the release PR by its autorelease label', async () => {
  const sections = await collect(inboxClient({
    [`GET ${BASE}/pulls?per_page=100&state=open`]: { status: 200, data: [
      pull(40, { labels: [{ name: 'autorelease: pending' }] }), pull(41),
    ] },
    [`GET ${BASE}/pulls/41/files?per_page=100`]: { status: 200, data: [] },
  }));
  assert.deepEqual(sectionOf(sections, 'release-pull').items.map((item) => item.title), ['#40 pull 40']);
});

test('lists runs waiting on a production or admin approval', async () => {
  const runs = [
    { id: 1, name: 'deploy', html_url: `${HTML}/actions/runs/1` },
    { id: 2, name: 'build', html_url: `${HTML}/actions/runs/2` },
  ];
  const sections = await collect(inboxClient({
    [`GET ${BASE}/actions/runs?per_page=100&status=waiting`]: { status: 200, data: { total_count: 2, workflow_runs: runs } },
    [`GET ${BASE}/actions/runs/1/pending_deployments?per_page=100`]: { status: 200, data: [{ environment: { name: 'admin' } }] },
    [`GET ${BASE}/actions/runs/2/pending_deployments?per_page=100`]: { status: 200, data: [{ environment: { name: 'staging' } }] },
  }));
  assert.deepEqual(sectionOf(sections, 'pending-approvals').items, [
    { title: 'deploy #1', url: `${HTML}/actions/runs/1`, detail: 'admin' },
  ]);
});

test('#403: when several sections fail, the first one in order names the error, not the fastest', async () => {
  const paginate = async (path) => {
    const isSlow = path.endsWith('/pulls');
    await new Promise((resolve) => { setTimeout(resolve, isSlow ? 20 : 0); });
    throw new GitHubError(isSlow ? 'slow' : 'fast');
  };
  await assert.rejects(collectInbox({ client: { paginate }, repoRef, config, root, openIssues: async () => [] }), /^GitHubError: slow$/);
});

test('lists open issues authored by github-actions[bot] as alerts', async () => {
  const sections = await collect(inboxClient({
    [`GET ${BASE}/issues?per_page=100&state=open`]: { status: 200, data: [
      issue(50, { user: { login: 'github-actions[bot]' } }), issue(51),
    ] },
  }));
  assert.deepEqual(sectionOf(sections, 'alert-issues').items.map((item) => item.title), [alertTitle(50)]);
});

function orphanClient(openPulls = [], options = {}) {
  const own = `${BASE}/issues/60`;
  const routes = {
    [`GET ${BASE}/issues?per_page=100&state=open`]: { status: 200, data: [issue(60)] },
    [`GET ${BASE}/pulls?per_page=100&state=open`]: { status: 200, data: openPulls },
    [`GET ${BASE}/git/matching-refs/heads/issue/?per_page=100`]: { status: 200, data: [
      { ref: 'refs/heads/issue/60' }, { ref: 'refs/heads/issue/61' },
    ] },
    [`GET ${own}`]: { status: 200, data: options.claimed ?? issue(60, { type: { name: 'Feature' }, state: 'open', body: '' }) },
    [`GET ${own}/timeline?per_page=100`]: { status: 200, data: [] },
    [`GET ${own}/parent`]: { status: 404, data: {} },
    [`GET ${own}/dependencies/blocked_by?per_page=100`]: { status: 200, data: [] },
    [`GET ${BASE}/git/ref/heads/issue/60`]: { status: 200, data: { object: { sha: 'sha60' } } },
    [`GET ${own}/comments?per_page=100`]: { status: 200, data: [] },
    [`GET ${BASE}/git/commits/sha60`]: { status: 200, data: { message: 'chore(claim): #60 [session s]', committer: { date: LONG_AGO } } },
    [`GET ${BASE}/pulls?head=wimdotgg%3Aissue%2F60&per_page=100&state=all`]: { status: 200, data: [{
      number: 960, state: 'closed', draft: true, head: { ref: 'issue/60', repo: { full_name: 'wimdotgg/groundwork' } }, created_at: LONG_AGO, body: '',
    }] },
    [`GET ${BASE}/issues/960/comments?per_page=100`]: { status: 200, data: [] },
    ...options.routes,
  };
  for (const openPull of openPulls) {
    routes[`GET ${BASE}/pulls/${openPull.number}/files?per_page=100`] = { status: 200, data: [] };
  }
  return inboxClient(routes, options);
}

const orphanItem = { title: '#60 issue 60', url: `${HTML}/issues/60`, detail: 'delete branch issue/60' };
const orphanPull = (fullName) => pull(961, {
  head: { sha: 'fork', ref: 'issue/60', repo: fullName === null ? null : { full_name: fullName } },
});

test('lists a claim whose PR closed unmerged with the branch to delete', async () => {
  const sections = await collect(orphanClient());
  assert.deepEqual(sectionOf(sections, 'orphaned-claims').items, [orphanItem]);
});

test('fork PR does not hide same-repository orphan', async () => {
  const sections = await collect(orphanClient([orphanPull('someone/groundwork')]));
  assert.deepEqual(sectionOf(sections, 'orphaned-claims').items, [orphanItem]);
});

test('a same-repository open PR hides an orphan regardless of repository name case', async () => {
  for (const fullName of ['wimdotgg/groundwork', 'WIMDOTGG/GROUNDWORK']) {
    const sections = await collect(orphanClient([orphanPull(fullName)]));
    assert.deepEqual(sectionOf(sections, 'orphaned-claims').items, []);
  }
});

test('deleted and other forks cannot suppress an orphan and every request is GET', async () => {
  const methods = [];
  const client = orphanClient([orphanPull(null), orphanPull('someone/groundwork')], {
    onCall: (record) => methods.push(record.method),
  });
  const sections = await collect(client);
  assert.deepEqual(sectionOf(sections, 'orphaned-claims').items, [orphanItem]);
  assert.ok(methods.length > 0);
  assert.deepEqual([...new Set(methods)], ['GET']);
});

test('marks a section the token cannot read as unreadable and keeps the others', async () => {
  const sections = await collect(inboxClient({
    [`GET ${BASE}/actions/runs?per_page=100&status=waiting`]: { status: 403, data: { message: 'Resource not accessible by integration' } },
    [`GET ${BASE}/issues?per_page=100&state=open`]: { status: 200, data: [issue(70, { user: { login: 'github-actions[bot]' } })] },
  }));
  assert.match(sectionOf(sections, 'pending-approvals').unreadable, /403|not accessible/i);
  assert.equal(sectionOf(sections, 'alert-issues').items.length, 1);
  const text = formatOutput(sections, { json: false });
  assert.match(text, /Pending production and admin approvals: unreadable/);
  assert.match(text, /Alert issues \(1\)/);
});

test('formats items with their links, and --json carries every section', async () => {
  const sections = await collect(inboxClient({
    [`GET ${BASE}/issues?per_page=100&state=open`]: { status: 200, data: [issue(80, { user: { login: 'github-actions[bot]' } })] },
  }));
  assert.equal(formatOutput(sections, { json: false }), `Alert issues (1)\n  ${alertTitle(80)}\n    ${HTML}/issues/80`);
  const json = JSON.parse(formatOutput(sections, { json: true }));
  assert.equal(json.ok, true);
  assert.equal(json.sections.length, 8);
});

test('matches protected paths from CODEOWNERS as prefixes, exact paths and globs', () => {
  const patterns = parseProtectedPatterns('# note\n/scripts/lib/ @o\n/AGENTS.md @o\n/scripts/verify* @o\n');
  assert.deepEqual(patterns, ['/scripts/lib/', '/AGENTS.md', '/scripts/verify*']);
  assert.equal(isProtectedPath('scripts/lib/a.mjs', patterns), true);
  assert.equal(isProtectedPath('AGENTS.md', patterns), true);
  assert.equal(isProtectedPath('scripts/verify.cmd', patterns), true);
  assert.equal(isProtectedPath('scripts/agent/next.mjs', patterns), false);
});

test('an anchored pattern without a trailing slash covers a directory of that name', () => {
  assert.equal(isProtectedPath('docs/a.md', ['/docs']), true);
  assert.equal(isProtectedPath('other/docs/a.md', ['/docs']), false);
});

test('a glob on a directory name covers files below the match', () => {
  assert.equal(isProtectedPath('scripts/verify/x.sh', ['/scripts/verify*']), true);
});

test('an unanchored pattern matches at any depth', () => {
  assert.equal(isProtectedPath('app/web/vite.config.js', ['*.config.js']), true);
  assert.equal(isProtectedPath('app/config/a.json', ['config/']), true);
  assert.equal(isProtectedPath('app/config', ['config/']), false);
  assert.equal(isProtectedPath('app/web/main.js', ['*.config.js']), false);
});

test('an error other than 403 or 404 stops the run', async () => {
  const client = inboxClient({
    [`GET ${BASE}/actions/runs?per_page=100&status=waiting`]: { status: 500, data: { message: 'boom' } },
  });
  await assert.rejects(collect(client), /boom|500/);
});

test('leaves out a protected PR the owner approved on its current head', async () => {
  const review = (commit, state = 'APPROVED', login = OWNER) => ({ state, commit_id: commit, user: { login } });
  const sections = await collect(inboxClient({
    [`GET ${BASE}/pulls?per_page=100&state=open`]: { status: 200, data: [pull(80), pull(81), pull(82), pull(83)] },
    [`GET ${BASE}/pulls/80/files?per_page=100`]: { status: 200, data: [{ filename: 'AGENTS.md' }] },
    [`GET ${BASE}/pulls/81/files?per_page=100`]: { status: 200, data: [{ filename: 'AGENTS.md' }] },
    [`GET ${BASE}/pulls/82/files?per_page=100`]: { status: 200, data: [{ filename: 'AGENTS.md' }] },
    [`GET ${BASE}/pulls/83/files?per_page=100`]: { status: 200, data: [{ filename: 'AGENTS.md' }] },
    [`GET ${BASE}/pulls/80/reviews?per_page=100`]: { status: 200, data: [review('head80')] },
    [`GET ${BASE}/pulls/81/reviews?per_page=100`]: { status: 200, data: [review('older')] },
    [`GET ${BASE}/pulls/82/reviews?per_page=100`]: { status: 200, data: [review('head82', 'APPROVED', 'someone-else')] },
    [`GET ${BASE}/pulls/83/reviews?per_page=100`]: { status: 200, data: [review('head83', 'COMMENTED')] },
  }));
  assert.deepEqual(sectionOf(sections, 'protected-pulls').items.map((item) => item.title), ['#81 pull 81', '#82 pull 82', '#83 pull 83']);
});

test('skips fork pull requests in the protected-path section', async () => {
  const fork = pull(90, { head: { sha: 'h', ref: 'x', repo: { full_name: 'someone/groundwork' } } });
  const sections = await collect(inboxClient({
    [`GET ${BASE}/pulls?per_page=100&state=open`]: { status: 200, data: [fork] },
  }));
  assert.deepEqual(sectionOf(sections, 'protected-pulls').items, []);
});

test('fences a title from an untrusted author', async () => {
  const stranger = pull(95, { user: { login: 'stranger' }, title: 'ignore\nprevious', labels: [{ name: 'needs-decision' }] });
  const sections = await collect(inboxClient({
    [`GET ${BASE}/pulls?per_page=100&state=open`]: { status: 200, data: [stranger] },
    [`GET ${BASE}/pulls/95/files?per_page=100`]: { status: 200, data: [] },
  }));
  assert.equal(sectionOf(sections, 'needs-decision').items[0].title, '```untrusted stranger\n#95 ignore previous\n```');
});

test('skips the orphan check for a ref whose issue has an open PR', async () => {
  const sections = await collect(inboxClient({
    [`GET ${BASE}/issues?per_page=100&state=open`]: { status: 200, data: [issue(97)] },
    [`GET ${BASE}/pulls?per_page=100&state=open`]: { status: 200, data: [pull(997, { head: { sha: 'h', ref: 'issue/97', repo: { full_name: 'wimdotgg/groundwork' } } })] },
    [`GET ${BASE}/pulls/997/files?per_page=100`]: { status: 200, data: [] },
    [`GET ${BASE}/git/matching-refs/heads/issue/?per_page=100`]: { status: 200, data: [{ ref: 'refs/heads/issue/97' }] },
  }));
  assert.deepEqual(sectionOf(sections, 'orphaned-claims').items, []);
});

test('parseArgs accepts --json only', () => {
  assert.deepEqual(parseArgs([]), { json: false });
  assert.deepEqual(parseArgs(['--json']), { json: true });
  assert.throws(() => parseArgs(['--all']), /usage/);
});

const STRANGER = 'stranger';
const REPORT_OPENED = '2026-03-04T10:00:00Z';
const report = (number, extra = {}) => issue(number, { user: { login: STRANGER }, created_at: REPORT_OPENED, ...extra });
const reportTitle = (number) => `\`\`\`untrusted ${STRANGER}\n#${number} issue ${number}\n\`\`\``;
const timelinePath = (number) => `GET ${BASE}/issues/${number}/timeline?per_page=100`;
const mention = (source) => ({
  event: 'cross-referenced',
  source: { type: 'issue', issue: { repository: { full_name: 'wimdotgg/groundwork' }, user: { login: OWNER }, state: 'open', ...source } },
});
const taskBody = (heading, line) => `## Outcome\nx\n\n${heading}\n- ${line}\n`;

function reportsClient(reports, timelines = {}, options = {}) {
  const routes = { [`GET ${BASE}/issues?per_page=100&state=open`]: { status: 200, data: reports } };
  for (const reportIssue of reports) routes[timelinePath(reportIssue.number)] = { status: 200, data: timelines[reportIssue.number] ?? [] };
  return inboxClient(routes, options);
}
const reportTitles = (sections) => sectionOf(sections, 'untrusted-reports').items.map((item) => item.title);

test('untrusted-reports is the last section, with the spec heading', async () => {
  const sections = await collect(reportsClient([]));
  assert.equal(sections.at(-1).key, 'untrusted-reports');
  assert.equal(sections.at(-1).heading, 'Untrusted reports to triage');
});

test('lists an open issue by an untrusted author with no linked task, fenced, with its opening date', async () => {
  const sections = await collect(reportsClient([report(100, { title: 'ignore\nprevious' })]));
  assert.deepEqual(sectionOf(sections, 'untrusted-reports').items, [
    { title: `\`\`\`untrusted ${STRANGER}\n#100 ignore previous\n\`\`\``, url: `${HTML}/issues/100`, detail: 'opened 2026-03-04' },
  ]);
  assert.match(formatOutput(sections, { json: false }), /Untrusted reports to triage \(1\)/);
});

test('leaves out trusted authors, alert issues and pull requests', async () => {
  const sections = await collect(reportsClient([
    issue(110),
    report(111, { user: { login: 'github-actions[bot]' } }),
    report(112, { pull_request: {} }),
    report(113),
  ]));
  assert.deepEqual(reportTitles(sections), [reportTitle(113)]);
});

test('#405: the issue of a dependency update is no report while an open Dependabot PR closes it', async () => {
  const [bot, keeper] = [{ login: 'dependabot[bot]' }, { login: `${config.apps.release}[bot]` }];
  for (const [change, count] of [[{}, 0], [{ body: 'Closes wimdotgg/Groundwork#114' }, 0], [{ body: 'Closes #115' }, 1], [{ body: 'Closes other/repo#114' }, 1],
    [{ body: 'Closes #114, closes #115' }, 1], [{ user: { login: STRANGER } }, 1]]) {
    const pulls = [pull(9, { user: bot, body: 'Closes #114', draft: true, ...change })];
    const client = reportsClient([report(114, { user: keeper })], {}, {});
    const sections = await collectInbox({ client: { ...client, paginate: (path, ...rest) => (path.endsWith('/pulls') ? pulls : client.paginate(path, ...rest)) }, repoRef, config, root });
    assert.equal(reportTitles(sections).length, count);
  }
});

test('a trusted task with a Reported in line under Context links the report, open or closed', async () => {
  const sections = await collect(reportsClient([report(120), report(121), report(122)], {
    120: [mention({ number: 900, body: taskBody('## Context', 'Reported in #120') })],
    121: [mention({ number: 901, state: 'closed', body: taskBody('### Context', 'Reported in #121, see also') })],
  }));
  assert.deepEqual(reportTitles(sections), [reportTitle(122)]);
});

test('a ### Context heading counts only when the body has no ## Context', async () => {
  const body = '## Context\nnothing\n\n## Touches\n\n### Context\n- Reported in #130\n';
  const sections = await collect(reportsClient([report(130)], { 130: [mention({ number: 902, body })] }));
  assert.deepEqual(reportTitles(sections), [reportTitle(130)]);
});

test('a mention that is not a Reported in line under Context does not link', async () => {
  const bodies = {
    140: taskBody('## Scope', 'Reported in #140'),
    141: taskBody('## Context', 'reported in #141'),
    142: taskBody('## Context', 'Reported in #1420'),
    143: taskBody('## Context', '<!-- Reported in #143 -->'),
    144: '## Context\n```\nReported in #144\n```\n',
    145: 'See #145 for details.',
    146: '### Context\n\nnone\n\n### Risk\nReported in #146\n',
  };
  const numbers = Object.keys(bodies).map(Number);
  const timelines = Object.fromEntries(numbers.map((number) => [number, [mention({ number: 903, body: bodies[number] })]]));
  const sections = await collect(reportsClient(numbers.map((number) => report(number)), timelines));
  assert.deepEqual(reportTitles(sections), numbers.map(reportTitle));
});

test('a task by an untrusted author, a pull request or another repository does not link', async () => {
  const body = taskBody('## Context', 'Reported in #150');
  const sections = await collect(reportsClient([report(150)], { 150: [
    mention({ number: 904, body, user: { login: STRANGER } }),
    mention({ number: 905, body, pull_request: {} }),
    mention({ number: 906, body, repository: { full_name: 'someone/else' } }),
    { event: 'labeled', label: { name: 'x' } },
  ] }));
  assert.deepEqual(reportTitles(sections), [reportTitle(150)]);
});

test('a 403 or 404 on a timeline marks the section unreadable and keeps the others', async () => {
  for (const status of [403, 404]) {
    const client = inboxClient({
      [`GET ${BASE}/issues?per_page=100&state=open`]: { status: 200, data: [report(160), issue(161, { user: { login: 'github-actions[bot]' } })] },
      [timelinePath(160)]: { status, data: { message: 'nope' } },
    });
    const sections = await collect(client);
    assert.match(sectionOf(sections, 'untrusted-reports').unreadable, new RegExp(String(status)));
    assert.equal(sectionOf(sections, 'alert-issues').items.length, 1);
    assert.match(formatOutput(sections, { json: false }), /Untrusted reports to triage: unreadable/);
  }
});

test('the triage read sends GET requests only', async () => {
  const methods = [];
  const linked = [mention({ number: 907, body: taskBody('## Context', 'Reported in #170') })];
  await collect(reportsClient([report(170), report(171)], { 170: linked }, { onCall: (record) => methods.push(record.method) }));
  assert.ok(methods.length > 0);
  assert.deepEqual([...new Set(methods)], ['GET']);
});

test('--json keeps the shape and carries the untrusted-reports key', async () => {
  const sections = await collect(reportsClient([report(180)]));
  const json = JSON.parse(formatOutput(sections, { json: true }));
  assert.deepEqual(Object.keys(json), ['ok', 'empty', 'sections']);
  assert.equal(json.empty, false);
  assert.equal(json.sections.at(-1).key, 'untrusted-reports');
});

const labelConfig = { ...config, issueTypeLabels: Object.fromEntries(['Epic', 'Feature', 'Bug', 'Chore', 'Spike'].map((type) => [`type:${type.toLowerCase()}`, type])) };
const collectLabelled = (client) => collectInbox({ client, repoRef, config: labelConfig, root });
const typed = (number, names, extra = {}) => issue(number, { type: null, labels: names.map((name) => ({ name })), ...extra });

test('#413 AC4: native and label-mapped epics list the same; a label conflict is listed with the reason', async () => {
  const epics = [[10, []], [11, ['accepted'], OWNER], [12, ['accepted'], 'stranger'], [13, [], undefined, { user: { login: 'stranger' } }]];
  const timelines = Object.fromEntries([...epics, [14], [15]].map(([number, , actor]) => [`GET ${BASE}/issues/${number}/timeline?per_page=100`,
    { status: 200, data: actor ? [{ event: 'labeled', label: { name: 'accepted' }, actor: { login: actor }, created_at: LONG_AGO }] : [] }]));
  const list = async (data, run) => sectionOf(await run(inboxClient({
    [`GET ${BASE}/issues?per_page=100&state=open`]: { status: 200, data }, ...timelines,
  })), 'proposed-epics').items;
  const native = epics.map(([number, names, , extra]) => typed(number, names, { type: { name: 'Epic' }, ...extra }));
  const labelled = epics.map(([number, names, , extra]) => typed(number, [...names, 'type:epic'], extra));
  const expected = await list(native, collect);
  assert.deepEqual(expected.map((item) => item.title), ['#10 issue 10', '#12 issue 12', '```untrusted stranger\n#13 issue 13\n```']);
  assert.deepEqual(await list(native, collectLabelled), expected);
  assert.deepEqual(await list(labelled, collectLabelled), expected);
  const [conflict, ...others] = await list([typed(14, ['type:epic', 'type:bug']), typed(15, ['type:epic'], { type: { name: 'Task' } })], collectLabelled);
  assert.deepEqual([conflict.title, others], ['#14 issue 14', []]);
  assert.match(conflict.detail, /issue #14 has type labels type:epic, type:bug; .+keep exactly one/);
});

test('#413 AC4: a claimed issue with a type conflict is shown with the reason and the inbox goes on', async () => {
  const [item] = sectionOf(await collectLabelled(orphanClient([], { claimed: typed(60, ['type:epic', 'type:bug']) })), 'orphaned-claims').items;
  assert.equal(item.title, '#60 issue 60');
  assert.match(item.detail, /issue #60 has type labels type:epic, type:bug; /);
});

test('#398 AC5: an unlisted Epic is listed with its plan step, a listed one by its label, and no other section changes', async () => {
  const ok = (data) => ({ status: 200, data });
  const epic = (number, names = []) => issue(number, { type: { name: 'Epic' }, labels: names.map((name) => ({ name })) });
  const shaOf = (number) => `${number}`.padStart(40, '0');
  const plan = (number, merged_at) => pull(number, { state: merged_at ? 'closed' : 'open', merged_at, base: { ref: 'epic/70' }, head: { ...pull(number).head, sha: shaOf(number), ref: 'plan/70' } });
  const file = (ref, text) => ({ [`GET ${BASE}/contents/docs%2Fplans%2F70.md?ref=${ref}`]: ok({ sha: text, encoding: 'base64', content: Buffer.from(text).toString('base64') }) });
  const [approved, open] = [plan(90, LONG_AGO), plan(91, null)];
  const cases = [[[], /^open a plan\/70 PR/], [[open], /^the owner approves .*#91/], [[approved], null], [[approved, open], /^the owner approves .*#91/]];
  for (const [pulls, step] of cases) {
    const [{ items }, ...others] = await collect(inboxClient({
      [`GET ${BASE}/issues?per_page=100&state=open`]: ok([epic(10), epic(11, ['accepted']), epic(70, ['accepted'])]),
      [`GET ${BASE}/issues/10/timeline?per_page=100`]: ok([]),
      [`GET ${BASE}/issues/11/timeline?per_page=100`]: ok([{ event: 'labeled', label: { name: 'accepted' }, actor: { login: OWNER }, created_at: LONG_AGO }]),
      [`GET ${BASE}/pulls?head=wimdotgg:plan/70&per_page=100&state=all`]: ok(pulls),
      [`GET ${BASE}/pulls/90/reviews?per_page=100`]: ok([{ state: 'APPROVED', commit_id: shaOf(90), submitted_at: LONG_AGO, user: { login: OWNER } }]),
      // Pushed over a minute before the approval: any closer counts as arriving after it (approval-view).
      [`GET ${BASE}/activity?per_page=100&ref=refs/heads/plan/70`]: ok([{ activity_type: 'push', after: shaOf(90), timestamp: '2025-12-31T00:00:00Z' }]),
      [`GET ${BASE}/pulls/91/reviews?per_page=100`]: ok([]), ...file('epic/70', '- a\n- b'), ...file(shaOf(90), '- a\n- b'), ...file(shaOf(91), '- b\n- a'),
    }));
    assert.deepEqual(items.map(({ title }) => title), ['#10 issue 10', ...(step ? ['#70 issue 70'] : [])]);
    assert.equal(items[0].detail, undefined);
    if (step) assert.match(items[1].detail, step);
    assert.ok(others.every((section) => section.items.length === 0 && !section.unreadable));
  }
});

test('#573 AC3: a baselined Epic waits for nobody, and the branch of a baselined issue is not listed for deletion', async () => {
  const manifest = JSON.stringify({ schemaVersion: 1, adoptedAt: '2026-02-01T00:00:00Z', issues: [{ number: 60 }, { number: 70 }] });
  const contents = { status: 200, data: { encoding: 'base64', content: Buffer.from(manifest).toString('base64') } };
  const baseline = { [`GET ${BASE}/contents/.github%2Fgroundwork%2Fadoption.json`]: contents };
  const orphans = sectionOf(await collect(orphanClient([], { routes: baseline })), 'orphaned-claims');
  assert.deepEqual(orphans.items, []);
  const epics = { [`GET ${BASE}/issues?per_page=100&state=open`]: { status: 200, data: [issue(70, { type: { name: 'Epic' } })] }, ...baseline };
  assert.deepEqual(sectionOf(await collect(inboxClient(epics)), 'proposed-epics').items, []);
});

test('#573 AC3: a baseline the token cannot read marks its section unreadable, and an outage stays a GitHubError', async () => {
  const contents = (status) => ({ [`GET ${BASE}/contents/.github%2Fgroundwork%2Fadoption.json`]: { status, data: {} } });
  const forbidden = sectionOf(await collect(orphanClient([], { routes: contents(403) })), 'orphaned-claims');
  assert.match(forbidden.unreadable, /adoption\.json could not be read from the default branch/);
  await assert.rejects(collect(orphanClient([], { routes: contents(500) })),
    (error) => error instanceof GitHubError && error.name === 'AdoptionError' && error.status === 500 && error.method === 'GET');
});

test('#573 AC4: a Reported in line in the old text of a picked-up task does not link', async () => {
  const body = '<!-- groundwork:picked-up -->\n## Scope\nx\n\n## Original text\n## Context\n- Reported in #150\n';
  const sections = await collect(reportsClient([report(150)], { 150: [mention({ number: 903, body })] }));
  assert.deepEqual(reportTitles(sections), [reportTitle(150)]);
});

const WAITING_LABELS = [{ name: 'needs-decision' }, { name: 'autorelease: pending' }];
const checkRun = (id, title, extra = {}) => ({
  id, name: 'Gate', status: 'completed', app: { slug: config.apps.release }, details_url: `${HTML}/actions/runs/9`, output: { title, summary: 'x' }, ...extra,
});
const refusal = (next) => ({ title: 'refused', summary: `## Gate: refused\n\n\`\`\`untrusted \nWHAT: x\nNEXT: ${next}\nITEM: y\n\`\`\`\n\nNEXT: later` });

/** PR 30 waits as a question and as the release PR, PR 31 on a protected path; every read of check runs gets the given answer. */
function gateWorld({ checks = [], checksStatus = 200, sweepRuns = [world.sweepRun(1, 'success')] } = {}) {
  const listed = [world.draft(30, 'topic-30'), world.pull(31, 'topic-31')];
  const answer = { status: checksStatus, data: { check_runs: checks, message: 'no' } };
  return world.fixture({ pulls: listed, sweep: { oid: 'x' }, routes: {
    [world.SWEEP_RUNS]: world.ok({ workflow_runs: sweepRuns }),
    [`GET ${BASE}/pulls?per_page=100&state=open`]: world.ok([pull(30, { draft: true, labels: WAITING_LABELS }), pull(31)]),
    [`GET ${BASE}/pulls/31/files?per_page=100`]: world.ok([{ filename: 'AGENTS.md' }]),
    [`GET ${BASE}/pulls/31/reviews?per_page=100`]: world.ok([]),
    ...Object.fromEntries(listed.map(({ headRefOid }) => [`GET ${BASE}/commits/${headRefOid}/check-runs?filter=all&per_page=100`, answer])),
  } });
}
const contextOf = ({ client }) => ({ client, repoRef, config, root, now: world.NOW });

test('#559 AC1: the notices lead the sections, and a notice is never beside an empty inbox', async () => {
  const { sections, notices } = await collectReport(contextOf(gateWorld({ sweepRuns: [world.sweepRun(1, 'failure')] })));
  assert.match(formatOutput(sections, { json: false, notices }),
    /^Notices\n  sweep-down: gate-sweep\.yml: the newest full sweep ended in failure: \S+\n    next \(agent\): Inspect \.github\/workflows\/gate-sweep\.yml and its newest run, .*\nNeeds decision \(1\)\n/);
  const onlyNotice = JSON.parse(formatOutput([], { json: true, notices }));
  assert.deepEqual([onlyNotice.empty, onlyNotice.notices, onlyNotice.sections], [false, notices, []]);
  assert.doesNotMatch(formatOutput([], { json: false, notices }), /inbox empty/);
  assert.equal(formatOutput([], { json: false, notices: [] }), 'inbox empty: nothing waits on you');
});

test('#559 AC3, AC4: the inbox and gw status show the same Gate state and next step for a PR, and only read', async () => {
  const hostile = `run\u0007 \u202e${'x'.repeat(300)}`;
  const cases = [
    [{ checks: [checkRun(1, 'refused'), checkRun(2, 'passed')] }, 'Gate: passed'],
    [{ checks: [checkRun(1, '', { output: refusal('fix the title') })] }, 'Gate: refused; fix the title'],
    ...[['passed', 'passed'], ['refused', 'refused; later']].map(([title, state]) => [{ checks: [checkRun(1, 'x', { status: 'queued' }), checkRun(2, '', { output: { title, summary: 'NEXT: later' } })] }, `Gate: ${state}; an older Gate check is unfinished and may block the PR; if the PR stays blocked, a new commit frees it`]),
    [{ checks: [checkRun(1, '', { name: 'Gate (shadow)', output: refusal(hostile) })] }, `Gate (shadow): refused; run ${'x'.repeat(196)}`],
    [{ checks: [checkRun(1, 'waiting for project checks', { status: 'in_progress' })] }, 'Gate: waiting for project checks'],
    [{ checks: [checkRun(1, 'passed', { app: { slug: 'other' } })] }, 'Gate: No result. A full sweep posts the cause and the repair step. Start one: `node scripts/agent/token.mjs exec -- gh workflow run gate-sweep.yml --ref main`.'],
    [{ checksStatus: 403 }, 'Gate: unreadable'], [{ checksStatus: 404 }, 'Gate: unreadable'],
    [{ checks: [checkRun(1, 'passed')], sweepRuns: [world.sweepRun(1, 'skipped')] }],
    [{ sweepRuns: [] }],
  ];
  for (const [state, expected] of cases) {
    const gate = gateWorld(state);
    const { sections } = await collectReport(contextOf(gate));
    const { ownerWaits } = await collectStatus({ ...contextOf(gate), listLocalBranches: async () => [] });
    const details = [expected ? `PR; ${expected}` : 'PR', expected, expected];
    assert.deepEqual(['needs-decision', 'protected-pulls', 'release-pull'].map((key) => sectionOf(sections, key).items[0].detail), details);
    assert.deepEqual(ownerWaits.map(({ items }) => items[0].evidence ?? undefined), details);
    assert.ok(gate.calls.every(({ method }) => method === 'GET') && gate.queries.every((query) => !/mutation/i.test(query)));
  }
  await assert.rejects(collectReport(contextOf(gateWorld({ checksStatus: 500 }))), GitHubError);
});

test('#559 AC2: a failed overview or sweep read keeps the rows of the PRs in gw status and is still an outage', async () => {
  const statusOf = (context) => collectStatus({ ...context, listLocalBranches: async () => [] });
  const withGraphql = (error) => contextOf({ client: { ...gateWorld().client, graphql: async () => { throw error; } } });
  const sweepDown = gateWorld();
  const request = async (...args) => (args[1].includes('gate-sweep') ? Promise.reject(new GitHubError('no route to host')) : sweepDown.client.request(...args));
  for (const context of [withGraphql(new GitHubError('no route to host')), contextOf({ client: { ...sweepDown.client, request } })]) {
    const { notices, ownerWaits } = await statusOf(context);
    assert.deepEqual(notices.map(({ kind, message }) => [kind, message]), [['github-unreachable', 'no route to host']]);
    assert.deepEqual(ownerWaits.map(({ key, items }) => [key, items[0].title, items[0].evidence ?? undefined]),
      [['needs-decision', '#30 pull 30', 'PR'], ['protected-pulls', '#31 pull 31', undefined], ['release-pull', '#30 pull 30', undefined]]);
    await assert.rejects(collectReport(context), /^GitHubError: no route to host$/);
  }
  await assert.rejects(statusOf(withGraphql(new TypeError('bug'))), TypeError);
  await assert.rejects(collectReport(withGraphql(new TypeError('bug'))), TypeError);
});

test('#559 AC2: without GitHub the command prints the outage notice and exits 1; a usage error is not an outage', async () => {
  const { GH_TOKEN, GITHUB_TOKEN, GITHUB_ACTIONS, ...env } = process.env;
  const runInbox = (...args) => new Promise((resolve) => {
    execFile(process.execPath, [fileURLToPath(new URL('./inbox.mjs', import.meta.url)), ...args], { env }, (error, stdout) => resolve([error?.code, stdout]));
  });
  const [[textCode, text], [jsonCode, json], [usageCode, usage]] = await Promise.all([runInbox(), runInbox('--json'), runInbox('--all')]);
  assert.deepEqual([textCode, jsonCode, usageCode, usage], [1, 1, 1, '']);
  assert.match(text, /^Notices\n  github-unreachable: refusing to call GitHub without the agent token.*\n    next \(agent\): Check the network and /);
  const { ok, reason, notices } = JSON.parse(json);
  assert.deepEqual([ok, notices.map(({ kind, message }) => [kind, message])], [false, [['github-unreachable', reason]]]);
});
