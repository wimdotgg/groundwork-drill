import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFixtureClient } from '../lib/github.mjs';
import { readDescendants, readEpicFacts } from './read-epic.mjs';

const repo = { owner: 'o', repo: 'r' };
const config = { accounts: { owner: 'boss', agent: 'bot' }, legacyEpics: [334] };
const HEAD = 'a'.repeat(40);
const ok = (data) => ({ status: 200, data });
const issue = (number, extra = {}) => ({ number, title: `Issue ${number}`, html_url: `https://github.com/o/r/issues/${number}`,
  state: 'open', state_reason: null, body: 'Body', sub_issues_summary: { total: 0 }, ...extra });
const parent = (number) => issue(number, { sub_issues_summary: { total: 1 } });
const head = (ref, fullName = 'o/r') => ({ ref, sha: HEAD, repo: fullName && { full_name: fullName } });
const pull = (number, extra = {}) => ({ number, state: 'open', merged_at: null, head: head('plan/3'), base: { ref: 'epic/3' }, ...extra });
const merged = pull(7, { state: 'closed', merged_at: '2026-12-01T10:00:00Z' });
const approval = { user: { login: 'boss' }, state: 'APPROVED', commit_id: HEAD, submitted_at: '2026-12-01T09:00:00Z' };
const planFile = ok({ sha: 'blob', encoding: 'base64', content: '' });

const ISSUE = 'GET /repos/o/r/issues/3';
const PLANS = 'GET /repos/o/r/pulls?head=o:plan/3&per_page=100&state=all';
const ACTIVITY = 'GET /repos/o/r/activity?per_page=100&ref=refs/heads/plan/3';
const reviewsOf = (number) => `GET /repos/o/r/pulls/${number}/reviews?per_page=100`;
const fileAt = (ref) => `GET /repos/o/r/contents/docs%2Fplans%2F3.md?ref=${ref}`;
const listOf = (number) => `GET /repos/o/r/issues/${number}/sub_issues?per_page=100`;
const read = (routes = {}, options = {}) => readEpicFacts(createFixtureClient({
  // Pushed over a minute before the approval: any closer counts as arriving after it (approval-view).
  [ISSUE]: ok(issue(3)), [PLANS]: ok([merged]), [ACTIVITY]: ok([{ activity_type: 'push', after: HEAD, timestamp: '2026-12-01T08:00:00Z' }]), [reviewsOf(7)]: ok([approval]), [fileAt(HEAD)]: planFile, [fileAt('epic/3')]: planFile, ...routes,
}), repo, { epic: 3, config, openPulls: [], ...options });
const unreadFacts = ({ unread }) => unread.map(({ fact }) => fact);

test('an Epic is read in full, a fork head never counts, and a listed Epic needs no plan', async () => {
  const openPulls = [pull(8), pull(9, { head: head('epic/3'), base: { ref: 'main' } }), pull(10, { head: head('plan/3', 'x/r') }),
    pull(11, { head: head('epic/3', null) }), pull(12, { head: head('\u2800', 'x/r') })];
  assert.deepEqual(await read({}, { openPulls }), { epicState: 'open', epicBody: 'Body',
    epicPlan: { epic: 3, approved: true, openPlanPr: null, sequence: [] }, openEpicPrs: [8, 9], unread: [] });
  assert.equal((await read({ [ISSUE]: ok(issue(3, { state: 'closed', body: null })) })).epicBody, '');
  const listed = await read({ [PLANS]: undefined }, { config: { ...config, legacyEpics: [3] } });
  assert.deepEqual([listed.epicPlan, listed.unread], [null, []]);
});

test('the plan facts come from the shared plan reader, also when the list of open PRs is unread', async () => {
  const unapproved = await read({ [reviewsOf(7)]: ok([]) });
  assert.deepEqual([unapproved.epicPlan, unapproved.unread], [{ epic: 3, approved: false, openPlanPr: null, sequence: [] }, []]);
  const open = await read({ [PLANS]: ok([pull(9)]), [reviewsOf(9)]: ok([]) }, { openPulls: undefined });
  assert.deepEqual([open.epicPlan, unreadFacts(open)], [{ epic: 3, approved: false, openPlanPr: 9, sequence: [] }, ['openEpicPrs']]);
});

