import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFixtureClient } from '../lib/github.mjs';
import { formatOutput, isMinorOrPatchBump, parseCliArguments, reviewQueue } from './review-queue.mjs';

const REPO = '/repos/acme/app';
const REPO_REF = { owner: 'acme', repo: 'app' };
const config = { accounts: { owner: 'owner1', agent: 'agent-bot[bot]' } };
const found = (data) => ({ status: 200, data, headers: {} });
const footer = (session) => `Closes #1\n\n---\nAgent: a/b · session ${session}`;
const agentPull = (number, session, overrides = {}) => ({
  number, title: `feat: change ${number}`, draft: false, user: { login: 'agent-bot[bot]' }, body: footer(session), head: { sha: `sha${number}` },
  base: { ref: 'main', repo: { default_branch: 'main' } }, ...overrides,
});
const dependabotPull = (number, title, overrides = {}) => ({
  number, title, draft: false, user: { login: 'dependabot[bot]' }, body: '', head: { sha: `sha${number}` }, auto_merge: null,
  base: { ref: 'main', repo: { default_branch: 'main' } }, ...overrides,
});
const review = (body, overrides = {}) => ({ state: 'COMMENTED', user: { login: 'agent-bot[bot]' }, commit_id: 'sha7', body, ...overrides });
const reviewsRoute = (number, reviews) => ({ [`GET ${REPO}/pulls/${number}/reviews?per_page=100`]: found(reviews) });
const checksRoute = (number, runs) => ({ [`GET ${REPO}/commits/sha${number}/check-runs?per_page=100`]: found({ check_runs: runs }) });
const passing = { id: 1, name: 'Check', status: 'completed', conclusion: 'success' };
const commitMessage = (type = 'patch') => ['---', 'updated-dependencies:', '- dependency-name: x', `  update-type: version-update:semver-${type}`, '...'].join('\n');
const commitsRoute = (number, messages = [commitMessage()], login = 'dependabot[bot]') => ({
  [`GET ${REPO}/pulls/${number}/commits?per_page=100`]: found(messages.map((message) => ({ author: { login }, commit: { message } }))),
});

const run = (pulls, routes = {}, calls = []) => reviewQueue(
  createFixtureClient({ [`GET ${REPO}/pulls?per_page=100&state=open`]: found(pulls), ...routes },
    { onCall: (call) => calls.push(call.path) }), REPO_REF, { config },
);

test('AC1: a ready PR reviewed only by its own session is listed', async () => {
  const { review: listed } = await run([agentPull(7, 's1')], reviewsRoute(7, [review('looks fine\n\nReviewer: a/b · session s1')]));
  assert.deepEqual(listed, [{ number: 7, title: 'feat: change 7', session: 's1' }]);
});

test('AC1: a ready PR with no review is listed', async () => {
  const { review: listed } = await run([agentPull(7, 's1')], reviewsRoute(7, []));
  assert.deepEqual(listed.map((entry) => entry.number), [7]);
});

test('AC1: a ready PR reviewed by another session is not listed', async () => {
  const { review: listed } = await run([agentPull(7, 's1')], reviewsRoute(7, [review('ok\n\nReviewer: c/d · session s2\n')]));
  assert.deepEqual(listed, []);
});

test('AC1: a review without the closing Reviewer line, from another login, pending or dismissed does not count', async () => {
  const reviews = [
    review('Reviewer: c/d · session s2 and more words'),
    review('intro\nReviewer: c/d · session s2\ntrailing prose'),
    review('Reviewer: c/d · session s2', { user: { login: 'intruder' } }),
    review('Reviewer: c/d · session s2', { state: 'PENDING' }),
    review('Reviewer: c/d · session s2', { state: 'DISMISSED' }),
  ];
  const { review: listed } = await run([agentPull(7, 's1')], reviewsRoute(7, reviews));
  assert.deepEqual(listed.map((entry) => entry.number), [7]);
});

test('AC1: the Reviewer line on the first line counts, as in the live reviews on PRs #124 and #129', async () => {
  const live = review('Reviewer: fable/claude-code · session r124-20261121\n\nReviewed df0f080. Suite 1021 pass.');
  const { review: listed } = await run([agentPull(7, 's1')], reviewsRoute(7, [live]));
  assert.deepEqual(listed, []);
});

