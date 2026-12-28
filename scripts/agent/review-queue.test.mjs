import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { evaluateReview } from '../gate/review.mjs';
import { createFixtureClient } from '../lib/github.mjs';
import { formatOutput, isMinorOrPatchBump, parseCliArguments, reviewQueue } from './review-queue.mjs';

const REPO = '/repos/acme/app';
const REPO_REF = { owner: 'acme', repo: 'app' };
const config = { accounts: { owner: 'owner1', agent: 'agent-bot[bot]' }, apps: { release: 'acme-release' } };
const TEN = '2026-12-25T10:00:00Z';
const ELEVEN = '2026-12-25T11:00:00Z';
const OLD_HEAD = 'b'.repeat(40);
const COUNTED = 'Reviewer: c/d · session s2';
const NO_UPDATES = { from: [], stop: { commit: 'c'.repeat(40), reason: 'it is an ordinary commit' } };
const shaOf = (number) => String(number).padStart(40, '0');
const urlOf = (number) => `https://github.com/acme/app/pull/${number}`;
const found = (data) => ({ status: 200, data, headers: {} });
const footer = (session) => `Closes #1\n\n---\nAgent: a/b · session ${session}`;
const agentPull = (number, session, overrides = {}) => ({
  number, title: `feat: change ${number}`, draft: false, user: { login: 'agent-bot[bot]' }, body: footer(session), head: { sha: shaOf(number) }, html_url: urlOf(number),
  base: { ref: 'main', repo: { default_branch: 'main', clone_url: 'https://github.com/acme/app.git' } }, ...overrides,
});
const dependabotPull = (number, title, overrides = {}) => ({
  number, title, draft: false, user: { login: 'dependabot[bot]' }, body: '', head: { sha: shaOf(number), ref: `dependabot/${number}` }, html_url: urlOf(number), auto_merge: null,
  base: { ref: 'main', repo: { default_branch: 'main', clone_url: 'https://github.com/acme/app.git' } }, ...overrides,
});
const review = (body, overrides = {}) => ({ state: 'COMMENTED', user: { login: 'agent-bot[bot]' }, commit_id: shaOf(7), submitted_at: TEN, body, ...overrides });
const reviewsRoute = (number, reviews, { timeline = [], events = [] } = {}) => ({
  [`GET ${REPO}/pulls/${number}/reviews?per_page=100`]: found(reviews),
  [`GET ${REPO}/issues/${number}/timeline?per_page=100`]: found(timeline),
  [`GET ${REPO}/issues/${number}/events?per_page=100`]: found(events),
});
const countedRoute = (number) => reviewsRoute(number, [review(COUNTED, { commit_id: shaOf(number) })]);
const filesRoute = (number, files = [{ filename: 'package.json' }]) => ({ [`GET ${REPO}/pulls/${number}/files?per_page=100`]: found(files) });
const checksRoute = (number, runs) => ({ [`GET ${REPO}/commits/${shaOf(number)}/check-runs?filter=all&per_page=100`]: found({ check_runs: runs }) });
const passing = { id: 1, name: 'Check', status: 'completed', conclusion: 'success' };
const commitMessage = (type = 'patch') => ['---', 'updated-dependencies:', '- dependency-name: x', `  update-type: version-update:semver-${type}`, '...'].join('\n');
const commitsRoute = (number, messages = [commitMessage()], login = 'dependabot[bot]', { verified = true, pusher = login } = {}) => ({
  [`GET ${REPO}/pulls/${number}/commits?per_page=100`]: found(messages.map((message) => ({ sha: shaOf(number), author: { login }, commit: { message, verification: { verified } } }))),
  [`GET ${REPO}/activity?ref=refs/heads/dependabot/${number}&per_page=100`]: found([{ actor: { login: pusher }, after: shaOf(number), timestamp: TEN }]),
});

const run = (pulls, routes = {}, calls = [], findCleanUpdates = async () => NO_UPDATES) => reviewQueue(
  createFixtureClient({ [`GET ${REPO}/pulls?per_page=100&state=open`]: found(pulls), ...routes },
    { onCall: (call) => calls.push(call.path) }), REPO_REF, { config, findCleanUpdates, token: 't0' },
);

