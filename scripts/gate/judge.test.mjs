import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { createFixtureClient } from '../lib/github.mjs';
import { judgePull } from './judge.mjs';
import { readVerdict, textHash } from './post.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const config = { ...await loadConfig({ root: ROOT }), checks: { required: ['scripts'] } };
const [REPO, AGENT] = ['wimdotgg/groundwork', 'wimdotgg-agent[bot]'];
const [HEAD, OTHER, BASE] = ['a', 'b', 'c'].map((digit) => digit.repeat(40));
const [OPENED, LATER] = ['2026-01-02T00:00:00Z', '2026-01-03T00:00:00Z'];

const ok = (data) => ({ status: 200, data });
const one = (route) => `GET /repos/${REPO}/${route}`;
const list = (route, query = '') => one(`${route}?${query}per_page=100`);
const [OPEN, PULL, FILES, REVIEWS, JOBS] = [list('pulls', 'state=open&'), one('pulls/7'), list('pulls/7/files'), list('pulls/7/reviews'), list('actions/runs/1/jobs')];
const headOf = (ref, sha = HEAD) => ({ sha, ref, repo: { full_name: REPO, owner: { login: 'wimdotgg' } } });
const STATE = ['Done', 'In progress', 'Next', 'Proven', 'Unproven', 'Rejected', 'Gotchas', 'Open'].map((field) => `${field}: none`).join('\n');
const BODY = `Closes #5\n\n## Evidence\n| Criterion | Evidence |\n|---|---|\n| AC1 | test run |\n\n## State  (checkpoint 1)\n${STATE}\n\n---\nAgent: model/harness · session s-1`;
const taskBody = (serves) => ['Outcome', 'Serves', 'Scope', 'Touches', 'Acceptance criteria', 'Verification plan', 'Risk', 'Context']
  .map((name) => `## ${name}\n${{ Serves: serves, 'Acceptance criteria': '- [ ] AC1 done' }[name] ?? 'text'}`).join('\n\n');
const livePull = (changes) => ({ number: 7, state: 'open', title: 'chore: tidy notes', body: BODY, draft: false, user: { login: AGENT },
  base: { ref: 'main', sha: BASE }, head: headOf('issue/5'), changed_files: 1, created_at: OPENED, ...changes });
const review = (login, state, body) => ({ user: { login }, state, commit_id: HEAD, submitted_at: LATER, body });
const reviewed = review(AGENT, 'COMMENTED', 'Reviewer: model/harness · session s-2');
const file = (changes) => ({ filename: 'docs/notes.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n a\n+b', sha: BASE, ...changes });
const jobs = (status, conclusion) => ok({ jobs: [{ name: 'scripts', status, conclusion, html_url: null }] });
const issue = (number, changes) => ({ number, title: 'Task', state: 'open', user: { login: AGENT }, type: { name: 'Chore' }, labels: [{ name: 'size:S' }],
  body: taskBody(''), sub_issues_summary: { total: 0 }, html_url: `https://github.com/${REPO}/issues/${number}`, ...changes });
const epic = issue(3, { type: { name: 'Epic' }, labels: [], body: '## Success criteria\n- [ ] E1 done', sub_issues_summary: { total: 1 },
  repository_url: `https://api.github.com/repos/${REPO}` });

function mainRoutes(pull = livePull()) {
  return {
    [OPEN]: ok([pull]), [PULL]: ok(pull), [REVIEWS]: ok([reviewed]), [FILES]: ok([file()]), [list('issues/7/events')]: ok([]),
    [list('issues/7/timeline')]: ok([]), [list('pulls/7/commits')]: ok([{ author: { login: AGENT }, commit: { message: 'chore: x' } }]),
    [list('actions/runs', `event=pull_request&head_sha=${HEAD}&`)]: ok({ workflow_runs: [{ id: 1, event: 'pull_request', head_sha: HEAD,
      created_at: LATER, head_branch: pull.head.ref, head_repository: { full_name: REPO } }] }),
    [JOBS]: jobs('completed', 'success'), [list('pulls', `head=wimdotgg:${pull.head.ref}&state=closed&`)]: ok([]),
    [one('issues/7')]: ok({ labels: [], title: pull.title, body: pull.body }), [list('issues/7/comments')]: ok([]), [one('issues/5')]: ok(issue(5)),
    [list('issues/5/timeline')]: ok([]), [one('issues/5/parent')]: { status: 404 }, [list('issues/5/dependencies/blocked_by')]: ok([]),
    [one('git/ref/heads/issue/5')]: ok({ object: { sha: HEAD } }), [one(`git/commits/${HEAD}`)]: ok({ message: 'x' }),
    [list('issues/5/comments')]: ok([]), [list('pulls', 'head=wimdotgg:issue/5&state=all&')]: ok([pull]),
    'POST /graphql': ok({ data: { repository: { pullRequest: { isInMergeQueue: false } } } }),
  };
}

