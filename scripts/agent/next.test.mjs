import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHubError, createFixtureClient } from '../lib/github.mjs';
import { loadConfig } from '../lib/config.mjs';
import { findNearestEpic, loadIssueFacts, resolveBase } from '../lib/issue-model.mjs';
import { chooseNext, findHeldHotspots, formatOutput, parseArgs, rankCandidates, unmetReadiness } from './next.mjs';

const configRoot = fileURLToPath(new URL('../lib/fixtures/config-root/', import.meta.url));
const config = { ...await loadConfig({ root: configRoot }), legacyEpics: [1, 5, 9, 10, 20, 30, 334, 335] };
const repoRef = { owner: 'wimdotgg', repo: 'groundwork' };
const BASE = '/repos/wimdotgg/groundwork';
const NOW = new Date('2026-01-01T12:00:00Z');
const minutesAgo = (minutes) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const OWNER = 'wianvdm';
const TOUCHES = 'scripts/a.mjs';
const BODY_TEXT = { Serves: 'E1', 'Acceptance criteria': '- [ ] AC1 done', Touches: TOUCHES };
const OK_BODY = [
  'Outcome', 'Serves', 'Scope', 'Touches', 'Acceptance criteria', 'Verification plan', 'Risk', 'Context',
].map((heading) => `## ${heading}\n${BODY_TEXT[heading] ?? 'x'}\n`).join('\n');
const OLD = minutesAgo(600);

function labeledEvents(labels, actor = OWNER) {
  return labels
    .filter((label) => label === 'accepted' || label.startsWith('priority:'))
    .map((label) => ({ event: 'labeled', label: { name: label }, actor: { login: actor }, created_at: OLD }));
}

// `native: null` on a spec gives a payload without a native type, as a personal account does.
const nativeType = (issue, fallback) => {
  const name = 'native' in issue ? issue.native : issue.type ?? fallback;
  return name === null ? null : { name };
};

// One issue's worth of fixtures for `loadIssueFacts`.
function issueRoutes(issue) {
  const { number, parent = null, labels = [], ref = null, pr = null, subIssueCount = 0 } = issue;
  const own = `${BASE}/issues/${number}`;
  const routes = {
    [`GET ${own}`]: { status: 200, data: {
      number, created_at: issue.createdAt, title: `task ${number}`, type: nativeType(issue, 'Feature'), state: 'open', user: { login: issue.author ?? OWNER },
      body: issue.body ?? OK_BODY, labels: labels.map((name) => ({ name })), parent_issue_url: parent ? `${BASE}/issues/${parent.number}` : null,
      sub_issues_summary: subIssueCount === null ? {} : { total: subIssueCount },
    } },
    [`GET ${own}/timeline?per_page=100`]: { status: 200, data: labeledEvents(labels, issue.labelActor) },
    ...(parent ? { [`GET ${BASE}/issues/${parent.number}/timeline?per_page=100`]: { status: 200, data: labeledEvents(parent.labels, issue.parentActor ?? OWNER) } } : {}),
    [`GET ${own}/parent`]: parent
      ? { status: 200, data: {
        number: parent.number, created_at: parent.createdAt, repository_url: `https://api.github.com${BASE}`, type: nativeType(parent, 'Epic'), state: parent.state,
        labels: parent.labels.map((name) => ({ name })), body: parent.body ?? '## Success criteria\n- [ ] E1 done\n',
      } }
      : { status: 404, data: {} },
    [`GET ${own}/dependencies/blocked_by?per_page=100`]: { status: 200, data: issue.blockedBy ?? [] },
    [`GET ${BASE}/git/ref/heads/issue/${number}`]: ref ? { status: 200, data: { object: { sha: `sha${number}` } } } : { status: 404, data: {} },
    [`GET ${own}/comments?per_page=100`]: { status: 200, data: [] },
    [`GET ${BASE}/pulls?head=wimdotgg%3Aissue%2F${number}&per_page=100&state=all`]: { status: 200, data: pr ? [{
      number: 900 + number, state: pr.state ?? 'open', draft: pr.draft ?? true, head: { ref: `issue/${number}`, repo: { full_name: 'wimdotgg/groundwork' } },
      created_at: pr.createdAt, body: pr.released ? '<!-- groundwork:released -->' : '', labels: (pr.labels ?? []).map((name) => ({ name })),
    }] : [] },
  };
  if (ref) {
    routes[`GET ${BASE}/git/commits/sha${number}`] = { status: 200, data: { message: `chore(claim): #${number} [session s]`, committer: { date: minutesAgo(5) } } };
  }
  if (pr) routes[`GET ${BASE}/issues/${900 + number}/comments?per_page=100`] = { status: 200, data: [] };
  return routes;
}

// `plan`: the text of the merged and approved plan, or null for an Epic without a plan PR.
function planRoutes({ number, plan }) {
  const ok = (data) => ({ status: 200, data });
  const file = ok({ sha: 'blob', encoding: 'base64', content: Buffer.from(plan ?? '').toString('base64') });
  const pull = { number: 800 + number, state: 'closed', merged_at: OLD, base: { ref: `epic/${number}` },
    head: { ref: `plan/${number}`, sha: `${number}`.padStart(40, '0'), repo: { full_name: 'wimdotgg/groundwork' } } };
  const contents = `GET ${BASE}/contents/docs%2Fplans%2F${number}.md?ref=`;
  return {
    [`GET ${BASE}/pulls?head=wimdotgg:plan/${number}&per_page=100&state=all`]: ok(plan === null ? [] : [pull]),
    // Pushed over a minute before the approval: any closer counts as arriving after it (approval-view).
    [`GET ${BASE}/activity?per_page=100&ref=refs/heads/plan/${number}`]: ok([{ activity_type: 'push', after: pull.head.sha, timestamp: minutesAgo(700) }]),
    [`GET ${BASE}/pulls/${pull.number}/reviews?per_page=100`]: ok([{ state: 'APPROVED', commit_id: pull.head.sha, submitted_at: OLD, user: { login: OWNER } }]),
    [`${contents}${pull.head.sha}`]: file, [`${contents}epic/${number}`]: file,
  };
}

