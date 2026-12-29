import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT, BASE, NOW, OWNER_WAIT, activityOf, ago, behind, branch, check, checkRunsOf, checked, fixture, hiddenCheck, ok, page, postedBy, pull, repoRef } from './fixtures/status-world.mjs';
import { checksOf, hiddenApps, hoursSince, judge, lastPush, loginOf, newestOf, readDetails, readOverview, rulesReader } from './work-facts.mjs';

test('#403: reads every page of pull requests and branches once', async () => {
  const pages = {
    start: [page([pull(12, 'issue/12')], 'p1'), page([branch(13, 40)], 'b1')],
    b1: [page([], 'p1'), page([branch(14, 30)], 'b2')],
    b2: [page([]), page([])],
  };
  const seen = [];
  const graphql = async (query, { pullCursor, branchCursor = 'start', ...target }) => {
    seen.push([pullCursor, branchCursor]);
    assert.deepEqual(target, repoRef);
    const [pullRequests, refs] = pages[branchCursor];
    return { repository: { defaultBranchRef: { name: 'main' }, sweep: { oid: 'x' }, pullRequests, refs } };
  };
  const overview = await readOverview({ client: { graphql }, repoRef });
  assert.deepEqual(overview, { pulls: [pull(12, 'issue/12')], branches: [branch(13, 40), branch(14, 30)], defaultBranch: 'main', hasSweep: true });
  assert.deepEqual(seen, [[undefined, 'start'], ['p1', 'b1'], ['p1', 'b2']]);
  assert.equal((await readOverview({ client: fixture().client, repoRef })).hasSweep, false);
});

test('#403: a finished list keeps its last cursor when GitHub sends none', async () => {
  const cursors = [];
  const answers = [[page([]), page([], 'b1')], [page([]), page([])]];
  const graphql = async (query, { pullCursor, branchCursor }) => {
    cursors.push([pullCursor, branchCursor]);
    const [pullRequests, refs] = answers[cursors.length - 1];
    return { repository: { defaultBranchRef: { name: 'main' }, sweep: null, pullRequests, refs } };
  };
  await readOverview({ client: { graphql }, repoRef });
  assert.deepEqual(cursors, [[undefined, undefined], [undefined, 'b1']]);
});

test('#403: one query reads the details, and nothing is sent when nothing needs them', async () => {
  const { client, queries } = fixture();
  assert.deepEqual(await readDetails({ client, repoRef }, {}), {});
  assert.equal(queries.length, 0);
  const candidates = [pull(13, 'issue/13', { baseRefName: 'a"b' })];
  const details = await readDetails({ client, repoRef }, { questions: [{ number: 10 }], branches: [{ number: 12 }], candidates });
  assert.deepEqual(Object.keys(details), ['i10', 'i12', 'h12', 'p13', 'b13']);
  assert.equal(queries.length, 1);
  // #572 AC6: the edit time of each comment.
  assert.match(queries[0], /comments\(last: 100\) \{ nodes \{ [^{}]*\{[^}]*\} createdAt lastEditedAt body \} \}/);
  assert.ok(queries[0].includes('b13: ref(qualifiedName: "refs/heads/a\\"b") { compare(headRef: "issue/13") { behindBy } }'));
});