test('AC1: a ready PR reviewed only by its own session is listed', async () => {
  const { review: listed } = await run([agentPull(7, 's1')], reviewsRoute(7, [review('looks fine\n\nReviewer: a/b · session s1')]));
  const [{ reason, ...entry }] = listed;
  assert.deepEqual(entry, { number: 7, title: 'feat: change 7', session: 's1' });
  assert.match(reason, /author session `s1`/);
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
  const stale = review('Reviewer: c/d · session s2', { commit_id: OLD_HEAD });
  const { review: listed } = await run([agentPull(7, 's1')], reviewsRoute(7, [stale]));
  assert.deepEqual(listed.map((entry) => entry.number), [7]);
});

test('AC1: a PR without a footer stays listed with the repair step, reviewed or not', async () => {
  const pulls = [agentPull(7, 's1', { body: 'no footer' }), agentPull(8, 's1', { body: 'no footer' })];
  const routes = { ...reviewsRoute(7, [review('Reviewer: c/d · session s2')]), ...reviewsRoute(8, []) };
  const { review: listed } = await run(pulls, routes);
  assert.deepEqual(listed.map((entry) => entry.number), [7, 8]);
  for (const { number, reason } of listed) assert.match(reason, new RegExp(`PR #${number} has no Agent footer.*gh pr edit ${number}`));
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
  const routes = { ...countedRoute(9), ...countedRoute(10), ...filesRoute(9), ...filesRoute(10), ...commitsRoute(9, [commitMessage('minor')]), ...commitsRoute(10, [commitMessage('minor')]), ...checksRoute(9, [passing]), ...checksRoute(10, [passing]) };
  const result = await run(pulls, routes);
  assert.deepEqual(result.review, []);
  assert.deepEqual(result.dependabot.map((entry) => entry.number), [9, 10]);
});

test('AC3: a major bump is not listed', async () => {
  const { dependabot } = await run([dependabotPull(9, 'build(deps): bump x from 1.9.0 to 2.0.0')],
    { ...countedRoute(9), ...commitsRoute(9, [commitMessage('major')]), ...checksRoute(9, [passing]) });
  assert.deepEqual(dependabot, []);
});

test('AC3: failing, pending, missing or superseded check runs keep a Dependabot PR out', async () => {
  const pulls = [1, 2, 3, 4].map((number) => dependabotPull(number, 'build(deps): bump x from 1.0.0 to 1.0.1'));
  const routes = {
    ...Object.assign(...[1, 2, 3, 4].map((number) => ({ ...commitsRoute(number), ...countedRoute(number) }))),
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
    { ...countedRoute(9), ...filesRoute(9), ...commitsRoute(9), ...checksRoute(9, runs) });
  assert.deepEqual(dependabot.map((entry) => entry.number), [9]);
});

test('#570 AC7: a commit that names Dependabot without its signature or push gives no enqueue line', async () => {
  for (const [proof, listed] of [[{}, [9]], [{ verified: false }, []], [{ pusher: 'agent-bot[bot]' }, []]]) {
    const commits = commitsRoute(9, [commitMessage()], 'dependabot[bot]', proof);
    const { dependabot } = await run([dependabotPull(9, 'bump x from 1.0.0 to 1.0.1')], { ...countedRoute(9), ...filesRoute(9), ...commits, ...checksRoute(9, [passing]) });
    assert.deepEqual(dependabot.map((entry) => entry.number), listed, JSON.stringify(proof));
  }
});

test('#405: a clean update of the base keeps the enqueue line, any other commit of the agent does not, and only then updates are computed', async () => {
  const [own] = commitsRoute(9)[`GET ${REPO}/pulls/9/commits?per_page=100`].data;
  const commits = [{ ...own, sha: OLD_HEAD }, { sha: shaOf(9), author: { login: 'agent-bot[bot]' }, commit: { message: 'Merge main' } }];
  const routes = { ...countedRoute(9), ...filesRoute(9), ...checksRoute(9, [passing]), [`GET ${REPO}/pulls/9/commits?per_page=100`]: found(commits),
    [`GET ${REPO}/activity?ref=refs/heads/dependabot/9&per_page=100`]: found([{ actor: { login: 'dependabot[bot]' }, after: OLD_HEAD, timestamp: TEN }]) };
  for (const [updates, listed] of [[{ from: [OLD_HEAD] }, [9]], [NO_UPDATES, []], [{ from: null }, []]]) {
    assert.deepEqual((await run([dependabotPull(9, 'bump x')], routes, [], async () => updates)).dependabot.map((entry) => entry.number), listed);
  }
  await run([dependabotPull(9, 'bump x')], { ...routes, ...commitsRoute(9) }, [], () => assert.fail('computed'));
});