// `epics`: [{ number, labels, children: [issue] }]; `tasks` and `bugs` join the one open-issue listing.
// A closed, Epic or untrusted child gets no issue routes: loading its facts would throw, which proves it was skipped from the list.
function world({ epics = [], bugs = [], tasks = [], onCall, epicQuery }) {
  const userOf = (issue) => ({ login: issue.author ?? OWNER });
  const listed = (issue) => ({
    number: issue.number, created_at: issue.createdAt, body: issue.body, type: nativeType(issue, 'Feature'), user: userOf(issue), labels: (issue.labels ?? []).map((name) => ({ name })),
    parent_issue_url: issue.parent ? `${BASE}/issues/${issue.parent.number}` : null,
    sub_issues_summary: issue.listSubIssueCount === null ? {} : { total: issue.listSubIssueCount ?? issue.subIssueCount ?? 0 },
    issue_dependencies_summary: issue.issue_dependencies_summary,
  });
  const routes = {
    [`GET ${BASE}/git/ref/heads/main`]: { status: 200, data: { object: { sha: 'main-sha' } } },
    [`GET ${BASE}/issues?per_page=100&state=open&type=Epic`]: epicQuery ?? { status: 200, data: epics.map((epic) => ({
      number: epic.number, created_at: epic.createdAt, body: epic.body, labels: epic.labels.map((name) => ({ name })),
    })) },
    [`GET ${BASE}/issues?per_page=100&state=open`]: { status: 200, data: [...epics.filter((epic) => epic.native === null), ...bugs, ...tasks].map(listed) },
  };
  const graphql = [];
  const addIssue = (issue) => {
    Object.assign(routes, issueRoutes(issue));
    if (issue.pr) graphql.push({ status: 200, data: { data: { repository: { pullRequest: { isInMergeQueue: false } } } } });
  };
  const addChildren = (parent) => {
    routes[`GET ${BASE}/issues/${parent.number}/sub_issues?per_page=100`] = {
      status: 200,
      data: parent.children.map((child) => ({
        number: child.number, created_at: child.createdAt, body: child.body, state: child.state ?? 'open', type: nativeType(child, 'Feature'),
        ...('native' in child ? { labels: child.labels.map((name) => ({ name })) } : {}), user: userOf(child),
        sub_issues_summary: { total: child.children?.length ?? 0 },
        issue_dependencies_summary: child.issue_dependencies_summary,
      })),
    };
    for (const child of parent.children) {
      const unloaded = child.state === 'closed' || child.type === 'Epic' || child.author;
      if (!unloaded) addIssue({ ...child, parent });
      if (child.children) addChildren({ type: 'Feature', ...child });
    }
  };
  for (const epic of epics) {
    if ('plan' in epic) Object.assign(routes, planRoutes(epic));
    routes[`GET ${BASE}/git/ref/heads/epic/${epic.number}`] = epic.ref ?? { status: 404, data: {} };
    addIssue({ ...epic, type: 'Epic' });
    addChildren(epic);
  }
  for (const issue of [...bugs, ...tasks]) {
    addIssue(issue);
    if (issue.parent) routes[`GET ${BASE}/issues/${issue.parent.number}/parent`] = { status: 404, data: {} };
  }
  if (graphql.length > 0) routes['POST /graphql'] = graphql;
  return createFixtureClient(routes, { onCall });
}

const run = (spec) => rankCandidates({ client: world(spec), repoRef, config, now: NOW });
const order = ({ ranked }) => ranked.map((entry) => entry.pick.number);
const sized = (extra = []) => ['size:M', ...extra];
const task = (number, extra = {}) => ({ number, labels: sized(), ...extra });
const BUG_BODY = `${OK_BODY}\n## Reproduction\nx\n\n## Expected vs actual\nx\n`;
const SPIKE_BODY = ['Question', 'Serves', 'Timebox', 'Output'].map((heading) => `## ${heading}\n${heading === 'Serves' ? 'E1' : 'x'}\n`).join('\n');
const standalone = (number, type = 'Feature', extra = {}) => task(number, {
  type, body: type === 'Bug' ? BUG_BODY : type === 'Spike' ? SPIKE_BODY : OK_BODY, ...extra,
});
const accepted = (number, children, extra = []) => ({ number, labels: ['accepted', ...extra], children });
const dependencySummary = (blockedBy, totalBlockedBy = blockedBy) => ({
  issue_dependencies_summary: { blocked_by: blockedBy, total_blocked_by: totalBlockedBy },
});
const factLoads = (calls, number) => calls.filter(({ method, path }) => method === 'GET' && path === `${BASE}/issues/${number}`).length;
const allFactLoads = (calls) => calls.filter(({ method, path }) => method === 'GET' && /\/issues\/\d+$/.test(path)).length;

test('AC1: a takeover candidate ranks before every fresh task', async () => {
  const stale = { createdAt: minutesAgo(300) };
  const result = await run({ epics: [
    accepted(10, [task(11), task(12, { ref: true, pr: stale })], ['priority:p3']),
    accepted(20, [task(21, { ref: true, pr: { createdAt: minutesAgo(10), released: true } })], ['priority:p0']),
  ] });
  assert.deepEqual(order(result), [21, 12, 11]);
  assert.equal(result.ranked[0].pick.kind, 'takeover');
  assert.equal(result.ranked[0].pick.reason, 'PR #921 carries the released marker');
  assert.equal(result.ranked[1].pick.reason, 'lease on PR #912 expired');
  assert.equal(result.ranked[2].pick.kind, 'fresh');
  assert.equal(result.ranked[0].pick.base, null);
  assert.equal(result.ranked[1].pick.base, null);
  assert.equal(result.ranked[2].pick.base, 'main');
});

test('AC1: a live lease and a needs-decision task are not takeover candidates', async () => {
  const result = await run({ epics: [accepted(10, [
    task(11, { ref: true, pr: { createdAt: minutesAgo(10) } }),
    task(12, { ref: true, labels: sized(['needs-decision']), pr: { createdAt: minutesAgo(300) } }),
  ])] });
  assert.deepEqual(order(result), []);
  assert.deepEqual(result.skipped.map(({ number, code }) => [number, code]), [[11, 'claimed'], [12, 'needs-decision']]);
});