function childRoutes(pull = livePull({ base: { ref: 'epic/3', sha: BASE } })) {
  const plan = { number: 8, merged_at: OPENED, head: headOf('plan/3'), base: { ref: 'epic/3' } };
  const planFile = ok({ type: 'file', sha: BASE, encoding: 'base64', content: '' });
  return {
    ...mainRoutes(pull), [OPEN]: ok([pull, { number: 9, head: headOf('epic/3', OTHER), base: { ref: 'main' } }]),
    [one('issues/5')]: ok(issue(5, { body: taskBody('E1') })), [one('issues/5/parent')]: ok(epic), [one('issues/3/parent')]: { status: 404 },
    [list('issues/3/timeline')]: ok([]), [one('git/ref/heads/epic/3')]: ok({ object: { sha: BASE } }), [one('issues/3')]: ok(epic),
    [list('pulls', 'head=wimdotgg:plan/3&state=all&')]: ok([plan]), [list('pulls/8/reviews')]: ok([review('wianvdm', 'APPROVED', '')]),
    [one(`contents/docs%2Fplans%2F3.md?ref=${HEAD}`)]: planFile, [one('contents/docs%2Fplans%2F3.md?ref=epic%2F3')]: planFile,
  };
}

const landingRoutes = () => ({
  ...childRoutes(livePull({ head: headOf('epic/3') })), [list('issues/3/dependencies/blocked_by')]: ok([]), [list('issues/3/comments')]: ok([]),
  [one('git/ref/heads/issue/3')]: { status: 404 }, [list('pulls', 'head=wimdotgg:issue/3&state=all&')]: ok([]),
  [list('pulls', 'base=epic/3&state=closed&')]: ok([]),
  [list('issues/3/sub_issues')]: ok([issue(5, { state: 'closed', state_reason: 'completed' })]),
});

const findCleanUpdates = async () => ({ from: [], stop: { commit: HEAD, reason: 'an ordinary commit' } });

async function judged(routes, { queuedBase, evaluators, calls = [], root = ROOT } = {}) {
  const client = createFixtureClient(routes, { onCall: (call) => calls.push(call) });
  const live = routes[PULL].data;
  const context = { client, repo: { owner: 'wimdotgg', repo: 'groundwork' }, repoUrl: `https://github.com/${REPO}`, config, root, env: {} };
  const subject = queuedBase ? { live, queuedBase } : { live, openPulls: routes[OPEN].data };
  const judgement = await judgePull(context, subject, { findCleanUpdates, ...evaluators });
  // What post.mjs accepts, once main.mjs has added its own fields.
  const verdict = { version: 1, mode: 'active', headSha: live.head.sha, moreFailures: 0, ...judgement };
  assert.ok(readVerdict(JSON.stringify(verdict), { mode: 'active' }), JSON.stringify(verdict));
  return judgement;
}
const kinds = ({ failures }) => failures.map((failure) => failure.kind);

test('a good PR to main, child of an Epic and merge group pass, with reads only and nothing printed', async (t) => {
  const printed = [t.mock.method(process.stdout, 'write'), t.mock.method(process.stderr, 'write')];
  const calls = [];
  for (const [routes, options] of [[mainRoutes(), {}], [childRoutes(), {}], [mainRoutes(), { queuedBase: 'main' }]]) {
    const live = routes[PULL].data;
    const judgement = await judged(routes, { ...options, calls });
    assert.deepEqual(Object.keys(judgement), ['pull', 'commentOn', 'result', 'failures', 'warnings', 'details']);
    assert.deepEqual([judgement.failures, judgement.result, judgement.commentOn, judgement.pull.number], [[], 'pass', [7], 7]);
    assert.deepEqual(judgement.pull, { number: 7, url: `https://github.com/${REPO}/pull/7`, headSha: HEAD, baseRef: live.base.ref, draft: false,
      textHash: textHash(live) });
  }
  // The test runner writes its own reports as bytes; anything the judge printed would be text.
  assert.deepEqual(printed.flatMap(({ mock }) => mock.calls).filter((call) => typeof call.arguments[0] === 'string'), []);
  // The one POST is the merge-queue query of loadIssueFacts in scripts/lib/issue-model.mjs.
  assert.deepEqual([...new Set(calls.filter((call) => call.method !== 'GET').map((call) => call.path))], ['/graphql']);
});