test('#403: judges the required checks, the merge state and the base of a pull request', async () => {
  const strict = { required: [{ context: 'Check', integration_id: 7 }], isStrict: true };
  const failed = ['failed checks: Check'];
  const foreign = { databaseId: 9, checkSuite: { app: { databaseId: 8 } } };
  const anyApp = { ...strict, required: [{ context: 'Check' }] };
  const status = (state, hours) => ({ __typename: 'StatusContext', context: 'Check', state, createdAt: ago(hours) });
  const refusal = (summary) => checked([check('FAILURE', { summary })]);
  const cases = [
    ['green', { p13: checked([check('SUCCESS')]) }, [], true],
    ['a neutral result', { p13: checked([check('NEUTRAL')]) }, [], true],
    ['red', { p13: checked([check('FAILURE')]) }, failed],
    ...['CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'].map((name) => [name, { p13: checked([check(name)]) }, failed]),
    ...['FAILURE', 'ERROR'].map((name) => [`a commit status ${name}`, { p13: checked([status(name, 9)]) }, failed, false, anyApp]),
    ['no result', { p13: checked([]) }, failed],
    ['no result while another check runs', { p13: checked([check(null, { name: 'x', status: 'QUEUED' })]) }, null],
    ['a run that GitHub only requested so far', { p13: checked([check(null, { status: 'REQUESTED' })], { runStates: [] }) }, null],
    ['no result on a list cut at 100', { p13: checked([], { endCursor: 'c' }) }, null],
    ['a red result on a list cut at 100', { p13: checked([check('FAILURE')], { endCursor: 'c' }) }, null],
    ['a newer success', { p13: checked([check('SUCCESS', { databaseId: 2 }), check('FAILURE')]) }, [], true],
    ['a newer failure', { p13: checked([check('FAILURE', { databaseId: 2 }), check('SUCCESS')]) }, failed],
    ['a newer failure of another App', { p13: checked([check('SUCCESS'), check('FAILURE', foreign)]) }, [], true],
    ['a success of another App only', { p13: checked([check('SUCCESS', foreign)]) }, failed],
    ['a commit status for a rule that names an App', { p13: checked([status('SUCCESS', 9)]) }, null],
    ['a check run of the App beside a commit status', { p13: checked([check('FAILURE'), status('SUCCESS', 9)]) }, failed],
    ['a commit status', { p13: checked([status('SUCCESS', 9)]) }, [], true, anyApp],
    ['a newer good status, listed first', { p13: checked([status('SUCCESS', 8), status('FAILURE', 9)]) }, [], true, anyApp],
    ['a good status newer than a failed run', { p13: checked([status('SUCCESS', 9), check('FAILURE')]) }, [], true, anyApp],
    ['a failed run newer than a good status', { p13: checked([check('FAILURE'), status('SUCCESS', 95)]) }, failed, false, anyApp],
    ['a check that is not required', { p13: checked([check('SUCCESS'), check('FAILURE', { name: 'x' })]) }, [], true],
    ['conflicted', { p13: checked([check('SUCCESS')], { mergeable: 'CONFLICTING' }) }, ['conflicted']],
    ['behind', { b13: behind }, ['behind']],
    ['Gate waits for the owner', { p13: refusal(OWNER_WAIT) }, []],
    ['Gate names another refusal', { p13: refusal(`${OWNER_WAIT}\nWHAT: Tests are red`) }, failed],
    ['Gate cut its list', { p13: refusal(`${OWNER_WAIT}\n3 more refusals are not listed.`) }, failed],
    ['Gate cut its report', { p13: refusal(`${OWNER_WAIT}\n2 blocks did not fit here; the job logs have them.`) }, failed],
  ];
  const candidates = [pull(13, 'issue/13')];
  for (const [name, overrides, problems, isGreen = false, rules = strict] of cases) {
    const details = await readDetails({ client: fixture({ details: overrides }).client, repoRef }, { candidates });
    const verdict = judge(13, details, rules);
    assert.deepEqual(verdict && [verdict.problems, verdict.isGreen], problems && [problems, isGreen], name);
  }
  const loose = judge(13, { p13: checked([check('SUCCESS')]), b13: behind }, { ...strict, isStrict: false });
  assert.deepEqual(loose, { problems: [], unread: [], needsSync: false, isGreen: true });
});

test('#408: REST names the App that GraphQL hides, and what it cannot name is unread, never failed or passed', async () => {
  const required = [{ context: 'Check', integration_id: 7 }];
  const [denied, hidden] = [{ status: 403, data: {} }, [hiddenCheck('SUCCESS')]];
  const cases = [
    ['our App', hidden, postedBy(7), [[], [], true], 1], ['our App with a red result', [hiddenCheck('FAILURE')], postedBy(7), [['failed checks: Check'], [], false], 1],
    ['a foreign App', hidden, postedBy(8), [['failed checks: Check'], [], false], 1], ['REST names no App either', hidden, postedBy(null), [[], ['could not read who posted: Check'], false], 1],
    ['REST may not be read', hidden, denied, [[], ['could not read who posted: Check'], false], 1],
    ['an unnamed run newer than ours', [check('SUCCESS'), hiddenCheck('SUCCESS', { databaseId: 2 })], denied, [[], ['could not read who posted: Check'], false], 1],
    ['an unnamed run older than ours', [check('SUCCESS', { databaseId: 2 }), hiddenCheck('FAILURE')], denied, [[], [], true], 1],
    ['a named App', [check('SUCCESS')], denied, [[], [], true], 0], ['a hidden App on a check that no rule compares', [check('SUCCESS'), hiddenCheck('FAILURE', { name: 'x' })], denied, [[], [], true], 0],
  ];
  for (const [name, checks, answer, expected, requests] of cases) {
    const { client, calls } = fixture({ routes: { [checkRunsOf(13)]: answer } });
    const details = { p13: checked(checks) };
    const apps = await hiddenApps(pull(13, 'issue/13'), details, { client, repoRef, required });
    const verdict = judge(13, details, { required, isStrict: true, apps });
    assert.deepEqual([[verdict.problems, verdict.unread, verdict.isGreen], calls.length], [expected, requests], name);
  }
});