test('AC2: p0 hotfix, then epic priority, then sub-issue order', async () => {
  const result = await run({
    epics: [
      accepted(10, [task(11), task(12)], ['priority:p2']),
      accepted(20, [task(21), task(22)], ['priority:p1']),
      accepted(30, [task(31)]),
    ],
    bugs: [{ number: 40, type: 'Bug', labels: sized(['priority:p0']), body: `${OK_BODY}\n## Reproduction\nx\n\n## Expected vs actual\nx\n` }],
  });
  assert.deepEqual(order(result), [40, 21, 22, 11, 12, 31]);
  assert.equal(result.ranked[0].pick.epic, null);
  assert.equal(result.ranked[0].pick.base, 'main');
  assert.equal(result.ranked[1].pick.epic, 20);
});

test('epic base: next matches the shared resolver and reads each Epic ref once', async () => {
  const calls = [];
  const client = world({
    onCall: (call) => calls.push(call),
    epics: [
      {
        ...accepted(334, [task(1), { number: 3, type: 'Feature', labels: [], children: [task(4)] }]),
        ref: { status: 200, data: { object: { sha: 'epic-sha' } } },
      },
      accepted(335, [task(2)]),
    ],
  });
  const result = await rankCandidates({ client, repoRef, config, now: NOW });
  assert.deepEqual(order(result), [1, 4, 2]);
  assert.deepEqual(result.bases, [{ epic: 334, base: 'epic/334' }, { epic: 335, base: 'main' }]);
  assert.deepEqual(result.ranked.map((entry) => entry.pick.base), ['epic/334', 'epic/334', 'main']);
  for (const epic of [334, 335]) {
    assert.equal(calls.filter((call) => call.path === `${BASE}/git/ref/heads/epic/${epic}`).length, 1);
  }
  for (const { pick } of result.ranked) {
    const issue = { number: pick.number, parent_issue_url: `${BASE}/issues/${pick.epic}` };
    const epic = await findNearestEpic(client, repoRef, issue, config);
    assert.equal(pick.base, (await resolveBase(client, repoRef, epic)).name);
  }
  assert.match(formatOutput({ ...chooseNext(result.ranked, result.skipped), bases: result.bases }, { json: false }), /base epic\/334/);
});

test('epic base: a 403 rejects next with the branch and next action', async () => {
  const epic = { ...accepted(10, [task(11)]), ref: { status: 403, data: { message: 'forbidden' } } };
  await assert.rejects(run({ epics: [epic] }), (error) => {
    assert.ok(error instanceof GitHubError);
    assert.equal(error.status, 403);
    assert.match(error.message, /epic\/10.*forbidden.*check the agent App token.*then rerun/);
    return true;
  });
});

test('AC3: every skipped candidate carries its code and reason', async () => {
  const noForm = '## Outcome\nonly this\n';
  const result = await run({
    epics: [
      accepted(10, [
        task(11),
        task(12, { blockedBy: [{ number: 99, state: 'open' }] }),
        task(13, { ref: true, pr: { createdAt: minutesAgo(10) } }),
        task(14, { ref: true, pr: { createdAt: minutesAgo(10), draft: false } }),
        task(15, { labels: ['size:M', 'needs-format'] }),
        task(16, { body: noForm }),
        { number: 17, labels: [] },
        { number: 18, labels: ['size:L'] },
        task(19, { author: 'stranger' }),
        { number: 30, type: 'Epic', labels: [] },
      ]),
      { number: 20, labels: [], children: [task(21)] },
    ],
  });
  const codes = Object.fromEntries(result.skipped.map(({ number, code }) => [number, code]));
  assert.deepEqual(codes, {
    12: 'blocked', 13: 'claimed', 14: 'in-review', 15: 'needs-format', 16: 'needs-format', 17: 'size',
    18: 'size', 19: 'untrusted-author', 30: 'epic', 21: 'proposed',
  });
  assert.deepEqual(order(result), [11]);
  assert.ok(result.skipped.every((entry) => entry.reason.length > 0));
  assert.equal(result.skipped.find((entry) => entry.number === 16).reason, 'Missing section ## Serves');
});

test('AC4: --json prints the shape fixed in spec 13', async () => {
  const result = await run({ epics: [accepted(10, [task(11), task(12, { labels: [] })])] });
  const choice = chooseNext(result.ranked, result.skipped);
  const json = JSON.parse(formatOutput({ ...choice, bases: result.bases }, { json: true }));
  assert.deepEqual(json, {
    ok: true,
    next: { kind: 'fresh', number: 11, pr: null, epic: 10, base: 'main', title: 'task 11', reason: 'accepted ancestor' },
    skipped: [{ number: 12, code: 'size', reason: 'needs exactly one of size:S or size:M' }],
    bases: [{ epic: 10, base: 'main' }],
  });
  assert.match(formatOutput({ ...choice, bases: result.bases }, { json: false }), /base main/);
});

test('AC1: list payload open blockers skip without loading facts', async () => {
  const calls = [];
  const result = await run({ onCall: (call) => calls.push(call), epics: [accepted(10, [
    task(11, dependencySummary(1)), task(12, dependencySummary(2)), task(13),
  ])] });
  assert.deepEqual(order(result), [13]);
  assert.deepEqual(result.skipped, [
    { number: 11, code: 'blocked', reason: '1 open blocker' },
    { number: 12, code: 'blocked', reason: '2 open blockers' },
  ]);
  assert.equal(factLoads(calls, 11), 0);
  assert.equal(factLoads(calls, 12), 0);
  assert.equal(allFactLoads(calls), 1);
});

test('AC2: zero summary reaches the readiness loader once', async () => {
  const calls = [];
  const result = await run({ onCall: (call) => calls.push(call), epics: [accepted(10, [
    task(11, dependencySummary(0, 1)),
  ])] });
  assert.deepEqual(order(result), [11]);
  assert.equal(factLoads(calls, 11), 1);
});

test('AC2: absent summary reaches the readiness loader once', async () => {
  const calls = [];
  const result = await run({ onCall: (call) => calls.push(call), epics: [accepted(10, [task(11)])] });
  assert.deepEqual(order(result), [11]);
  assert.equal(factLoads(calls, 11), 1);
});