test('#571 AC1: only epic/3 into main and plan/3 into epic/3 count as the open PR of the Epic', async () => {
  const [landing, plan] = [pull(8, { head: head('epic/3'), base: { ref: 'main' } }), pull(9)];
  const openOf = async (...openPulls) => (await read({}, { openPulls })).openEpicPrs;
  assert.deepEqual(await openOf(landing, plan), [8, 9]);
  for (const base of ['unrelated', 'epic/3', 'epic/4']) assert.deepEqual(await openOf({ ...landing, base: { ref: base } }), [], base);
  for (const base of ['main', 'epic/4']) assert.deepEqual(await openOf({ ...plan, base: { ref: base } }), [], base);
  for (const base of [undefined, null, {}, { ref: '' }]) {
    assert.deepEqual(unreadFacts(await read({}, { openPulls: [landing, { ...plan, base }] })), ['openEpicPrs']);
  }
});

test('#571 AC2: the task numbers of the approved plan are read', async () => {
  const file = ok({ sha: 'blob', encoding: 'base64', content: Buffer.from('- #5 a\n- #6 b\n').toString('base64') });
  assert.deepEqual((await read({ [fileAt(HEAD)]: file, [fileAt('epic/3')]: file })).epicPlan.sequence, [5, 6]);
});

test('one failed read leaves its own facts null and names them, and the rest is still read', async () => {
  const cases = [[{ [ISSUE]: undefined }, {}, ['epicState', 'epicBody']], [{ [fileAt('epic/3')]: undefined }, {}, ['epicPlan']],
    [{}, { openPulls: undefined }, ['openEpicPrs']]];
  for (const [routes, options, expected] of cases) {
    const facts = await read(routes, options);
    assert.deepEqual(unreadFacts(facts), expected);
    for (const fact of ['epicState', 'epicBody', 'openEpicPrs', 'epicPlan']) assert.equal(facts[fact] === null, expected.includes(fact), fact);
  }
});

test('a malformed answer leaves its fact unread', async () => {
  const cases = [['epicState', { [ISSUE]: ok(issue(3, { state: 'merged' })) }], ['epicState', { [ISSUE]: ok(issue(4)) }],
    ['epicBody', { [ISSUE]: ok(issue(3, { body: 5 })) }], ['epicPlan', { [PLANS]: ok([pull('9')]), [reviewsOf('9')]: ok([]) }]];
  for (const [fact, routes] of cases) assert.ok(unreadFacts(await read(routes)).includes(fact), JSON.stringify(routes));
  assert.deepEqual(unreadFacts(await read({}, { openPulls: [{ number: 8 }] })), ['openEpicPrs']);
});

const tree = { [ISSUE]: ok(parent(3)), [listOf(3)]: ok([parent(4)]), [listOf(4)]: ok([parent(5)]), [listOf(5)]: ok([issue(6)]) };
const descend = (routes = {}) => readDescendants(createFixtureClient({ ...tree, ...routes }), repo, 3);

test('every issue below the Epic is returned at any depth', async () => {
  const { descendants, readError } = await descend();
  assert.equal(readError, null);
  assert.deepEqual(descendants.map(({ number, subIssueCount }) => [number, subIssueCount]), [[4, 1], [5, 1], [6, 0]]);
  const leaf = { number: 6, title: 'Issue 6', url: 'https://github.com/o/r/issues/6', state: 'open', stateReason: null, subIssueCount: 0 };
  assert.deepEqual(descendants[2], leaf);
});

test('every issue below the Epic has to be on the server of the Epic', async () => {
  const at = (origin, number, total) => issue(number, { html_url: `${origin}/o/r/issues/${number}`, sub_issues_summary: { total } });
  const below = (epicOrigin, origin) => descend({ [ISSUE]: ok(at(epicOrigin, 3, 1)), [listOf(3)]: ok([at(origin, 4, 0)]) });
  assert.equal((await below('https://git.test', 'https://git.test')).readError, null);
  for (const foreign of ['https://evil.example', 'https://github.com.evil.example', 'https://github.com@evil.example']) {
    assert.match((await below('https://github.com', foreign)).readError, /sub-issue of #3/);
  }
});

test('a tree that cannot be read completely is a read error', async () => {
  const foreign = issue(6, { html_url: 'https://github.com/o/other/issues/6' });
  const cases = [{ [ISSUE]: undefined }, { [ISSUE]: ok(issue(3, { sub_issues_summary: undefined })) }, { [listOf(5)]: undefined },
    { [listOf(5)]: ok([]) }, { [listOf(5)]: ok([issue(6), issue(7)]) }, { [listOf(5)]: ok([foreign]) },
    { [listOf(5)]: ok([parent(4)]) }, { [listOf(5)]: ok([issue(3)]) }, { [listOf(5)]: ok([issue(6, { title: 7 })]) },
    { [listOf(5)]: ok([issue(6, { sub_issues_summary: {} })]) }];
  for (const routes of cases) assert.equal(typeof (await descend(routes)).readError, 'string', JSON.stringify(routes));
});