test('AC1: a push after the review puts the PR back in the queue', async () => {
  const stale = review('Reviewer: c/d · session s2', { commit_id: 'sha-before-push' });
  const { review: listed } = await run([agentPull(7, 's1')], reviewsRoute(7, [stale]));
  assert.deepEqual(listed.map((entry) => entry.number), [7]);
});

test('AC1: a PR without a footer counts any Reviewer session as another session', async () => {
  const pulls = [agentPull(7, 's1', { body: 'no footer' }), agentPull(8, 's1', { body: 'no footer' })];
  const routes = { ...reviewsRoute(7, [review('Reviewer: c/d · session s2')]), ...reviewsRoute(8, []) };
  const { review: listed } = await run(pulls, routes);
  assert.deepEqual(listed.map((entry) => entry.number), [8]);
});

test('AC2: only PRs targeting the repository default branch are listed', async () => {
  const child = agentPull(7, 's1', { base: { ref: 'epic/334', repo: { default_branch: 'main' } } });
  const trunk = agentPull(8, 's2', { base: { ref: 'trunk', repo: { default_branch: 'trunk' } } });
  const routes = reviewsRoute(8, []);
  const { review: listed } = await run([child, trunk], routes);
  assert.deepEqual(listed.map((entry) => entry.number), [8]);
});

test('AC2: a Dependabot PR targeting a non-default branch is absent', async () => {
  const pull = dependabotPull(9, 'build(deps): bump x from 1.0.0 to 1.0.1', {
    base: { ref: 'epic/334', repo: { default_branch: 'main' } },
  });
  assert.deepEqual((await run([pull])).dependabot, []);
});