test('AC3: list blocker skip preserves ordering, epic priority, p0 bugs and grouping', async () => {
  const calls = [];
  const body = `${OK_BODY}\n## Reproduction\nx\n\n## Expected vs actual\nx\n`;
  const bug = (number, extra = {}) => ({ number, type: 'Bug', labels: sized(['priority:p0']), body, ...extra });
  const result = await run({
    onCall: (call) => calls.push(call),
    epics: [
      accepted(10, [
        task(11, dependencySummary(1)), task(12, { author: 'stranger', ...dependencySummary(2) }), task(13),
      ], ['priority:p2']),
      accepted(20, [{ number: 21, labels: [], children: [task(22)], ...dependencySummary(3) }], ['priority:p1']),
    ],
    bugs: [bug(40, dependencySummary(1)), bug(41)],
  });
  assert.deepEqual(order(result), [41, 22, 13]);
  assert.deepEqual(result.skipped.map(({ number, code }) => [number, code]), [
    [11, 'blocked'], [12, 'untrusted-author'], [40, 'blocked'],
  ]);
  assert.equal(factLoads(calls, 12), 0);
  assert.equal(factLoads(calls, 40), 0);
});

test('AC5: every candidate blocked formats as ok with null next and all reasons', async () => {
  const result = await run({ epics: [accepted(10, [task(11, dependencySummary(1)), task(12, dependencySummary(2))])] });
  const output = JSON.parse(formatOutput(chooseNext(result.ranked, result.skipped), { json: true }));
  assert.deepEqual(output, {
    ok: true,
    next: null,
    skipped: [
      { number: 11, code: 'blocked', reason: '1 open blocker' },
      { number: 12, code: 'blocked', reason: '2 open blockers' },
    ],
    bases: [],
  });
});

test('AC6: many list blockers load facts only for unblocked tasks', async () => {
  const calls = [];
  const result = await run({ onCall: (call) => calls.push(call), epics: [accepted(10, [
    task(11, dependencySummary(1)), task(12, dependencySummary(2)), task(13, dependencySummary(3)),
    task(14, dependencySummary(4)), task(15), task(16, dependencySummary(5)), task(17),
  ])] });
  assert.deepEqual(order(result), [15, 17]);
  assert.equal(allFactLoads(calls), 2);
});

test('R1: a takeover still needs an accepted epic and no open blockers', async () => {
  const stale = { createdAt: minutesAgo(300) };
  const result = await run({ epics: [
    { number: 10, labels: [], children: [task(11, { ref: true, pr: stale })] },
    accepted(20, [task(21, { ref: true, pr: stale, blockedBy: [{ number: 99, state: 'open' }] })]),
  ] });
  assert.deepEqual(order(result), []);
  assert.deepEqual(result.skipped.map(({ number, code }) => [number, code]), [[11, 'proposed'], [21, 'blocked']]);
});

test('R2: a p0 Bug with a parent outside an open epic is skipped', async () => {
  const body = `${OK_BODY}\n## Reproduction\nx\n\n## Expected vs actual\nx\n`;
  const result = await run({ bugs: [
    { number: 41, type: 'Bug', labels: sized(['priority:p0']), body, parent: { number: 5, labels: ['accepted'] } },
  ] });
  assert.deepEqual(order(result), []);
  assert.deepEqual(result.skipped.map(({ number, code }) => [number, code]), [[41, 'proposed']]);
});

test('R3, R5: grouping issues are walked in order, never offered, and stop at the depth limit', async () => {
  const result = await run({ epics: [accepted(10, [
    task(11),
    { number: 12, labels: [], children: [task(13), task(14, { state: 'closed' }), task(15)] },
    task(16, { state: 'closed' }),
    { number: 17, labels: [], children: [{ number: 18, labels: [], children: [task(19)] }] },
    task(20),
  ])] });
  assert.deepEqual(order(result), [11, 13, 15, 20]);
  assert.deepEqual(result.skipped.map(({ number, code }) => [number, code]), [[18, 'needs-format']]);
  assert.match(result.skipped[0].reason, /depth limit/);
});

test('R6: a ranked entry carries the Touches text', async () => {
  const result = await run({ epics: [accepted(10, [task(11)])] });
  assert.equal(result.ranked[0].touches, TOUCHES);
});

test('R9: both size labels, or size:L with one, is a size skip', async () => {
  const result = await run({ epics: [accepted(10, [
    { number: 11, labels: ['size:S', 'size:M'] },
    { number: 12, labels: ['size:S', 'size:L'] },
    { number: 13, labels: ['size:S'] },
  ])] });
  assert.deepEqual(order(result), [13]);
  assert.deepEqual(result.skipped.map(({ code }) => code), ['size', 'size']);
});