const PLANS = list('pulls', 'head=wimdotgg:plan/3&state=all&');
const without = (route) => ({ [route]: undefined });
const stale = { [REVIEWS]: ok([{ ...reviewed, commit_id: OTHER }]) };
// One row per fact of contract section 2 that judge.mjs reads: the read that fails and the refusals it must add.
const FACTS = [
  [mainRoutes, without(one('issues/5')), ['metadata-unread', 'approval-unread']],
  [mainRoutes, without(one('issues/7')), ['metadata-unread', 'size-unread', 'integrity-unread']],
  [mainRoutes, { [PULL]: ok(livePull({ changed_files: 2 })) }, ['size-unread', 'integrity-unread', 'approval-unread']],
  [mainRoutes, without(FILES), ['files-unread', 'size-unread', 'integrity-unread', 'approval-unread']],
  [mainRoutes, without(REVIEWS), ['reviews-unread', 'review-unread']],
  [mainRoutes, without(list('pulls/7/commits')), ['commitAuthors-unread', 'approval-unread']],
  [mainRoutes, without(list('issues/7/events')), ['baseChangedAt-unread', 'checks-unread']],
  [mainRoutes, without(list('actions/runs', `event=pull_request&head_sha=${HEAD}&`)), ['runs-unread', 'checks-unread']],
  [mainRoutes, without(JOBS), ['runs-unread', 'checks-unread']],
  [mainRoutes, { [PULL]: ok(livePull({ body: `${BODY}\nMore.` })) }, ['review-footer']],
  [mainRoutes, stale, ['review-stale']],
  [childRoutes, without(one('issues/3')), ['epicState-unread', 'unreadable-fact']],
  [childRoutes, without(PLANS), ['metadata-unread']],
  // The metadata collector reads the plan first; only the read after it fails here.
  [childRoutes, { [PLANS]: [childRoutes()[PLANS]] }, ['epicPlan-unread', 'unreadable-fact']],
  [childRoutes, without(OPEN), ['openEpicPrs-unread', 'unreadable-fact'], 'epic/3'],
  [childRoutes, without(one('git/ref/heads/epic/3')), ['metadata-unread']],
  [landingRoutes, without(list('issues/3/sub_issues')), ['landing-unreadable']],
];

test('every fact that cannot be read is a refusal', async () => {
  for (const [world, change, expected, queuedBase] of FACTS) {
    const before = kinds(await judged(world(), { queuedBase }));
    const after = await judged({ ...world(), ...change }, { queuedBase });
    assert.equal(after.result, 'fail');
    for (const kind of expected) assert.ok(kinds(after).includes(kind) && !before.includes(kind), `${kind} in ${kinds(after)}, before ${before}`);
  }
  await assert.rejects(judged(mainRoutes(), { root: os.tmpdir() }), /ENOENT/);
});

test('an evaluator that throws is a refusal', async () => {
  for (const name of ['Base', 'Metadata', 'Approvals', 'Checks', 'Size', 'Integrity', 'Review', 'Landing']) {
    const judgement = await judged(mainRoutes(), { evaluators: { [`evaluate${name}`]: () => { throw new Error('broken'); } } });
    assert.equal(judgement.result, 'fail', name);
    assert.ok(kinds(judgement).includes(`${name.toLowerCase()}-unread`), name);
  }
  const evaluators = { findCleanUpdates: async () => { throw new Error('broken'); } };
  assert.deepEqual(kinds(await judged(mainRoutes(), { evaluators })), ['clean-update-unread']);
  // The review rule then counts the current head only, and says where the search stopped.
  const unreviewed = await judged({ ...mainRoutes(), ...stale }, { evaluators });
  assert.deepEqual([unreviewed.result, kinds(unreviewed)], ['fail', ['review-stale', 'clean-update-unread']]);
  assert.match(unreviewed.failures[0].why, /could not compute them; it stopped at `a{40}`: `broken`/);
});

const mergeBase = { [one(`compare/${BASE}...${HEAD}`)]: ok({ merge_base_commit: { sha: OTHER } }) };
const blobAt = (name, sha) => ({ ...mergeBase, [one(`contents/${name}?ref=${OTHER}`)]: ok({ sha }) });
const unshown = (changes) => file({ filename: 'scripts/x.test.mjs', additions: 0, patch: undefined, ...changes });
const withFile = (listed, routes) => ({ ...mainRoutes(), ...routes, [FILES]: ok([listed]) });