test('AC2: missing base metadata fails with the field and next step', async () => {
  const cases = [
    [{ ref: '', repo: { default_branch: 'main' } }, /PR #7 base\.ref is missing; refresh the PR data and rerun review-queue/],
    [{ ref: 'main', repo: {} }, /PR #7 base\.repo\.default_branch is missing; refresh the PR data and rerun review-queue/],
  ];
  for (const [base, reason] of cases) {
    await assert.rejects(run([agentPull(7, 's1', { base })]), reason);
  }
});

test('AC2: draft PRs are in neither list', async () => {
  const pulls = [agentPull(7, 's1', { draft: true }), dependabotPull(8, 'build(deps): bump x from 1.0.0 to 1.0.1', { draft: true })];
  assert.deepEqual(await run(pulls), { review: [], dependabot: [] });
});

test('AC3: Dependabot minor and patch PRs with green checks are listed apart from the review list', async () => {
  const pulls = [dependabotPull(9, 'build(deps): bump x from 1.2.3 to 1.3.0'), dependabotPull(10, 'build(deps): bump the minor-and-patch group with 3 updates')];
  const routes = { ...commitsRoute(9, [commitMessage('minor')]), ...commitsRoute(10, [commitMessage('minor')]), ...checksRoute(9, [passing]), ...checksRoute(10, [passing]) };
  const result = await run(pulls, routes);
  assert.deepEqual(result.review, []);
  assert.deepEqual(result.dependabot.map((entry) => entry.number), [9, 10]);
});

test('AC3: a major bump is not listed', async () => {
  const { dependabot } = await run([dependabotPull(9, 'build(deps): bump x from 1.9.0 to 2.0.0')],
    { ...commitsRoute(9, [commitMessage('major')]), ...checksRoute(9, [passing]) });
  assert.deepEqual(dependabot, []);
});

test('AC3: failing, pending, missing or superseded check runs keep a Dependabot PR out', async () => {
  const pulls = [1, 2, 3, 4].map((number) => dependabotPull(number, 'build(deps): bump x from 1.0.0 to 1.0.1'));
  const routes = {
    ...Object.assign(...[1, 2, 3, 4].map((number) => commitsRoute(number))),
    ...checksRoute(1, [{ ...passing, conclusion: 'failure' }]),
    ...checksRoute(2, [{ ...passing, status: 'in_progress', conclusion: null }]),
    ...checksRoute(3, []),
    ...checksRoute(4, [{ ...passing, id: 1, conclusion: 'success' }, { ...passing, id: 2, conclusion: 'failure' }]),
  };
  assert.deepEqual((await run(pulls, routes)).dependabot, []);
});

test('AC3: a rerun that passes replaces an older failure', async () => {
  const runs = [{ ...passing, id: 1, conclusion: 'failure' }, { ...passing, id: 2 }];
  const { dependabot } = await run([dependabotPull(9, 'build(deps): bump x from 1.0.0 to 1.0.1')],
    { ...commitsRoute(9), ...checksRoute(9, runs) });
  assert.deepEqual(dependabot.map((entry) => entry.number), [9]);
});

test('AC3: a Dependabot PR already queued for auto-merge is not listed', async () => {
  const pull = dependabotPull(9, 'build(deps): bump x from 1.0.0 to 1.0.1', { auto_merge: { merge_method: 'squash' } });
  assert.deepEqual((await run([pull])).dependabot, []);
});

test('isMinorOrPatchBump reads version bumps and group titles', () => {
  const missingType = commitMessage('patch').replace('\n  update-type: version-update:semver-patch', '');
  assert.equal(isMinorOrPatchBump('bump actions/checkout from v4.1.0 to v4.2.2', '', [commitMessage('minor')]), true);
  assert.equal(isMinorOrPatchBump('bump actions/checkout from 3 to 4', '', [commitMessage('major')]), false);
  assert.equal(isMinorOrPatchBump('bump the minor-and-patch group across 1 directory with 2 updates', '', [commitMessage('minor')]), true);
  assert.equal(isMinorOrPatchBump('bump the major group with 2 updates', '', [commitMessage('major')]), false);
  assert.equal(isMinorOrPatchBump('bump actions/checkout from 3d3c42e to 3fa1b0c', '', [missingType]), false);
  assert.equal(isMinorOrPatchBump('bump actions/checkout from 3d3c42e1f0a9 to 3fa1b0c7d2e4', '', [missingType]), false);
  assert.equal(isMinorOrPatchBump('update something', '', ['no trailer']), false);
});

test('AC4: shared trailer evidence controls the queue and armed PRs cause no commits read', async () => {
  const pulls = [dependabotPull(1, 'bump x from 1.0.0 to 1.0.1'), dependabotPull(2, 'bump the minor-and-patch group'),
    dependabotPull(3, 'bump x from 1.0.0 to 1.0.1'), dependabotPull(4, 'bump x from 1.0.0 to 1.0.1'),
    dependabotPull(5, 'bump x from 1.0.0 to 1.0.1', { auto_merge: { merge_method: 'squash' } })];
  const routes = { ...commitsRoute(1), ...checksRoute(1, [passing]), ...commitsRoute(2, [commitMessage('major')]), ...commitsRoute(3, ['no trailer']), ...commitsRoute(4, [commitMessage()], 'human[bot]') };
  const calls = [], result = await run(pulls, routes, calls);
  assert.deepEqual(result.dependabot.map((entry) => entry.number), [1]);
  assert.deepEqual(calls.slice(1), [`${REPO}/pulls/1/commits?per_page=100`, `${REPO}/commits/sha1/check-runs?per_page=100`,
    `${REPO}/pulls/2/commits?per_page=100`, `${REPO}/pulls/3/commits?per_page=100`, `${REPO}/pulls/4/commits?per_page=100`]);
  assert.ok(!calls.some((call) => call.includes('/pulls/5/')));
});

test('formatOutput: text lines, JSON and the empty case', () => {
  const queue = { review: [{ number: 7, title: 'feat: x', session: 's1' }], dependabot: [{ number: 9, title: 'bump y' }] };
  assert.equal(formatOutput(queue, { json: false }), 'review #7: feat: x [session s1]\nenqueue #9: bump y');
  assert.deepEqual(JSON.parse(formatOutput(queue, { json: true })), { ok: true, ...queue });
  assert.equal(formatOutput({ review: [], dependabot: [] }, { json: false }), 'nothing to review');
});

test('parseCliArguments accepts --json and rejects anything else', () => {
  assert.deepEqual(parseCliArguments(['--json']), { json: true });
  assert.deepEqual(parseCliArguments([]), { json: false });
  assert.throws(() => parseCliArguments(['7']), /usage/);
  assert.throws(() => parseCliArguments(['--bogus']));
});
