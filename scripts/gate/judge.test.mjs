import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as claim from '../agent/claim.mjs';
import { loadConfig } from '../lib/config.mjs';
import { createFixtureClient } from '../lib/github.mjs';
import { fillTemplate } from '../lib/markdown.mjs';
import { assertVoice } from './assert-voice.mjs';
import { issueFor } from './dependency-lane.mjs';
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
const review = (login, state, body) => ({ user: { login }, state, commit_id: HEAD, submitted_at: LATER, body, node_id: 'R1' });
const reviewed = review(AGENT, 'COMMENTED', 'Reviewer: model/harness · session s-2');
const file = (changes) => ({ filename: 'docs/notes.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n a\n+b', sha: BASE, ...changes });
const jobs = (status, conclusion) => ok({ jobs: [{ name: 'scripts', status, conclusion, html_url: null }] });
const issue = (number, changes) => ({ number, title: 'Task', state: 'open', user: { login: AGENT }, type: { name: 'Chore' }, labels: [{ name: 'size:S' }],
  body: taskBody(''), sub_issues_summary: { total: 0 }, html_url: `https://github.com/${REPO}/issues/${number}`, ...changes });
const epic = issue(3, { type: { name: 'Epic' }, labels: [], body: '## Success criteria\n- [ ] E1 done', sub_issues_summary: { total: 1 },
  repository_url: `https://api.github.com/repos/${REPO}` });

// One answer for the merge-queue query and for the edits of a review.
const graphqlAnswer = (lastEditedAt) => ok({ data: { repository: { pullRequest: { isInMergeQueue: false } }, nodes: [{ id: 'R1', lastEditedAt }] } });

function mainRoutes(pull = livePull()) {
  return {
    [OPEN]: ok([pull]), [PULL]: ok(pull), [REVIEWS]: ok([reviewed]), [FILES]: ok([file()]), [list('issues/7/events')]: ok([]),
    [list('issues/7/timeline')]: ok([]), [list('pulls/7/commits')]: ok([{ author: { login: AGENT }, commit: { message: 'chore: x' } }]),
    [list('actions/runs', `event=pull_request&head_sha=${HEAD}&`)]: ok({ workflow_runs: [{ id: 1, workflow_id: 5, run_number: 3, status: 'completed', conclusion: null, event: 'pull_request', head_sha: HEAD,
      created_at: LATER, head_branch: pull.head.ref, head_repository: { full_name: REPO } }] }),
    [JOBS]: jobs('completed', 'success'), [list('pulls', `head=wimdotgg:${pull.head.ref}&state=closed&`)]: ok([]),
    [one('issues/7')]: ok({ labels: [], title: pull.title, body: pull.body }), [list('issues/7/comments')]: ok([]), [one('issues/5')]: ok(issue(5)),
    [list('issues/5/timeline')]: ok([]), [one('issues/5/parent')]: { status: 404 }, [list('issues/5/dependencies/blocked_by')]: ok([]),
    [one('git/ref/heads/issue/5')]: ok({ object: { sha: HEAD } }), [one(`git/commits/${HEAD}`)]: ok({ message: 'x' }),
    [list('issues/5/comments')]: ok([]), [list('pulls', 'head=wimdotgg:issue/5&state=all&')]: ok([pull]),
    'POST /graphql': graphqlAnswer(null),
  };
}