test('AC4: nothing ready is a null next with the skipped list', async () => {
  const result = await run({ epics: [{ number: 10, labels: [], children: [task(11)] }] });
  const json = JSON.parse(formatOutput(chooseNext(result.ranked, result.skipped), { json: true }));
  assert.equal(json.ok, true);
  assert.equal(json.next, null);
  assert.deepEqual(json.skipped.map((entry) => entry.code), ['proposed']);
  assert.match(formatOutput(chooseNext(result.ranked, result.skipped), { json: false }), /^nothing ready\nskipped #11 proposed:/);
});

test('arguments: only --json is accepted', () => {
  assert.deepEqual(parseArgs(['--json']), { json: true });
  assert.deepEqual(parseArgs([]), { json: false });
  assert.throws(() => parseArgs(['--verbose']), /usage/);
});

const HOTSPOT = { name: 'spec', paths: ['docs/spec.md', 'scripts/lib/'] };
const touching = (text) => OK_BODY.replace(TOUCHES, text);
const prFiles = (number, filenames) => ({
  [`GET ${BASE}/pulls/${number}/files?per_page=100`]: { status: 200, data: filenames.map((filename) => ({ filename })) },
});
const openPrs = (pulls, extra = {}) => createFixtureClient({
  [`GET ${BASE}/pulls?per_page=100&state=open`]: { status: 200, data: pulls.map((pull) => typeof pull === 'number' ? { number: pull } : pull) },
  ...extra,
});
const landingPr = (number, epic, fullName = repoRef.owner + '/' + repoRef.repo) => ({
  number, head: { ref: `epic/${epic}`, repo: { full_name: fullName } }, base: { ref: 'main' },
});

test('AC1: a candidate naming a held hotspot by name or path is skipped with the hotspot and PR', async () => {
  const client = openPrs([50, 51], { ...prFiles(50, ['README.md']), ...prFiles(51, ['scripts/lib/x.mjs']) });
  const held = await findHeldHotspots({ client, repoRef }, [HOTSPOT]);
  assert.deepEqual(held, [{ hotspot: HOTSPOT, pr: 51 }]);
  const result = await run({ epics: [accepted(10, [
    task(11, { body: touching('the spec hotspot') }),
    task(12, { body: touching('docs/spec.md') }),
    task(13),
  ])] });
  const chosen = chooseNext(result.ranked, result.skipped, held);
  assert.equal(chosen.next.number, 13);
  assert.deepEqual(chosen.skipped, [
    { number: 11, code: 'hotspot', reason: 'hotspot spec is held by PR #51' },
    { number: 12, code: 'hotspot', reason: 'hotspot spec is held by PR #51' },
  ]);
});

test('AC1: a hotspot no open PR holds does not skip', async () => {
  const held = await findHeldHotspots({ client: openPrs([50], prFiles(50, ['README.md'])), repoRef }, [HOTSPOT]);
  const result = await run({ epics: [accepted(10, [task(11, { body: touching('docs/spec.md') })])] });
  assert.equal(chooseNext(result.ranked, result.skipped, held).next.number, 11);
});

test('AC2: without hotspots no PR is listed and results equal the plain choice', async () => {
  assert.deepEqual(await findHeldHotspots({ client: createFixtureClient({}), repoRef }, []), []);
  const result = await run({ epics: [accepted(10, [task(11, { body: touching('docs/spec.md') })])] });
  assert.deepEqual(chooseNext(result.ranked, result.skipped, []), chooseNext(result.ranked, result.skipped));
});

test('AC3: a takeover candidate is not blocked by its own PR', async () => {
  const result = await run({ epics: [accepted(10, [
    task(11, { ref: true, pr: { createdAt: minutesAgo(300) }, body: touching('docs/spec.md') }),
    task(12, { body: touching('docs/spec.md') }),
  ])] });
  const chosen = chooseNext(result.ranked, result.skipped, [{ hotspot: HOTSPOT, pr: 911 }]);
  assert.equal(chosen.next.number, 11);
  assert.deepEqual(chosen.skipped.map(({ number, code }) => [number, code]), [[12, 'hotspot']]);
});

test('AC1: a same-repository landing exempts only children of its epic, including takeovers', async () => {
  const held = await findHeldHotspots({ client: openPrs([landingPr(50, 10, 'WIMDOTGG/GROUNDWORK')], prFiles(50, ['docs/spec.md'])), repoRef }, [HOTSPOT]);
  assert.deepEqual(held, [{ hotspot: HOTSPOT, pr: 50, landing: 'epic/10' }]);
  const epic = (children) => ({ ...accepted(10, children), ref: { status: 200, data: { object: { sha: 'epic-sha' } } } });
  const fresh = await run({ epics: [epic([task(11, { body: touching('docs/spec.md') })])] });
  assert.equal(chooseNext(fresh.ranked, fresh.skipped, held).next.number, 11);
  const takeover = await run({ epics: [epic([task(12, { ref: true, pr: { createdAt: minutesAgo(300) }, body: touching('docs/spec.md') })])] });
  assert.equal(chooseNext(takeover.ranked, takeover.skipped, held).next.number, 12);
  const other = await run({ epics: [accepted(20, [task(21, { body: touching('docs/spec.md') })])] });
  const chosen = chooseNext(other.ranked, other.skipped, held);
  assert.equal(chosen.next, null);
  assert.deepEqual(chosen.skipped, [{ number: 21, code: 'hotspot', reason: 'hotspot spec is held by PR #50' }]);
});

test('AC1: another PR or a fork landing still holds the hotspot when a landing is listed first', async () => {
  const result = await run({ epics: [{ ...accepted(10, [task(11, { body: touching('docs/spec.md') })]), ref: { status: 200, data: { object: { sha: 'epic-sha' } } } }] });
  for (const [pulls, expectedPr] of [[[landingPr(50, 10), 52], 52], [[landingPr(50, 10), landingPr(51, 10, 'fork/groundwork')], 51]]) {
    const files = { ...prFiles(50, ['docs/spec.md']), ...prFiles(51, ['docs/spec.md']), ...prFiles(52, ['docs/spec.md']) };
    const held = await findHeldHotspots({ client: openPrs(pulls, files), repoRef }, [HOTSPOT]);
    const chosen = chooseNext(result.ranked, result.skipped, held);
    assert.equal(chosen.next, null);
    assert.equal(chosen.skipped[0].reason, `hotspot spec is held by PR #${expectedPr}`);
  }
});

async function readinessOf(spec) {
  const routes = issueRoutes(spec);
  if (spec.parent) routes[`GET ${BASE}/issues/${spec.parent.number}/parent`] = { status: 404, data: {} };
  const client = createFixtureClient(routes);
  const facts = await loadIssueFacts(client, { ...repoRef, number: spec.number }, { config });
  return unmetReadiness(facts, { config, now: NOW });
}

test('readiness: an accepted, sized, unblocked task has nothing unmet', async () => {
  assert.equal(await readinessOf({ number: 5, labels: sized(), parent: { number: 1, labels: ['accepted'] } }), null);
});

test('readiness: standalone empty Serves is valid', async () => {
  const body = OK_BODY.replace('## Serves\nE1', '## Serves\n');
  assert.equal(await readinessOf(standalone(5, 'Feature', { body })), null);
});

test('readiness: names the first unmet item (proposed ancestor, open blocker, missing size, untrusted author)', async () => {
  const parent = { number: 1, labels: ['accepted'] };
  const cases = [
    [{ number: 5, labels: sized(), parent: { number: 1, labels: [] } }, 'proposed'],
    [{ number: 5, labels: sized(), parent, blockedBy: [{ number: 9, state: 'open' }] }, 'blocked'],
    [{ number: 5, labels: [], parent }, 'size'],
    [{ number: 5, labels: sized(), parent, author: 'stranger' }, 'untrusted-author'],
  ];
  for (const [spec, code] of cases) assert.equal((await readinessOf(spec))?.code, code);
});

test('standalone: all four task types with size S or M rank and pass readiness', async () => {
  const types = ['Feature', 'Bug', 'Chore', 'Spike'];
  const tasks = types.flatMap((type, index) => ['size:S', 'size:M'].map((size, offset) => (
    standalone(index * 2 + offset + 1, type, { labels: [size] })
  )));
  const result = await run({ tasks });
  assert.deepEqual(order(result), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(result.ranked.every((entry) => entry.pick.reason === 'standalone task'));
  assert.ok(result.ranked.every((entry) => entry.pick.base === 'main'));
  for (const spec of tasks) assert.equal(await readinessOf(spec), null, spec.type);
});

test('standalone: unsafe or incomplete tasks are refused with actionable reasons', async () => {
  const stale = { createdAt: minutesAgo(300) };
  const result = await run({
    epics: [accepted(9, [task(19, { ref: true, pr: stale, subIssueCount: 1, listSubIssueCount: 0 })])],
    tasks: [
      standalone(10, 'Feature', { author: 'stranger' }), standalone(11, 'Feature', { labels: ['size:L'] }),
      standalone(12, 'Feature', { labels: [] }), standalone(13, 'Feature', { labels: ['size:S', 'size:M'] }),
      standalone(14, 'Feature', dependencySummary(1)), standalone(15, 'Feature', { labels: sized(['needs-decision']) }),
      standalone(16, 'Feature', { listSubIssueCount: 1 }), standalone(17, 'Feature', { subIssueCount: null }),
      standalone(18, 'Feature', { subIssueCount: 1, listSubIssueCount: 0 }),
    ],
  });
  assert.deepEqual(result.skipped.map(({ number, code }) => [number, code]), [
    [19, 'grouping'], [10, 'untrusted-author'], [11, 'proposed'], [12, 'proposed'], [13, 'proposed'],
    [14, 'blocked'], [15, 'needs-decision'], [16, 'grouping'], [17, 'proposed'], [18, 'grouping'],
  ]);
  for (const [number, text] of [[11, 'size:L'], [12, 'size:S or size:M'], [16, 'sub-issues'], [17, 'unknown sub-issue'], [19, 'sub-issues']]) {
    assert.match(result.skipped.find((entry) => entry.number === number).reason, new RegExp(text));
  }
});

test('unknown sub-issue counts refuse ready children and hotfixes, including takeover, but standalone stays proposed', async () => {
  const stale = { createdAt: minutesAgo(300) };
  const result = await run({
    epics: [accepted(10, [
      task(11, { subIssueCount: null, listSubIssueCount: 0 }),
      task(12, { subIssueCount: null, listSubIssueCount: 0, ref: true, pr: stale }),
    ])],
    bugs: [standalone(40, 'Bug', { labels: sized(['priority:p0']), subIssueCount: null })],
    tasks: [standalone(50, 'Feature', { subIssueCount: null })],
  });
  assert.deepEqual(result.skipped.map(({ number, code }) => [number, code]), [
    [11, 'grouping'], [12, 'grouping'], [40, 'grouping'], [50, 'proposed'],
  ]);
  for (const entry of result.skipped.slice(0, 3)) assert.match(entry.reason, /unknown sub-issue count/);
});

test('standalone: children still require known nearest-Epic Serves ids, Bugs included', async () => {
  const invalid = (number, type, serves) => standalone(number, type, {
    body: (type === 'Bug' ? BUG_BODY : OK_BODY).replace('## Serves\nE1', `## Serves\n${serves}`),
  });
  const result = await run({ epics: [accepted(10, [invalid(11, 'Bug', ''), invalid(12, 'Feature', ','), invalid(13, 'Feature', 'E9'), task(14)])] });
  assert.deepEqual(order(result), [14]);
  assert.deepEqual(result.skipped.map(({ number, code }) => [number, code]), [[11, 'needs-format'], [12, 'needs-format'], [13, 'needs-format']]);
});

test('standalone: released and expired PR-only needs-decision takeovers lose to fresh task 3', async () => {
  for (const pr of [{ createdAt: minutesAgo(10), released: true }, { createdAt: minutesAgo(300) }]) {
    const result = await run({ tasks: [standalone(1, 'Feature', { ref: true, pr: { ...pr, labels: ['needs-decision'] } }), standalone(3)] });
    assert.deepEqual(order(result), [3]);
    assert.deepEqual(result.skipped, [{ number: 1, code: 'needs-decision', reason: 'PR #901 carries needs-decision' }]);
  }
});

test('standalone: non-numeric blocked_by loads facts instead of guessing', async () => {
  const calls = [];
  const parented = standalone(2, 'Feature', { parent: { number: 9, labels: ['accepted'] } });
  const result = await run({ onCall: (call) => calls.push(call), tasks: [standalone(1, 'Feature', dependencySummary('unknown')), parented] });
  assert.deepEqual(order(result), [1]);
  assert.deepEqual(result.skipped, []);
  assert.equal(factLoads(calls, 1), 1);
  assert.equal(factLoads(calls, 2), 0);
});

test('standalone: a wrong-actor priority:p0 Bug gets no hotfix rank', async () => {
  const result = await run({ tasks: [
    standalone(1, 'Bug', { labels: sized(['priority:p0']), labelActor: 'stranger' }),
    standalone(2, 'Feature', { labels: sized(['priority:p1']) }),
  ] });
  assert.deepEqual(order(result), [2, 1]);
});

test('standalone: own priority follows epics of equal priority, then issue number', async () => {
  const result = await run({
    epics: [accepted(10, [task(11)], ['priority:p1'])],
    tasks: [standalone(30, 'Feature', { labels: sized(['priority:p1']) }), standalone(20, 'Feature', { labels: sized(['priority:p2']) }), standalone(40)],
  });
  assert.deepEqual(order(result), [11, 30, 20, 40]);
});

const TYPE_LABELS = Object.fromEntries(['Epic', 'Feature', 'Bug', 'Chore', 'Spike'].map((type) => [`type:${type.toLowerCase()}`, type]));
const labelConfig = { ...config, issueTypeLabels: TYPE_LABELS };
const noTypeFilter = { status: 422, data: { message: 'Validation Failed' } };
const rank = (spec, used) => rankCandidates({ client: world(spec), repoRef, config: used, now: NOW });
const byLabel = (issue) => ({
  ...issue, native: null, labels: [...issue.labels, `type:${(issue.type ?? 'Feature').toLowerCase()}`],
  ...(issue.children ? { children: issue.children.map(byLabel) } : {}),
});
const labelWorld = ({ epics = [], bugs = [], tasks = [] }) => ({
  epics: epics.map((epic) => byLabel({ ...epic, type: 'Epic' })), bugs: bugs.map(byLabel), tasks: tasks.map(byLabel),
  epicQuery: noTypeFilter,
});
const hotfix = (number, extra = {}) => ({ number, type: 'Bug', labels: sized(['priority:p0']), body: BUG_BODY, ...extra });
const EQUIVALENTS = {
  'Epics with children': { epics: [accepted(10, [task(11), task(12, { labels: [] })], ['priority:p2']), accepted(20, [task(21)])] },
  'a grouping Feature': { epics: [accepted(10, [{ number: 3, type: 'Feature', labels: [], children: [task(4)] }, task(11)])] },
  'standalone tasks': { tasks: [standalone(40), standalone(41, 'Spike'), standalone(42, 'Chore', { subIssueCount: 2 })] },
  'a hotfix Bug': { epics: [accepted(10, [task(11)])], bugs: [hotfix(50)] },
};

for (const [name, spec] of Object.entries(EQUIVALENTS)) {
  test(`#412 AC5: label-mapped types rank like native ones for ${name}`, async () => {
    const native = await rank(spec, config);
    assert.ok(native.ranked.length > 0);
    assert.deepEqual(await rank(labelWorld(spec), labelConfig), native);
  });
}

test('#412 AC5: a failed Epic query propagates unless it is a 422 and a label maps to Epic', async () => {
  const withoutEpic = { ...config, issueTypeLabels: { 'type:bug': 'Bug' } };
  for (const [epicQuery, used] of [[noTypeFilter, config], [noTypeFilter, withoutEpic], [{ status: 500, data: {} }, labelConfig]]) {
    await assert.rejects(rank({ epicQuery }, used), (error) => error instanceof GitHubError && error.status === epicQuery.status);
  }
});

test('#412 AC1: a type conflict on an issue, child or parent skips that task only', async () => {
  const calls = [];
  const conflicting = (number, extra = {}) => ({ number, native: null, labels: sized(['type:bug', 'type:chore']), ...extra });
  const spec = {
    epics: [accepted(10, [task(11), conflicting(12, { children: [task(13)] })])],
    bugs: [hotfix(80, { parent: conflicting(70) })],
    tasks: [conflicting(60), standalone(61)],
    onCall: (call) => calls.push(call),
  };
  const result = await rank(spec, labelConfig);
  assert.deepEqual(order(result), [11, 61]);
  assert.deepEqual(result.skipped.map(({ number, code }) => [number, code]), [[12, 'type'], [80, 'type'], [60, 'type']]);
  assert.match(result.skipped[1].reason, /issue #70 .*type:bug, type:chore/);
  assert.ok(calls.every(({ path }) => path !== `${BASE}/issues/12/sub_issues?per_page=100`));
});

test('#412 AC3: native types with the mapping configured give the same result and the same calls', async () => {
  const runs = [];
  for (const used of [config, labelConfig]) {
    const calls = [];
    const spec = { epics: [accepted(10, [task(11), task(12, { labels: [] })])], tasks: [standalone(40)], onCall: (call) => calls.push(call) };
    runs.push({ result: await rank(spec, used), calls });
  }
  assert.deepEqual(runs[1], runs[0]);
});

const planned = (number, plan, children, labels = []) => ({ number, plan, labels, children });
const byPlan = (spec, legacyEpics = []) => rank(spec, { ...config, legacyEpics });

test('#398 AC3: children follow the approved plan, then the walk; no label moves a child', async () => {
  const children = [task(11), task(12, { labels: sized(['priority:p0']) }), task(13), { number: 14, labels: [], children: [task(15), task(16), task(17)] }, task(18)];
  const result = await byPlan({ epics: [planned(10, '1. #13\n2. #14\n3. #11\n4. #16\n', children)] });
  assert.deepEqual(order(result), [13, 15, 17, 11, 16, 12, 18]);
  assert.equal(result.ranked[0].pick.reason, 'approved plan');
});

test('#398 AC3: Epics listed in one plan keep its order and inherit urgency, a contradiction restores the labels, a p0 hotfix leads', async () => {
  const cases = [
    ['- #30\n- #20\n', '', [60, 31, 21, 22, 50, 41, 11]], ['- #20\n- #30\n', '', [60, 21, 22, 50, 41, 11, 31]],
    ['- #30\n- #20\n', '- #20\n- #30\n', [60, 21, 22, 50, 41, 11, 31]],
    // A listed Epic binds and pulls no other; #20 itself has no accepted label here.
    ['- #30\n- #20\n', '', [60, 50, 41, 11, 31], [20]],
  ];
  for (const [first, second, expected, listed = []] of cases) {
    const calls = [];
    const epics = [planned(10, first, [task(11)]), planned(20, second, [task(21), task(22)], ['priority:p0']), planned(30, '', [task(31)]), planned(40, '', [task(41)], ['priority:p1'])];
    const tasks = [standalone(50, 'Feature', { labels: sized(['priority:p0']) })];
    assert.deepEqual(order(await byPlan({ epics, tasks, bugs: [hotfix(60)], onCall: (call) => calls.push(call) }, listed)), expected);
    assert.equal(calls.filter(({ path }) => path.includes('head=wimdotgg%3Aplan')).length, epics.length - listed.length);
  }
});

test('#398 AC4: every skip keeps its precedence with an approved and with an unready plan', async () => {
  const claimed = { createdAt: minutesAgo(10) };
  const children = [
    task(11), task(12, { blockedBy: [{ number: 99, state: 'open' }] }), task(13, dependencySummary(1)), task(14, { ref: true, pr: claimed }),
    task(15, { ref: true, pr: { ...claimed, draft: false } }), task(16, { labels: sized(['needs-decision']) }), task(17, { labels: ['size:L'] }),
    task(18, { author: 'stranger' }), task(19, { subIssueCount: 1 }), task(20, { labels: sized(['needs-format']) }), task(22, { ref: true, pr: { ...claimed, state: 'closed' } }),
  ];
  const same = { 13: 'blocked', 14: 'claimed', 15: 'in-review', 16: 'needs-decision', 18: 'untrusted-author', 19: 'grouping', 22: 'orphaned' };
  const cases = [['- #11\n', [11], { 12: 'blocked', 17: 'size', 20: 'needs-format' }], [null, [], { 11: 'proposed', 12: 'proposed', 17: 'proposed', 20: 'proposed' }]];
  for (const [plan, ready, codes] of cases) {
    const result = await byPlan({ epics: [planned(10, plan, children, ['accepted'])] });
    assert.deepEqual(order(result), ready);
    assert.deepEqual(Object.fromEntries(result.skipped.map(({ number, code }) => [number, code])), { ...same, ...codes });
  }
});

test('#398 AC6: Epic #334 with a valid accepted label stays ready and causes no plan request', async () => {
  const calls = [];
  const result = await rank({ epics: [accepted(334, [task(12), task(11)])], onCall: ({ path }) => calls.push(path) }, { ...config, legacyEpics: [334] });
  assert.deepEqual(result.ranked.map(({ pick }) => [pick.number, pick.reason]), [[12, 'accepted ancestor'], [11, 'accepted ancestor']]);
  assert.ok(calls.every((path) => !path.includes('plan')));
});

const adoption = (baselined) => ({ adopted: true, adoptedAt: Date.parse(OLD), baselined: new Set(baselined) });
const marked = { body: `<!-- groundwork:picked-up -->\n${OK_BODY}` };
const early = { createdAt: minutesAgo(900) };
const rankAdopted = (spec, used) => rankCandidates({ client: world(spec), repoRef, config, adoption: used, now: NOW });

test('#414 AC2: a baselined issue is offered by no path, until it alone is picked up', async () => {
  const calls = [];
  const grouping = { number: 3, type: 'Feature', labels: [], children: [task(4)] };
  const stale = task(12, { ref: true, pr: { createdAt: minutesAgo(300) } });
  const spec = {
    epics: [accepted(10, [task(11), stale, task(13), grouping]), planned(8, '', [task(81)], ['accepted'])],
    tasks: [standalone(40, 'Feature', early), standalone(41)], bugs: [hotfix(50)], onCall: (call) => calls.push(call),
  };
  const result = await rankAdopted(spec, adoption([11, 12, 3, 8, 40, 50]));
  assert.deepEqual([order(result), result.skipped, result.baselined], [[13, 4, 41], [], 2]);
  assert.deepEqual([11, 12, 40, 50, 81].map((number) => factLoads(calls, number)), [0, 0, 0, 0, 0]);
  assert.ok(calls.every(({ path }) => !path.includes('plan') && !path.includes('/issues/8/')));
  const picked = { ...spec, tasks: [standalone(40, 'Feature', { ...early, ...marked }), standalone(41)] };
  assert.deepEqual(order(await rankAdopted(picked, adoption([11, 12, 3, 8, 40, 50]))), [13, 4, 40, 41]);
});

test('#414 AC2: a picked-up issue with a parent and no Epic is offered; with an Epic off the walk it says why', async () => {
  const under = (number, parent) => standalone(number, 'Feature', { parent, ...early, ...marked });
  const feature = { number: 3, type: 'Feature', labels: [] };
  const epics = [
    [{ number: 8, labels: ['accepted'] }, /^Epic #8 is in the adoption baseline/],
    [{ number: 9, labels: ['accepted'], state: 'closed' }, /^Epic #9 is closed$/],
    [{ number: 10, labels: ['accepted'] }, /^the sub-issue walk of Epic #10 does not reach it$/],
  ];
  for (const [epic, reason] of epics) {
    const result = await rankAdopted({ tasks: [under(42, feature), under(43, epic), under(44, feature)] }, adoption([8, 42, 43]));
    assert.deepEqual(order(result), [42]);
    assert.deepEqual(result.skipped.map(({ number, code }) => [number, code]), [[43, 'proposed']]);
    assert.match(result.skipped[0].reason, reason);
  }
});

test('#414 AC2: the count of baselined open issues ends the output, and nothing is added without one', async () => {
  const left = await rankAdopted({ tasks: [standalone(40), standalone(41)] }, adoption([40, 41]));
  const text = formatOutput({ next: null, ...left }, { json: false });
  assert.match(text.split('\n').at(-1), /^left out 2 open baselined issues\. Children of baselined Epics are left out too\. .*pick-up --issue N/);
  assert.equal(JSON.parse(formatOutput({ next: null, ...left }, { json: true })).baselined, 2);
  const none = await rankAdopted({ tasks: [standalone(40)] }, adoption([]));
  assert.equal('baselined' in none, false);
  assert.doesNotMatch(formatOutput({ next: null, ...none }, { json: true }), /baselined/);
});

test('#414 AC6: label-mapped types keep the baseline, and closed stage children stay closed', async () => {
  const closed = [task(14, { state: 'closed' }), task(15, { state: 'closed' })];
  const spec = { epics: [accepted(10, [task(11), task(13), ...closed])], tasks: [standalone(40), standalone(41)] };
  const used = adoption([11, 14, 40]);
  const native = await rankAdopted(spec, used);
  assert.deepEqual(order(native), [13, 41]);
  const mapped = await rankCandidates({ client: world(labelWorld(spec)), repoRef, config: labelConfig, adoption: used, now: NOW });
  assert.deepEqual(mapped, native);
});

test('#414 AC2: an issue opened after adoption is offered although the baseline lists its number', async () => {
  const late = { createdAt: minutesAgo(100) };
  const spec = { epics: [{ ...accepted(10, [task(11, late), task(12)]), ...late }], tasks: [standalone(40, 'Feature', late)] };
  const result = await rankAdopted(spec, adoption([10, 11, 12, 40]));
  assert.deepEqual([order(result), 'baselined' in result], [[11, 40], false]);
});

test('#573 AC2: a picked-up issue is offered only as the ordinary rules allow', async () => {
  const picked = (number, extra) => standalone(number, 'Feature', { ...early, ...marked, ...extra });
  const tasks = [picked(40, { author: 'stranger' }), picked(41, { body: `<!-- groundwork:picked-up -->\nold text` })];
  const epic = { ...planned(8, null, [task(81)]), ...early, ...marked };
  const result = await rankAdopted({ tasks, epics: [epic] }, adoption([8, 40, 41]));
  assert.deepEqual(order(result), []);
  const skips = Object.fromEntries(result.skipped.map(({ number, code, reason }) => [number, `${code}: ${reason}`]));
  assert.match(skips[40], /^untrusted-author/);
  assert.match(skips[41], /^needs-format: Missing section ## Outcome/);
  assert.match(skips[81], /^proposed: Epic #8 has no approved plan/);
});