test('#403: a state that the code does not know reads as running, wherever GitHub reports it', () => {
  const invented = [{ state: 'INVENTED', count: 1 }];
  const sources = {
    conclusion: { nodes: [check('INVENTED')] },
    state: { nodes: [{ context: 'Check', state: 'INVENTED', createdAt: ago(9) }] },
    countedRun: { checkRunCountsByState: invented },
    countedStatus: { statusContextCountsByState: invented },
    countedZero: { checkRunCountsByState: [{ state: 'INVENTED', count: 0 }] },
  };
  const read = (source) => {
    const contexts = { ...page([]), checkRunCountsByState: [], statusContextCountsByState: [], ...source };
    const details = { p13: { commits: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] } } };
    return [checksOf(13, details).isRunning, judge(13, details, { required: [{ context: 'Check' }], isStrict: true }) === null];
  };
  const unknown = [true, true];
  assert.deepEqual(Object.fromEntries(Object.entries(sources).map(([name, source]) => [name, read(source)])),
    { conclusion: unknown, state: unknown, countedRun: unknown, countedStatus: unknown, countedZero: [false, false] });
});

test('#403: tells a running check and the newest result time', () => {
  const read = (...checks) => checksOf(13, { p13: checked(checks) });
  const states = ['SUCCESS', 'FAILURE', 'QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING'];
  const isRunningPastTheCut = (state) => checksOf(13, { p13: checked([check('SUCCESS')], { endCursor: 'c', runStates: ['SUCCESS', state] }) }).isRunning;
  assert.deepEqual(states.filter(isRunningPastTheCut), ['QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING']);
  assert.deepEqual([read(check('SUCCESS')).isRunning, read(check(null, { status: 'QUEUED' })).isRunning], [false, true]);
  const isStatusRunning = (state) => read({ __typename: 'StatusContext', context: 'x', state, createdAt: ago(1) }).isRunning;
  assert.deepEqual(['SUCCESS', 'PENDING', 'EXPECTED'].filter(isStatusRunning), ['PENDING', 'EXPECTED']);
  assert.equal(read(check('SUCCESS'), check('FAILURE', { completedAt: ago(2) })).newestAt, ago(2));
  assert.deepEqual(checksOf(13, { p13: { commits: { nodes: [] } } }), { results: [], isCut: false, isRunning: false, newestAt: null });
});

test('#403: reads the rules of a base once and the last push, with GET only', async () => {
  const pulls = [pull(13, 'issue/13')];
  const { client, calls } = fixture({ pulls, routes: { [activityOf('issue/14')]: ok([]) } });
  const rulesOf = rulesReader({ client, repoRef });
  assert.deepEqual(await rulesOf('epic/9'), { required: [{ context: 'Check', integration_id: 7 }], isStrict: true });
  assert.equal(await rulesOf('epic/9'), await rulesOf('epic/9'));
  assert.deepEqual([await lastPush(pulls[0], { client, repoRef }), await lastPush(pull(14, 'issue/14'), { client, repoRef })], [ago(80), null]);
  assert.deepEqual(calls.map(({ method, path }) => `${method} ${path}`),
    [`GET ${BASE}/rules/branches/epic%2F9?per_page=100`, activityOf('issue/13'), activityOf('issue/14')]);
});

test('#403: names bots as REST does, and floors ages to whole hours', () => {
  assert.deepEqual([loginOf(AGENT), loginOf({ login: 'x', __typename: 'User' }), loginOf(null)], ['wimdotgg-agent[bot]', 'x', '']);
  assert.deepEqual([newestOf([ago(3), null, ago(1), ago(2)]), newestOf([])], [ago(1), null]);
  assert.deepEqual([hoursSince(ago(3, 59), NOW), hoursSince(ago(-1), NOW), hoursSince(null, NOW)], [3, 0, null]);
});