test('a PR edited between two reads, a moved queue base and a hidden change of a guarded file are refused', async () => {
  const edited = { ...mainRoutes(), [one('issues/7')]: ok({ labels: [], title: 'chore: other', body: BODY }) };
  assert.ok(kinds(await judged(edited)).includes('pull-changed'));
  // The legacy collector reads the PR again: there it is a draft, unlike the PR that was found.
  const drafted = { ...mainRoutes(), [PULL]: [ok(livePull({ draft: true }))] };
  const client = createFixtureClient(drafted);
  const context = { client, repo: { owner: 'wimdotgg', repo: 'groundwork' }, repoUrl: `https://github.com/${REPO}`, config, root: ROOT, env: {} };
  assert.ok(kinds(await judgePull(context, { live: livePull(), openPulls: [] }, { findCleanUpdates })).includes('pull-changed'));
  assert.deepEqual(kinds(await judged(mainRoutes(), { queuedBase: 'epic/3' })), ['merge-group-base']);
  for (const status of ['modified', 'changed']) {
    const routes = withFile(unshown({ status }), blobAt('scripts/x.test.mjs', HEAD));
    assert.ok(kinds(await judged(routes)).includes('integrity'), status);
  }
  const moved = withFile(unshown({ status: 'renamed', previous_filename: 'scripts/old.test.mjs' }), blobAt('scripts/old.test.mjs', BASE));
  assert.deepEqual(kinds(await judged(moved)), []);
});

const contentOf = (text) => ok({ encoding: 'base64', content: Buffer.from(text).toString('base64') });
const added = (changes, content) => withFile(unshown({ status: 'added', ...changes }), { [one(`contents/scripts/x.test.mjs?ref=${HEAD}`)]: content });
// Joined here, so that this file holds no suppression itself.
const SUPPRESSION = `// ${['eslint', 'disable'].join('-')}\n`;

test('an added file whose patch GitHub leaves out is judged on its content, and refused when that cannot be read', async () => {
  assert.deepEqual(kinds(await judged(added({ additions: 2 }, contentOf('const a = 1;\nconst b = 2;\n')))), []);
  for (const additions of [0, 1]) assert.deepEqual(kinds(await judged(added({ additions }, contentOf(SUPPRESSION)))), ['integrity']);
  const unreadable = ok({ encoding: 'none', content: '' });
  for (const changes of [{}, { patch: '' }]) assert.deepEqual(kinds(await judged(added(changes, unreadable))), ['integrity-unread']);
  assert.deepEqual(kinds(await judged(added({}, { status: 403 }))), ['integrity-unread']);
});

test('an unread blob ID is a warning, and the file still counts as changed', async () => {
  const pure = { status: 'renamed', previous_filename: 'docs/old.md', additions: 0, patch: undefined };
  const notes = await judged(withFile(file(pure), {}));
  assert.deepEqual([notes.result, notes.failures], ['pass', []]);
  assert.match(notes.warnings.join('\n'), /contentUnchanged could not be read: `.*no fixture/);
  const guarded = await judged(withFile(unshown({ status: 'renamed', previous_filename: 'scripts/old.test.mjs' }), {}));
  assert.deepEqual([guarded.result, kinds(guarded)], ['fail', ['integrity']]);
});

test('waiting project checks give pending only when nothing else is refused', async () => {
  const waiting = { ...mainRoutes(), [JOBS]: jobs('in_progress', null) };
  assert.equal((await judged(waiting)).result, 'pending');
  assert.equal((await judged({ ...waiting, [REVIEWS]: ok([]) })).result, 'fail');
});


// The approval was given on OTHER; GitHub has since moved its commit_id to HEAD.
function movedApproval(routes) {
  const [pushed, submitted] = ['2026-01-04T00:00:00Z', '2026-01-03T12:00:00Z'];
  const approval = { ...review('wianvdm', 'APPROVED', 'size-exception: 500/1'), submitted_at: submitted };
  const { ref } = routes[PULL].data.head;
  return { ...routes, [FILES]: ok([file({ filename: 'AGENTS.md', additions: 500 })]), [REVIEWS]: ok([reviewed, approval]),
    [list('activity', `ref=refs/heads/${ref}&`)]: ok([{ activity_type: 'push', after: HEAD, timestamp: pushed },
      { activity_type: 'push', after: OTHER, timestamp: OPENED }]) };
}

test('an approval that GitHub moved counts, with its exception line, only over clean updates, also on a child', async () => {
  for (const [routes, refusals] of [[mainRoutes(), ['approval-protected', 'size']], [childRoutes(), ['size']]]) {
    let searches = 0;
    const found = (from) => async () => {
      searches += 1;
      return { from, stop: { commit: HEAD, reason: 'an ordinary commit' } };
    };
    const kept = await judged(movedApproval(routes), { evaluators: { findCleanUpdates: found([OTHER]) } });
    assert.deepEqual(kinds(kept).filter((kind) => refusals.includes(kind)), []);
    const lost = await judged(movedApproval(routes), { evaluators: { findCleanUpdates: found([]) } });
    assert.deepEqual(kinds(lost).filter((kind) => refusals.includes(kind)), refusals);
    assert.equal(searches, 2);
  }
});

test('a child without an approval is judged without a search for clean updates', async () => {
  const evaluators = { findCleanUpdates: async () => { throw new Error('searched'); } };
  assert.deepEqual(kinds(await judged(childRoutes(), { evaluators })), []);
});