test('#405 AC4: a named session is not offered its own PRs', async () => {
  const client = createFixtureClient({ [`GET ${REPO}/pulls?per_page=100&state=open`]: found([agentPull(7, 's1'), agentPull(8, 's2')]), ...reviewsRoute(7, []), ...reviewsRoute(8, []) });
  for (const [session, listed] of [['s1', [8]], ['s3', [7, 8]], [undefined, [7, 8]]]) {
    assert.deepEqual((await reviewQueue(client, REPO_REF, { config, session })).review.map((entry) => entry.number), listed);
  }
  assert.deepEqual(parseCliArguments(['--session', 's1']), { json: false, session: 's1' });
});

test('AC3: a Dependabot PR already queued for auto-merge is not listed', async () => {
  const pull = dependabotPull(9, 'build(deps): bump x from 1.0.0 to 1.0.1', { auto_merge: { merge_method: 'squash' } });
  assert.deepEqual(await run([pull], countedRoute(9)), { review: [], dependabot: [] });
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
  const routes = { ...Object.assign(...[1, 2, 3, 4, 5].map(countedRoute)), ...filesRoute(1), ...commitsRoute(1), ...checksRoute(1, [passing]), ...commitsRoute(2, [commitMessage('major')]), ...commitsRoute(3, ['no trailer']), ...commitsRoute(4, [commitMessage()], 'human[bot]') };
  const calls = [], result = await run(pulls, routes, calls);
  assert.deepEqual(result.dependabot.map((entry) => entry.number), [1]);
  const judged = (number) => [`${REPO}/pulls/${number}/reviews?per_page=100`, `${REPO}/issues/${number}/timeline?per_page=100`, `${REPO}/issues/${number}/events?per_page=100`];
  const commits = (number) => `${REPO}/pulls/${number}/commits?per_page=100`;
  const activity = (number) => `${REPO}/activity?per_page=100&ref=refs%2Fheads%2Fdependabot%2F${number}`;
  assert.deepEqual(calls.slice(1), [...judged(1), commits(1), activity(1), `${REPO}/commits/${shaOf(1)}/check-runs?filter=all&per_page=100`, `${REPO}/pulls/1/files?per_page=100`,
    ...judged(2), commits(2), activity(2), ...judged(3), commits(3), activity(3), ...judged(4), commits(4), ...judged(5)]);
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

test('a PR with two session footers stays listed with the repair step, whichever session reviewed it', async () => {
  const body = `${footer('s1')}\n\n${footer('s2')}`;
  for (const session of ['s1', 's2']) {
    const queue = await run([agentPull(7, 's1', { body })], reviewsRoute(7, [review(`Reviewer: a/b · session ${session}`)]));
    const [entry] = queue.review;
    assert.deepEqual([entry.number, entry.session], [7, null]);
    assert.match(entry.reason, /2 visible Agent footers.*gh pr edit 7/);
    assert.equal(formatOutput(queue, { json: false }), `review #7: feat: change 7 (${entry.reason})`);
    assert.equal(JSON.parse(formatOutput(queue, { json: true })).review[0].reason, entry.reason);
  }
});

test('a footer quoted in a closed comment or fence does not count', async () => {
  for (const [open, close] of [['<!--', '-->'], ['```', '```']]) {
    const quote = `${open}\n${footer('s2')}\n${close}`;
    const beside = await run([agentPull(7, 's1', { body: `${quote}\n\n${footer('s1')}` })], reviewsRoute(7, []));
    assert.deepEqual(beside.review, [{ number: 7, title: 'feat: change 7', session: 's1' }]);
    const alone = await run([agentPull(7, 's1', { body: quote })], reviewsRoute(7, [review('Reviewer: a/b · session s3')]));
    assert.match(alone.review[0].reason, /has no Agent footer at its end outside comments and fences/);
  }
});

test('AC1: reviewQueue and Gate give the same answer for the same reviews', async () => {
  const table = [
    ['line first', review(`${COUNTED}\n\nNo findings.`), true],
    ['line last', review(`No findings.\n\n${COUNTED}`), true],
    ['malformed line', review(`${COUNTED} and more`), false],
    ['invalid model/harness', review('Reviewer: c · session s2'), false],
    ['wrong author', review(COUNTED, { user: { login: 'intruder' } }), false],
    ['stale head', review(COUNTED, { commit_id: OLD_HEAD }), false],
    ['same session', review('Reviewer: c/d · session s1'), false],
    ...['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].map((state) => [state, review(COUNTED, { state }), false]),
    ['PENDING', review(COUNTED, { state: 'PENDING', submitted_at: undefined }), false],
  ];
  for (const [name, item, counts] of table) {
    const gate = evaluateReview({
      prKind: 'main', prUrl: urlOf(7), headSha: shaOf(7), agent: config.accounts.agent, session: 's1', footer: 'ok', baseChangedAt: null,
      reviews: [{ author: item.user.login, body: item.body, state: item.state, commitId: item.commit_id, submittedAt: item.submitted_at ?? null }],
      cleanBaseUpdateFrom: NO_UPDATES.from, cleanUpdateStop: NO_UPDATES.stop,
    });
    const { review: listed } = await run([agentPull(7, 's1')], reviewsRoute(7, [item]));
    assert.deepEqual([gate.conclusion === 'pass', listed.length === 0], [counts, counts], name);
    if (!counts) assert.ok(listed[0].reason.includes(gate.failures[0].what) && listed[0].reason.includes(gate.failures[0].next), name);
  }
});

test('AC1: a malformed Agent line is an unreadable footer, also on a Dependabot PR', async () => {
  const pull = dependabotPull(9, 'bump x', { body: 'Agent: c/d session s2' });
  const { review: [entry] } = await run([pull], { ...countedRoute(9), ...checksRoute(9, [passing]) });
  assert.match(entry.reason, /PR #9 has no Agent footer.*gh pr edit 9/);
});

test('AC2, AC4: epic children, drafts and release PRs are unread; the release label alone keeps a PR listed', async () => {
  const labels = [{ name: 'autorelease: pending' }], user = { login: 'acme-release[bot]' }, calls = [];
  const child = agentPull(4, 's1', { base: { ref: 'epic/334', repo: { default_branch: 'main' } } });
  const pulls = [child, agentPull(5, 's1', { draft: true }), agentPull(6, 's1', { user, labels }), agentPull(7, 's1', { labels }), agentPull(8, 's1', { user }), agentPull(9, 's1')];
  const { review: listed } = await run(pulls, { ...reviewsRoute(7, []), ...reviewsRoute(8, []), ...countedRoute(9) }, calls);
  assert.deepEqual(listed.map((entry) => entry.number), [7, 8]);
  assert.ok(!calls.some((call) => /\/[456]\//.test(call)));
});

test('D-52: a review stays valid after clean base updates that Gate recomputed, and only those', async () => {
  const stale = review(COUNTED, { commit_id: OLD_HEAD });
  const malformed = review('no line', { submitted_at: ELEVEN });
  const cases = [
    ['kept', [stale], { from: [OLD_HEAD], stop: null }, null],
    ['kept behind a newer malformed review', [stale, malformed], { from: [OLD_HEAD], stop: null }, null],
    ['own commit after the review', [stale], NO_UPDATES, /it is an ordinary commit/],
    ['not computed', [stale], { from: null, stop: { ...NO_UPDATES.stop, reason: 'the time limit was reached' } }, /the time limit was reached/],
  ];
  for (const [name, reviews, updates, reason] of cases) {
    const inputs = [];
    const { review: listed } = await run([agentPull(7, 's1')], reviewsRoute(7, reviews), [], async (input) => (inputs.push(input), updates));
    assert.deepEqual(inputs, [{ remoteUrl: 'https://github.com/acme/app.git', headSha: shaOf(7), baseRef: 'main', token: 't0' }], name);
    if (reason === null) assert.deepEqual(listed, [], name);
    else assert.match(listed[0].reason, reason, name);
  }
});

test('D-52: clean updates are not computed when they cannot change the answer', async () => {
  const staleSelf = review('Reviewer: a/b · session s1', { commit_id: OLD_HEAD });
  for (const reviews of [[], [review(COUNTED)], [staleSelf], [review('no line', { commit_id: OLD_HEAD })]]) {
    await run([agentPull(7, 's1')], reviewsRoute(7, reviews), [], () => assert.fail('computed'));
  }
});

test('a base change after the review voids it, whichever list names the event', async () => {
  const change = (created_at, event = 'base_ref_changed') => ({ event, created_at });
  const cases = [
    [{ timeline: [change(ELEVEN)] }, /not newer than the last base change/],
    [{ events: [change('2026-12-25T09:00:00Z'), change(ELEVEN, 'automatic_base_change_succeeded')] }, /not newer than the last base change/],
    [{ timeline: [change(ELEVEN, 'base_ref_force_pushed')] }, /not newer than the last base change/],
    [{ events: [change(undefined)] }, /could not be read/],
    [{ timeline: [change('2026-12-25T09:00:00Z'), change(ELEVEN, 'labeled')] }, null],
  ];
  for (const [lists, reason] of cases) {
    const { review: listed } = await run([agentPull(7, 's1')], reviewsRoute(7, [review(COUNTED)], lists));
    if (reason === null) assert.deepEqual(listed, []);
    else assert.match(listed[0].reason, reason);
  }
  const kept = reviewsRoute(7, [review(COUNTED, { commit_id: OLD_HEAD })], { timeline: [change(ELEVEN)] });
  const { review: [entry] } = await run([agentPull(7, 's1')], kept, [], async () => ({ from: [OLD_HEAD], stop: null }));
  assert.match(entry.reason, /not newer than the last base change/);
  const calls = [], earlier = reviewsRoute(7, [review(COUNTED, { commit_id: OLD_HEAD })], { timeline: [change('2026-12-25T09:00:00Z')] });
  const { review: listed } = await run([agentPull(7, 's1')], earlier, [], async (input) => (calls.push(input), { from: [OLD_HEAD], stop: null }));
  assert.deepEqual([listed, calls.length], [[], 1]);
});

test('AC3: a Dependabot PR is listed for review with its head and checks until a review counts', async () => {
  const cases = [
    ['minor', {}, [], [passing], 'green'],
    ['major', {}, [], [{ ...passing, conclusion: 'failure' }], 'not green'],
    ['minor', {}, [], [{ ...passing, status: 'queued', conclusion: null }, { ...passing, id: 2 }], 'not green'],
    ['patch', { auto_merge: { merge_method: 'squash' } }, [], [passing], 'green'],
    ['patch', {}, [review(COUNTED, { commit_id: OLD_HEAD })], [passing], 'green'],
  ];
  for (const [type, overrides, reviews, runs, checks] of cases) {
    const calls = [];
    const result = await run([dependabotPull(9, `bump x (${type})`, overrides)], { ...reviewsRoute(9, reviews), ...checksRoute(9, runs) }, calls);
    const [{ reason, ...entry }] = result.review;
    assert.deepEqual(entry, { number: 9, title: `bump x (${type})`, session: null, head: shaOf(9), checks });
    assert.equal(reason === undefined, reviews.length === 0);
    const state = checks === 'green' ? checks : `${checks}: review once they are green`;
    assert.ok(formatOutput(result, { json: false }).startsWith(`review #9: bump x (${type}) [head ${shaOf(9)}, checks ${state}]`));
    assert.deepEqual(result.dependabot, []);
    assert.ok(!calls.some((call) => call.includes('/commits?')));
  }
});

test('AC3: a Dependabot PR that changes .github/ names the owner approval', async () => {
  const pull = dependabotPull(9, 'bump x');
  for (const file of [{ filename: '.github/workflows/ci.yml' }, { filename: 'ci.yml', previous_filename: '.github/ci.yml' }]) {
    const queue = await run([pull], { ...countedRoute(9), ...commitsRoute(9), ...checksRoute(9, [passing]), ...filesRoute(9, [file]) });
    assert.match(queue.dependabot[0].reason, /only after the owner approved the current head/);
    assert.equal(formatOutput(queue, { json: false }), `enqueue #9: bump x (${queue.dependabot[0].reason})`);
  }
});

test('AC5: a reviewed head leaves the queue and a new head returns to it', async () => {
  const reviews = [];
  const listedAt = async (sha) => (await run([agentPull(7, 's1', { head: { sha } })], reviewsRoute(7, reviews))).review.length;
  assert.equal(await listedAt(OLD_HEAD), 1);
  reviews.push(review(COUNTED, { commit_id: OLD_HEAD }));
  assert.equal(await listedAt(OLD_HEAD), 0);
  assert.equal(await listedAt(shaOf(7)), 1);
  reviews.push(review(COUNTED, { submitted_at: ELEVEN }));
  assert.equal(await listedAt(shaOf(7)), 0);
});

test('AC4, AC5: the reviewer skill states the rule that the queue applies', async () => {
  const skill = await readFile(new URL('../../.claude/skills/groundwork-reviewer/SKILL.md', import.meta.url), 'utf8');
  for (const text of ['`Reviewer: MODEL/HARNESS · session SESSION_ID`', 'Release PRs never get a second-agent review', 'Read `headRefOid` again right before posting', 'only `enqueue #N` lines']) {
    assert.ok(skill.includes(text), text);
  }
});