function childRoutes(pull = livePull({ base: { ref: 'epic/3', sha: BASE } })) {
  const plan = { number: 8, merged_at: OPENED, head: headOf('plan/3'), base: { ref: 'epic/3' } };
  const planFile = ok({ type: 'file', sha: BASE, encoding: 'base64', content: '' });
  return {
    ...mainRoutes(pull), [OPEN]: ok([pull, { number: 9, head: headOf('epic/3', OTHER), base: { ref: 'main' } }]),
    [one('issues/5')]: ok(issue(5, { body: taskBody('E1') })), [one('issues/5/parent')]: ok(epic), [one('issues/3/parent')]: { status: 404 },
    [list('issues/3/timeline')]: ok([]), [one('git/ref/heads/epic/3')]: ok({ object: { sha: BASE } }), [one('issues/3')]: ok(epic),
    [list('activity', 'ref=refs/heads/plan/3&')]: ok([{ activity_type: 'push', after: HEAD, timestamp: OPENED }]),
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

async function judged(routes, { queuedBase, evaluators, calls = [], root = ROOT, env = {}, legacyEpics = config.legacyEpics, rules } = {}) {
  const client = createFixtureClient(routes, { onCall: (call) => calls.push(call) });
  const live = routes[PULL].data;
  const context = { client, repo: { owner: 'wimdotgg', repo: 'groundwork' }, repoUrl: `https://github.com/${REPO}`, config: { ...config, legacyEpics, ...rules }, root, env };
  const subject = queuedBase ? { live, queuedBase } : { live, openPulls: routes[OPEN].data };
  const judgement = await judgePull(context, subject, { findCleanUpdates, ...evaluators });
  judgement.failures.forEach(assertVoice);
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

test('#575 AC1, AC2: a child of an Epic with another base gets one command, to epic/E, and passes after it', async () => {
  const wrong = await judged(childRoutes(livePull({ base: { ref: 'dev', sha: BASE } })));
  assert.deepEqual([wrong.result, kinds(wrong)], ['fail', ['base-branch']]);
  assert.match(wrong.failures[0].next, /^Run `node scripts\/agent\/token\.mjs exec -- gh pr edit 7 --base epic\/3`\. Then close and reopen the PR/);
  assert.deepEqual(kinds(await judged(childRoutes())), []);
});

test('#575 AC1: what a re-run would repeat has a repair, and the repair ends the refusal', async () => {
  const rules = { issueTypeLabels: { bug: 'Bug', chore: 'Chore' } };
  const labelled = (...names) => ({ [one('issues/5')]: ok(issue(5, { type: null, labels: ['size:S', ...names].map((name) => ({ name })) })) });
  const commits = (count) => ({ [list('pulls/7/commits')]: ok(Array(count).fill({ author: { login: AGENT }, commit: { message: 'chore: x' } })) });
  const closed = (time) => ({ [list('pulls', 'head=wimdotgg:issue/5&state=closed&')]: ok([{ number: 6, closed_at: time }]) });
  for (const [broken, repaired, kind, next] of [
    [labelled('bug', 'chore'), labelled('chore'), 'metadata-unread', /^Give that issue .*exactly one .* Re-run Gate /],
    [{ [FILES]: ok(Array(3000).fill(file())), [PULL]: ok(livePull({ changed_files: 3001 })) }, {}, 'size-unread', /^Split the PR: .* new head needs/],
    [commits(250), commits(249), 'approval-unread', /^Close this PR and open a new one for a new issue.*fewer than 250/],
    [closed('2026-01-04T00:00:00Z'), closed(OPENED), 'check-missing', /^Close and reopen the PR/],
  ]) {
    const refused = await judged({ ...mainRoutes(), ...broken }, { rules });
    assert.match(refused.failures.find((failure) => failure.kind === kind)?.next, next);
    assert.deepEqual(kinds(await judged({ ...mainRoutes(), ...repaired }, { rules })), [], kind);
  }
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
  const requeue = await judged(mainRoutes(), { queuedBase: 'epic/3' });
  assert.deepEqual(kinds(requeue), ['merge-group-base']);
  assert.match(requeue.failures[0].next, /enqueue it again, so that the queue builds on `main`/);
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
  // Without a counted line the hidden content is refused as well.
  for (const [additions, refusals] of [[0, ['integrity', 'integrity']], [1, ['integrity']]]) assert.deepEqual(kinds(await judged(added({ additions }, contentOf(SUPPRESSION)))), refusals);
  const unreadable = ok({ encoding: 'none', content: '' });
  for (const changes of [{}, { patch: '' }]) assert.deepEqual(kinds(await judged(added(changes, unreadable))), ['integrity']);
  assert.deepEqual(kinds(await judged(added({}, { status: 403 }))), ['integrity']);
  assert.deepEqual(kinds(await judged(added({}, contentOf('')))), []);
  assert.deepEqual(kinds(await judged(added({}, contentOf('// early \0 byte\n')))), ['integrity']);
});

test('an unread blob ID is a warning, and the file still counts as changed', async () => {
  const pure = { status: 'renamed', filename: 'docs/new.png', previous_filename: 'docs/old.png', additions: 0, patch: undefined };
  const notes = await judged(withFile(file(pure), {}));
  assert.deepEqual([notes.result, notes.failures], ['pass', []]);
  assert.match(notes.warnings.join('\n'), /contentUnchanged could not be read: `.*no fixture/);
  for (const names of [{ previous_filename: 'scripts/old.test.mjs' }, { filename: 'docs/notes.md', previous_filename: 'docs/old.md' }]) {
    const text = await judged(withFile(unshown({ status: 'renamed', ...names }), {}));
    assert.deepEqual([text.result, kinds(text)], ['fail', ['integrity']]);
  }
});

test('waiting project checks give pending only when nothing else is refused', async () => {
  const waiting = { ...mainRoutes(), [JOBS]: jobs('in_progress', null) };
  assert.equal((await judged(waiting)).result, 'pending');
  assert.equal((await judged({ ...waiting, [REVIEWS]: ok([]) })).result, 'fail');
});


test('#588 AC6: unread branch activity refuses only a PR that needs an approval or exception of the owner', async () => {
  const withApproval = (login, change) => judged({ ...mainRoutes(), [REVIEWS]: ok([reviewed, review(login, 'APPROVED', 'size-exception: 500/1')]), [FILES]: ok([file(change)]) });
  for (const login of ['stranger', 'wianvdm']) {
    const plain = await withApproval(login, {});
    assert.deepEqual([plain.result, plain.failures], ['pass', []], login);
    assert.match(plain.warnings.join('\n'), /reviewActivity could not be read/);
  }
  const guarded = await withApproval('wianvdm', { filename: 'AGENTS.md' });
  assert.deepEqual(kinds(guarded), ['approval-protected']);
  assert.match(guarded.failures[0].why, /could not be read from the branch activity/);
  assert.match(guarded.failures[0].next, /^Re-run Gate/);
});

test('#588 AC6: a refusal that rests on an exception nobody could weigh asks for a new run, not for the exception again', async () => {
  const guarded = (login, line, change, extra) => judged({ ...mainRoutes(), [REVIEWS]: ok([reviewed, { ...review(login, 'APPROVED', line), ...extra }]), [FILES]: ok([file(change)]) });
  const large = { additions: 500 };
  const hidden = { status: 'modified', additions: 0, patch: undefined };
  const { filename } = file(hidden);
  for (const [line, change, kind] of [['size-exception: 500/1', large, 'size'], [`integrity-exception: ${filename}`, hidden, 'integrity']]) {
    const { failures: [failure, ...rest] } = await guarded('wianvdm', line, change);
    assert.deepEqual([failure.kind, rest], [kind, []]);
    assert.match(failure.why, /branch activity could not be read/);
    assert.match(failure.next, /^Re-run Gate/);
  }
  // An exception of a stranger, for other numbers or from an approval without a commit is none, so the ordinary step stands.
  for (const [login, line, extra] of [['stranger', 'size-exception: 500/1'], ['wianvdm', 'size-exception: 500/1', { commit_id: null }], ['wianvdm', 'size-exception: 499/1'], ['wianvdm', '']]) {
    const { failures: [failure] } = await guarded(login, line, large, extra);
    assert.match(failure.next, /^Split the PR/, `${login} ${line}`);
  }
});

test('#575 AC1: a landing whose owner exceptions nobody could weigh asks for a new run, not for the exceptions again', async () => {
  const label = { name: 'accepted' };
  const landing = (lines) => ({ ...childRoutes(livePull()), [one('issues/5')]: ok(issue(5, { body: taskBody('E1').replace('## Touches\ntext', '## Touches\n- lands epic/3') })),
    [one('issues/3')]: ok({ ...epic, labels: [label] }), [list('issues/3/timeline')]: ok([{ event: 'labeled', label, actor: { login: 'wianvdm' }, created_at: OPENED }]),
    [list('issues/3/sub_issues')]: ok([issue(5)]), [REVIEWS]: ok([reviewed, review('wianvdm', 'APPROVED', lines)]) });
  for (const [lines, next] of [['size-exception: 1/1\nintegrity-exception: none', /^Re-run Gate/], ['', /^Ask the owner to approve/]]) {
    const { failures } = await judged(landing(lines), { legacyEpics: [3] });
    assert.match(failures.find((failure) => failure.kind === 'owner-exceptions').next, next, lines);
  }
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

test('#572 AC5: an edited or unread review keeps its approval, and its exception line does not count', async () => {
  const routes = movedApproval(mainRoutes());
  const evaluators = { findCleanUpdates: async () => ({ from: [OTHER], stop: { commit: HEAD, reason: 'an ordinary commit' } }) };
  assert.deepEqual(kinds(await judged(routes, { evaluators })), []);
  for (const [lastEditedAt, warning] of [[LATER, /^$/], [undefined, /reviewEdits could not be read/]]) {
    const { failures, warnings } = await judged({ ...routes, 'POST /graphql': graphqlAnswer(lastEditedAt) }, { evaluators });
    assert.deepEqual(failures.map(({ kind }) => kind), ['size']);
    assert.match(failures[0].next, /in a new review with the line `size-exception: 500\/1`\. An edited review does not count\.$/);
    assert.match(warnings.join('\n'), warning);
  }
});

test('a child without an approval is judged without a search for clean updates', async () => {
  const evaluators = { findCleanUpdates: async () => { throw new Error('searched'); } };
  assert.deepEqual(kinds(await judged(childRoutes(), { evaluators })), []);
});

const [BOT, RELEASER] = ['dependabot[bot]', 'wimdotgg-release[bot]'];
const labeledBy = (login, name, pull) => ({ [one('issues/7')]: ok({ labels: [{ name }], title: pull.title, body: pull.body }),
  [list('issues/7/timeline')]: ok([{ event: 'labeled', label: { name }, actor: { login }, created_at: OPENED }]) });
const TRAILER = '---\nupdated-dependencies:\n- dependency-name: foo\n  update-type: version-update:semver-minor\n...';
const commitBy = (login, sha = HEAD, verified = true) => ({ sha, author: { login }, commit: { message: TRAILER, verification: { verified } } });

// Shaped like PR #333, with more changed lines than the size limit allows.
function botRoutes(commits, pushers, changes) {
  const pull = livePull({ title: 'chore(deps): bump foo from 1.0.0 to 1.1.0', body: 'Bumps foo.', user: { login: BOT }, head: headOf('dependabot/npm/foo'), ...changes });
  return { ...mainRoutes(pull), ...labeledBy(BOT, 'dependencies', pull), [FILES]: ok([file({ additions: 900 })]), [list('pulls/7/commits')]: ok(commits),
    [list('activity', 'ref=refs/heads/dependabot/npm/foo&')]: ok(commits.map(({ sha }, index) => ({ after: sha, actor: { login: pushers[index] }, timestamp: OPENED }))) };
}
// The merge of the base is HEAD, on top of the commit OTHER.
const updated = (stop) => ({ findCleanUpdates: async () => ({ from: [OTHER], stop: { commit: stop, reason: 'an ordinary commit' } }) });

test('#570 AC2, AC5: a minor Dependabot PR passes with a review and no footer, also under a clean base update', async () => {
  assert.deepEqual(kinds(await judged(botRoutes([commitBy(BOT)], [BOT]))), []);
  const merged = botRoutes([commitBy(BOT, OTHER), { ...commitBy(AGENT), commit: { message: 'Merge main' } }], [BOT, AGENT]);
  assert.deepEqual(kinds(await judged(merged, { evaluators: updated(OTHER) })), []);
  // Only a merge that Gate recomputed is left out.
  assert.ok(kinds(await judged(merged)).includes('dependabot-commit'));
});

test('#570 AC1 to AC3: a commit not proven to be Dependabot\'s makes its PR an ordinary one', async () => {
  const lost = ['approval-major-update', 'closing-ref', 'dependabot-commit', 'review-footer', 'size', 'state-section'];
  // Unsigned, pushed by the agent (a squash that GitHub signed included), without an account, and honest.
  for (const [commit, pusher] of [[commitBy(BOT, HEAD, false), BOT], [commitBy(BOT), AGENT], [{ ...commitBy(BOT), author: null }, BOT], [commitBy(AGENT), AGENT]]) {
    const { failures } = await judged(botRoutes([commit], [pusher]));
    const found = failures.map((failure) => failure.kind).filter((kind) => kind !== 'approval-adoption');
    assert.deepEqual([...new Set(found)].sort(), lost);
    const refusal = failures.find((failure) => failure.kind === 'dependabot-commit');
    assert.match(refusal.what, new RegExp(HEAD));
    assert.match(refusal.next, /^Move that change to its own PR/);
  }
  const ordinary = async (body) => kinds(await judged({ ...botRoutes([commitBy(AGENT)], [AGENT], { body }), [FILES]: ok([file()]) }));
  assert.deepEqual(await ordinary(BODY), ['approval-major-update']);
  assert.deepEqual(await ordinary(BODY.replace('session s-1', 'session s-2')), ['approval-major-update', 'review-wrong-session']);
});

test('#405 AC2, AC3: every class needs a review of this head and green checks, and a major one the owner too while the setting is on', async () => {
  const typed = (...types) => ({ ...commitBy(BOT), commit: { message: `---\nupdated-dependencies:\n${types.map((type) => `- dependency-name: foo\n  update-type: version-update:semver-${type}`).join('\n')}\n...`, verification: { verified: true } } });
  const world = (commit, issueAuthor = RELEASER, pusher = BOT) => ({ ...botRoutes([commit], [pusher], { title: 'build: bump the group', body: 'Closes #5' }),
    [one('issues/5')]: ok(issue(5, { ...issueFor(7, 'major', config), type: { name: 'Chore' }, labels: [{ name: 'size:S' }], user: { login: issueAuthor } })) });
  const [approved, old] = [review('wianvdm', 'APPROVED', ''), { ...reviewed, commit_id: OTHER }];
  const unreadable = { ...typed('minor'), commit: { ...typed('minor').commit, message: 'x' } };
  for (const [commit, isMajor] of [[typed('minor'), false], [typed('patch'), false], [typed('patch', 'minor'), false], [typed('minor', 'major'), true], [unreadable, true]]) {
    for (const majorApproval of ['on', 'off']) {
      const found = async (routes) => kinds(await judged({ ...world(commit), ...routes }, { rules: { dependency: { majorApproval } } }));
      const major = isMajor && majorApproval === 'on' ? ['approval-major-update'] : [];
      assert.deepEqual([await found({}), await found({ [REVIEWS]: ok([reviewed, approved]) })], [major, []]);
      assert.deepEqual([await found({ [REVIEWS]: ok([approved]) }), await found({ [REVIEWS]: ok([old, approved]) })], [['review-missing'], ['review-stale']]);
      assert.deepEqual(await found({ [REVIEWS]: ok([reviewed, approved]), [JOBS]: jobs('completed', 'failure') }), ['check-failed']);
    }
  }
  const workflow = (reviews) => judged({ ...world(typed('minor')), [FILES]: ok([file({ filename: '.github/workflows/ci.yml' })]), [REVIEWS]: ok(reviews) }, { rules: { dependency: { majorApproval: 'off' } } });
  assert.deepEqual([kinds(await workflow([reviewed])), kinds(await workflow([reviewed, approved]))], [['approval-protected'], []]);
  // The issue of the keeper counts for Dependabot's own work only.
  const author = async (...input) => kinds(await judged(world(...input))).includes('issue-author');
  assert.deepEqual([await author(typed('major')), await author(typed('major'), 'stranger'), await author(typed('major'), RELEASER, AGENT), await author(commitBy(AGENT), RELEASER, AGENT)], [false, true, true, true]);
});

test('#570 AC4: a PR of the release App counts only as a release PR into main', async () => {
  const release = (changes, world = childRoutes) => {
    const pull = livePull({ title: 'chore(main): release 1.2.3', body: 'x', user: { login: RELEASER }, head: headOf('release-please--branches--main'), ...changes });
    return judged({ ...world(pull), ...labeledBy(RELEASER, 'automated', pull), [REVIEWS]: ok([]), [list('pulls/7/commits')]: ok([commitBy(RELEASER)]) });
  };
  assert.deepEqual(kinds(await release({}, mainRoutes)), ['approval-protected']);
  for (const changes of [{ base: { ref: 'epic/3', sha: BASE } }, { head: headOf('issue/5') }]) {
    const { result, failures } = await release(changes);
    assert.equal(result, 'fail');
    assert.match(failures.find((failure) => failure.kind === 'base-release').next, /token\.mjs exec -- gh pr close https:/);
    assert.ok(failures.some((failure) => failure.kind === 'closing-ref'));
  }
});


const planText = (text) => ok({ type: 'file', sha: BASE, encoding: 'base64', content: Buffer.from(text).toString('base64') });
const planned = (text) => ({ [one(`contents/docs%2Fplans%2F3.md?ref=${HEAD}`)]: planText(text), [one('contents/docs%2Fplans%2F3.md?ref=epic%2F3')]: planText(text) });
const approval = { [REVIEWS]: ok([reviewed, review('wianvdm', 'APPROVED', '')]) };
const pairPull = (ref, base) => livePull({ title: 'chore: Epic 3', body: 'Epic: #3\n\n---\nAgent: model/harness · session s-1', head: headOf(ref), base: { ref: base, sha: BASE } });
const pairRoutes = (pull) => ({ ...landingRoutes(), ...childRoutes(pull), ...approval,
  [list('activity', `ref=refs/heads/${pull.head.ref}&`)]: ok([{ activity_type: 'push', after: HEAD, timestamp: OPENED }]) });
// A whole landing of Epic #3, whose approved plan names #5.
const wholeLanding = (changes) => ({ ...pairRoutes(pairPull('epic/3', 'main')), ...planned('- #5 task\n'), ...changes });
const below = (...issues) => ({ [list('issues/3/sub_issues')]: ok(issues), [one('issues/3')]: ok({ ...epic, sub_issues_summary: { total: issues.length } }) });
const done = (number) => issue(number, { state: 'closed', state_reason: 'completed' });
const unapproved = { [list('pulls/8/reviews')]: ok([]) };

test('#571 AC1: a child is refused when the only open PR of its Epic has another base', async () => {
  for (const [ref, base, expected] of [['epic/3', 'main', []], ['epic/3', 'unrelated', ['open-epic-prs']], ['plan/3', 'main', ['open-epic-prs']]]) {
    const routes = childRoutes();
    routes[OPEN] = ok([routes[PULL].data, { number: 9, head: headOf(ref, OTHER), base: { ref: base } }]);
    assert.deepEqual(kinds(await judged(routes)), expected, `${ref} into ${base}`);
  }
});

test('#571 AC2 to AC4: a landing holds exactly the tasks of the approved plan', async () => {
  assert.deepEqual(kinds(await judged(wholeLanding())), []);
  // #5 is merged and still open, and was moved out of the Epic.
  const moved = await judged(wholeLanding({ ...planned('- #5 task\n- #6 task\n'), ...below(done(6)) }));
  assert.deepEqual(kinds(moved), ['landing-plan-tasks']);
  assert.match(moved.failures[0].what, /#5/);
  assert.deepEqual(kinds(await judged(wholeLanding(below(done(5), done(6))))), ['landing-plan-tasks']);
  assert.deepEqual(kinds(await judged(wholeLanding(planned('No list.\n')))), ['landing-plan-tasks']);
  const label = { name: 'accepted' };
  const listed = wholeLanding({ ...planned('No list.\n'), [one('issues/3')]: ok({ ...epic, labels: [label] }),
    [list('issues/3/timeline')]: ok([{ event: 'labeled', label, actor: { login: 'wianvdm' }, created_at: OPENED }]) });
  assert.deepEqual(kinds(await judged(listed, { legacyEpics: [3] })), []);
});

const closedEpic = { [one('issues/3')]: ok({ ...epic, state: 'closed' }), [one('issues/5/parent')]: ok({ ...epic, state: 'closed' }) };

/** sync/3 holds a clean merge of 450 new lines from main. The routes name its real head, which Gate measures with Git. */
async function syncWorld(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gate-sync-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, `${REPO}.git`);
  await mkdir(dir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  const commit = async (name, text) => {
    await writeFile(path.join(dir, name), text);
    git('add', '-A');
    git('commit', '-qm', name);
  };
  git('init', '-qb', 'main');
  await commit('a.txt', 'a\n');
  git('switch', '-qc', 'epic/3');
  await commit('b.txt', 'b\n');
  git('switch', '-q', 'main');
  await commit('c.txt', 'c\n'.repeat(450));
  git('switch', '-qc', 'sync/3', 'epic/3');
  git('merge', '-q', '--no-edit', 'main');
  const headSha = git('rev-parse', 'HEAD');
  return (changes) => {
    const routes = { ...pairRoutes(pairPull('sync/3', 'epic/3')), [FILES]: ok([file({ additions: 450 })]), ...changes };
    const evaluators = { findCleanUpdates: async () => ({ from: [], stop: { commit: headSha, reason: 'an ordinary commit' } }) };
    return judged(JSON.parse(JSON.stringify(routes).replaceAll(HEAD, headSha)), { env: { GITHUB_SERVER_URL: root }, evaluators });
  };
}

test('#571 AC5: every PR of a closed Epic is refused, with the owner step that reopens it', async (t) => {
  const judgeSync = await syncWorld(t);
  const judgements = [['child', (changes) => judged({ ...childRoutes(), ...changes })], ['sync', judgeSync],
    ['plan', (changes) => judged({ ...pairRoutes(pairPull('plan/3', 'epic/3')), ...changes })], ['landing', (changes) => judged(wholeLanding(changes))]];
  for (const [name, judgeWith] of judgements) {
    assert.ok(!kinds(await judgeWith({})).includes('epic-closed'), name);
    const { result, failures } = await judgeWith(closedEpic);
    assert.equal(result, 'fail', name);
    assert.match(failures.find((failure) => failure.kind === 'epic-closed').next, /^Ask the owner to reopen Epic #3\./, name);
  }
});

test('#571 AC6: the approved plan, not the accepted label, lifts the size limit of a landing and a sync', async (t) => {
  const judgeSync = await syncWorld(t);
  const judgeLanding = (changes) => judged(wholeLanding({ [FILES]: ok([file({ additions: 450 })]), ...changes }));
  for (const judgeWith of [judgeSync, judgeLanding]) {
    assert.deepEqual(kinds(await judgeWith({})), []);
    const refused = kinds(await judgeWith(unapproved));
    assert.ok(refused.includes('size') && refused.includes('epic-plan'), String(refused));
  }
  // Any other error of the pair still takes the exemption away.
  const pull = { ...pairPull('epic/3', 'main'), body: 'No Epic line.' };
  assert.ok(kinds(await judged({ ...wholeLanding(), ...pairRoutes(pull), ...planned('- #5 task\n'), [FILES]: ok([file({ additions: 450 })]) })).includes('size'));
});

test('#571 AC7: the approval of the owner does not let a task PR change a plan file on main', async () => {
  const activity = { [list('activity', 'ref=refs/heads/issue/5&')]: ok([{ activity_type: 'push', after: HEAD, timestamp: OPENED }]) };
  const withPlan = (filename, change) => judged({ ...mainRoutes(), ...approval, ...activity, [FILES]: ok([file({ filename, ...change })]) });
  assert.deepEqual(kinds(await withPlan('docs/plans/3.md')), ['base-plan']);
  assert.deepEqual(kinds(await withPlan('docs/plans/README.md')), []);
  const removed = { status: 'removed', additions: 0, deletions: 1, patch: '@@ -1 +0,0 @@\n-a' };
  assert.deepEqual(kinds(await withPlan('docs/plans/3.md', removed)), []);
  // The path stays protected: without the approval the removal is refused.
  const unapprovedRemoval = { ...mainRoutes(), [FILES]: ok([file({ filename: 'docs/plans/3.md', ...removed })]) };
  assert.deepEqual(kinds(await judged(unapprovedRemoval)), ['approval-protected']);
});

const OUR_TEMPLATE = ['.github', 'groundwork', 'templates', 'pull-request.md'];
const landingWith = (notes) => ({ ...pairRoutes({ ...pairPull('epic/3', 'main'), body: `Epic: #3\n\n${notes}\n\n---\nAgent: model/harness · session s-1` }),
  ...planned('- #5 task\n') });

/** A project that keeps its own PR template at GitHub's path. */
async function ownTemplateRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gate-project-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const kept of ['.github/CODEOWNERS', '.github/groundwork/templates']) await cp(path.join(ROOT, kept), path.join(root, kept), { recursive: true });
  await writeFile(path.join(root, '.github', 'pull_request_template.md'), '## What changed\n\n## Our checklist\n');
  return root;
}

test('in a project with its own PR template the body that claim writes passes, as a draft and filled in', async (t) => {
  const root = await ownTemplateRoot(t);
  const { pullRequest } = await claim.loadTemplates(root);
  const values = { issue: 5, checkpoint: 0, time: '2026-01-02 00:00', agent: 'model/harness', session: 's-1', done: 'none', 'in progress': 'claimed, nothing built yet',
    next: 'start the first acceptance criterion', proven: 'none', unproven: 'all', rejected: 'none', gotchas: 'none', open: 'none' };
  // judgePull runs collect and the evaluation of scripts/ci/pr-metadata.mjs under the Gate policy.
  const judgeBody = async (body, draft) => kinds(await judged(mainRoutes(livePull({ body, draft })), { root }));
  // The empty AC1 row is the worker's to fill, and PR metadata asks for it on a draft as well.
  assert.deepEqual(await judgeBody(fillTemplate(pullRequest, values).text, true), ['evidence']);
  const filled = fillTemplate(pullRequest, { ...values, checkpoint: 1, done: 'notes', 'in progress': 'none', next: 'merge', proven: 'AC1', unproven: 'none' }).text
    .replace('| AC1 | |', '| AC1 | test run |').replace('- Risk: low | medium | high', '- Risk: low');
  assert.deepEqual(await judgeBody(filled, false), []);
});

test('a landing that keeps our comment above Release notes passes in a project with its own PR template', async (t) => {
  const root = await ownTemplateRoot(t);
  const [comment] = (await readFile(path.join(root, ...OUR_TEMPLATE), 'utf8')).match(/<!--[^\n]*-->(?=\n## Release notes)/);
  assert.deepEqual(kinds(await judged(landingWith(`${comment}\n## Release notes\n- Added notes.`), { root })), []);
});

test('without our PR template an ordinary PR passes, and a landing with Release notes is refused with the step', async (t) => {
  const root = await ownTemplateRoot(t);
  await rm(path.join(root, ...OUR_TEMPLATE), { force: true });
  assert.deepEqual(kinds(await judged(mainRoutes(), { root })), []);
  const judgement = await judged(landingWith('## Release notes\n- Added notes.'), { root });
  assert.deepEqual(kinds(judgement), ['landing-unreadable']);
  const [{ what, next }] = judgement.failures;
  assert.match(what, /\.github\/groundwork\/templates\/pull-request\.md/);
  assert.match(next, /^Restore `\.github\/groundwork\/templates\/pull-request\.md` on the default branch through a PR of its own.*kit update.*Re-run Gate/);
});

const commitAt = (sha, tree = BASE) => ok({ message: 'x', sha, tree: { sha: tree } });
const emptied = (changes, world = mainRoutes) => ({ ...world(livePull({ changed_files: 0, ...changes })), ...mergeBase, [FILES]: ok([]),
  [one(`git/commits/${HEAD}`)]: commitAt(HEAD), [one(`git/commits/${OTHER}`)]: commitAt(OTHER) });
const DIFFERS = 'GitHub lists no changed file, although the tree of the head differs from the tree of its merge base: the changed files could not be read.';
const UNPROVEN = 'GitHub lists no changed file, and whether the head has the same tree as its merge base could not be read.';

test('#419 a PR that changes no file passes only when its tree is that of its merge base, and every other rule stands', async () => {
  for (const routes of [emptied(), emptied({ base: { ref: 'epic/3', sha: BASE } }, childRoutes)]) assert.deepEqual(kinds(await judged(routes)), []);
  const { failures } = await judged({ ...emptied(), [one(`git/commits/${OTHER}`)]: commitAt(OTHER, HEAD) });
  assert.deepEqual(failures.map(({ kind, what }) => [kind, what]), [['size-unread', DIFFERS], ['integrity-unread', DIFFERS]]);
  const broken = [HEAD, OTHER].flatMap((sha) => [undefined, ok({ message: 'x', sha }), commitAt(BASE)].map((answer) => ({ [one(`git/commits/${sha}`)]: answer })));
  for (const change of [without(one(`compare/${BASE}...${HEAD}`)), ...broken]) {
    const refused = await judged({ ...emptied(), ...change });
    assert.ok(kinds(refused).includes('sameTree-unread'), String(kinds(refused)));
    assert.equal(refused.failures.find(({ kind }) => kind === 'integrity-unread')?.what, UNPROVEN);
  }
  for (const [routes, kind] of [[{ ...emptied(), ...stale }, 'review-stale'], [{ ...emptied(), [JOBS]: jobs('completed', 'failure') }, 'check-failed'], [emptied({ title: 'feat: tidy notes' }), 'pr-title']]) assert.deepEqual(kinds(await judged(routes)), [kind]);
  assert.match((await judged(emptied({ changed_files: 1 }))).failures.find(({ kind }) => kind === 'integrity-unread').what, /^The list of changed files is incomplete/);
});
