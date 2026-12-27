import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFixtureClient } from '../lib/github.mjs';
import { checkNames, postVerdict, readVerdict, run, textHash } from './post.mjs';

const [repo, config] = [{ owner: 'o', repo: 'r' }, { apps: { release: 'keeper' } }];
const [HEAD, OTHER] = ['a'.repeat(40), 'b'.repeat(40)];
const URL_PR = 'https://github.com/o/r/pull/7';
const COMMAND = 'node scripts/agent/token.mjs exec -- gh run rerun 99';
const outsideBlocks = (markdown) => markdown.replace(/^(`{3,})[^\n]*\n[\s\S]*?\n\1$/gm, '');
const trigger = { headSha: HEAD, event: 'pull_request', judgeRunId: '99', attempt: '1', runUrl: 'https://github.com/o/r/actions/runs/99' };
const live = { number: 7, state: 'open', head: { sha: HEAD }, base: { ref: 'main' }, draft: false, title: 'T', body: 'B' };
const pull = { number: 7, url: URL_PR, headSha: HEAD, baseRef: 'main', draft: false, textHash: textHash(live) };
const failure = { kind: 'size', what: 'Too large.', why: 'Limit.', next: 'Split it.', item: URL_PR };
const make = (changes) => ({ version: 1, attempt: '1', mode: 'active', headSha: HEAD, result: 'fail', pull, commentOn: [7],
  failures: [failure], moreFailures: 0, warnings: [], details: '', ...changes });
const passing = (changes) => make({ result: 'pass', failures: [], ...changes });
const [ok, COMMENTS] = [(data) => ({ status: 200, data }), 'GET /repos/o/r/issues/7/comments?per_page=100'];
const checksAt = (sha) => `GET /repos/o/r/commits/${sha}/check-runs?filter=all&per_page=100`;
const routes = (changes) => ({
  'GET /repos/o/r/pulls/7': ok(live), [COMMENTS]: ok([]), 'POST /repos/o/r/check-runs': { status: 201 }, 'POST /repos/o/r/issues/7/comments': { status: 201 },
  'PATCH /repos/o/r/issues/comments/1': ok({}), [checksAt(HEAD)]: ok({ check_runs: [] }), [checksAt(OTHER)]: ok({ check_runs: [] }), ...changes,
});

async function post(verdict, changes, triggered = trigger) {
  const client = createFixtureClient(routes(changes));
  const [request, writes] = [client.request, []];
  client.request = (method, path, options) => {
    if (method !== 'GET') writes.push({ method, path, body: options.body });
    return request(method, path, options);
  };
  const outcome = await postVerdict({ client, repo, config, verdict, trigger: triggered });
  const checks = writes.filter(({ path }) => path.endsWith('/check-runs')).map(({ body }) => body);
  return { outcome, checks, writes, comments: writes.filter(({ path }) => !path.includes('/check-runs')) };
}
const states = (checks) => checks.map(({ name, status, conclusion }) => [name, status, conclusion]);
const done = (name, conclusion) => [name, 'completed', conclusion];
const BOTH_FAILED = [done('Gate', 'failure'), done('Gate (epic)', 'failure')];

test('the check name follows the base and shadow has one name', async () => {
  const epic = { ...pull, baseRef: 'epic/334' };
  assert.deepEqual(checkNames({ mode: 'active', pull }), ['Gate']);
  assert.deepEqual(checkNames({ mode: 'active', pull: epic }), ['Gate (epic)']);
  assert.deepEqual(checkNames({ mode: 'active', pull: null }), ['Gate', 'Gate (epic)']);
  assert.deepEqual(checkNames({ mode: 'shadow', pull: epic }), ['Gate (shadow)']);
  assert.deepEqual(checkNames({ mode: 'active', pull: null, event: 'merge_group' }), ['Gate']);
  assert.deepEqual(checkNames({ mode: 'shadow', pull: null, event: 'merge_group' }), ['Gate (shadow)']);
  const queued = { ...trigger, headSha: OTHER, event: 'merge_group' };
  const [{ name, conclusion, head_sha, details_url }] = (await post(passing({ headSha: OTHER }), {}, queued)).checks;
  assert.deepEqual([name, conclusion, head_sha, details_url], ['Gate', 'success', OTHER, trigger.runUrl]);
  const reads = (changes) => ({ 'GET /repos/o/r/pulls/7': ok({ ...live, ...changes }) });
  const onEpic = passing({ headSha: OTHER, pull: { ...pull, baseRef: 'epic/334' } });
  for (const [verdict, routed] of [[null], [onEpic, reads({ base: { ref: 'epic/334' } })], [passing({ headSha: OTHER }), reads({ title: 'new' })]])
    assert.deepEqual(states((await post(verdict, routed, queued)).checks), [done('Gate', 'failure')]);
});

test('each result gives its conclusion and shadow is always neutral', async () => {
  const pending = make({ result: 'pending' });
  assert.deepEqual(states((await post(make())).checks), [done('Gate', 'failure')]);
  assert.deepEqual(states((await post(passing())).checks), [done('Gate', 'success')]);
  assert.deepEqual(states((await post(pending)).checks), [['Gate', 'in_progress', undefined]]);
  for (const verdict of [make({ mode: 'shadow' }), passing({ mode: 'shadow' }), { ...pending, mode: 'shadow' }])
    assert.deepEqual(states((await post(verdict)).checks), [done('Gate (shadow)', 'neutral')]);
  assert.deepEqual(states((await post(null, {}, { ...trigger, mode: 'shadow' })).checks), [done('Gate (shadow)', 'neutral')]);
});

const stored = (id, changes) => ({ id, name: 'Gate', status: 'in_progress', app: { slug: 'keeper' }, ...changes });
/** The first check on one page and the others on the next; without any, a listing has no answer. */
const holding = ([first, ...others], sha = HEAD) => ({ [checksAt(sha)]: first && { ...ok({ check_runs: [first] }), headers: { link: `<https://api.github.com${checksAt(sha).slice(4)}&page=2>; rel="next"` } },
  [`${checksAt(sha)}&page=2`]: ok({ check_runs: others }), 'PATCH /repos/o/r/check-runs/1': ok({}), 'PATCH /repos/o/r/check-runs/2': ok({}) });
const queued = { ...trigger, headSha: OTHER, event: 'merge_group' };

test('a final result first closes every waiting check of the keeper under its names, and a waiting or shadow result does not even look', async () => {
  const [several, passed] = [[stored(1), stored(3, { app: { slug: 'other' } }), stored(2, { status: 'queued' })], stored(3, { status: 'completed' })];
  const bases = [stored(1, { name: 'Gate (epic)' }), stored(2)];
  const rows = [
    ['pass', passing(), several, ['1 success', '2 success', 'new success']], ['refusal', make(), several, ['1 failure', '2 failure', 'new failure']],
    ['started again after a pass', make({ result: 'pending' }), [], ['new undefined']], ['finished again', passing(), [passed, stored(1)], ['1 success', 'new success']],
    ['pass for one base', passing(), bases, ['2 success', 'new success']], ['refusal of both', null, bases, ['1 failure', '2 failure', 'new failure', 'new failure']],
    ['waiting merge group', make({ headSha: OTHER, pull: null, result: 'pending' }), [], ['new undefined'], queued],
    ['finished merge group', passing({ headSha: OTHER }), [stored(1)], ['1 success', 'new success'], queued], ['shadow', passing({ mode: 'shadow' }), [], ['new neutral']],
  ];
  for (const [name, verdict, checks, expected, triggered = trigger] of rows) {
    const { writes } = await post(verdict, holding(checks, triggered.headSha), triggered);
    const [first, ...others] = writes.filter(({ path }) => path.includes('/check-runs')).map(({ path, body: { name: _name, head_sha: _sha, ...body } }) => ({ id: path.match(/\d+$/)?.[0] ?? 'new', body }));
    assert.deepEqual([first, ...others].map(({ id, body }) => `${id} ${body.conclusion}`), expected, name);
    for (const { body } of others) assert.deepEqual(body, first.body, name);
  }
});

test('waiting checks that cannot be read or closed stop a pass, not a refusal', async () => {
  const answers = [403, 404, 500].flatMap((status) => [{ ...holding([stored(1)]), 'PATCH /repos/o/r/check-runs/1': { status } }, { [checksAt(HEAD)]: { status } }]);
  for (const changes of [...answers, { [checksAt(HEAD)]: ok({}) }, holding([stored('x')]), holding([stored(1, { status: undefined })])]) {
    const outcomes = [await post(passing(), changes), await post(make(), changes)];
    assert.deepEqual(outcomes.map(({ checks, outcome }) => [states(checks), outcome.errors.length]), [[[], 1], [[done('Gate', 'failure')], 1]]);
  }
});

test('a pass of another attempt of the run is refused on a PR and leaves a merge group waiting', async () => {
  for (const [judged, posting] of [['1', '2'], [undefined, '1'], [1, '1'], ['1', undefined], [undefined, undefined]]) {
    const { checks, writes, outcome } = await post(passing({ attempt: judged }), holding([stored(1)]), { ...trigger, attempt: posting });
    assert.deepEqual([writes[0].body.conclusion, states(checks), outcome.reason], ['failure', BOTH_FAILED, 'no-verdict']);
    const group = await post(passing({ headSha: OTHER, attempt: judged }), holding([], OTHER), { ...queued, attempt: posting });
    assert.deepEqual([group.writes, group.outcome.errors.length], [[], 1]);
  }
});

test('a missing, malformed, oversized or foreign verdict is not accepted', () => {
  const read = (verdict) => readVerdict(JSON.stringify(verdict), { mode: 'active' });
  assert.deepEqual([read(make()), read(passing())], [make(), passing()]);
  for (const text of [undefined, '', '{', 'null', '[]']) assert.equal(readVerdict(text, { mode: 'active' }), null);
  const wrong = [
    { version: 2 }, { mode: 'shadow' }, { headSha: 'main' }, { result: 'success' }, { pull: {} }, { pull: { ...pull, number: '7' } },
    { commentOn: ['7'] }, { commentOn: null }, { failures: [{ kind: 'x' }] }, { failures: [] }, { failures: Array(51).fill(failure) },
    { moreFailures: -1 }, { warnings: [1] }, { details: null }, { commentOn: [1, 2, 3, 4, 5, 6] }, { details: 'x'.repeat(61 * 1024) },
    { result: 'pass' }, { result: 'pass', failures: [], pull: null }, { result: 'pass', failures: [], moreFailures: 1 }, { result: 'pass', failures: [], pull: { ...pull, baseRef: 'x' } },
  ];
  for (const changes of wrong) assert.equal(read(make(changes)), null, JSON.stringify(changes).slice(0, 80));
});

test('without a usable verdict both checks fail naming the judge run and its rerun, with no comment', async () => {
  for (const verdict of [null, passing({ headSha: OTHER }), passing({ pull: { ...pull, headSha: OTHER } })]) {
    const { checks, comments, outcome } = await post(verdict);
    assert.deepEqual([states(checks), comments, outcome.reason], [BOTH_FAILED, [], 'no-verdict']);
    assert.match(checks[0].output.summary, /WHAT: Judge run 99 .*\nWHY: .*\nNEXT: Run `node scripts\/agent\/token\.mjs exec -- gh run rerun 99`/);
  }
});

test('a closed or moved PR gets nothing and a changed or unread one fails', async () => {
  for (const changes of [{ state: 'closed' }, { head: { sha: OTHER } }]) {
    const { checks, comments, outcome } = await post(passing(), { 'GET /repos/o/r/pulls/7': ok({ ...live, ...changes }) });
    assert.deepEqual([checks, comments, outcome.posted], [[], [], []]);
  }
  const changed = [{ base: { ref: 'epic/334' } }, { title: 'new' }, { body: null }, { draft: true }].map((changes) => [ok({ ...live, ...changes }), /the PR changed while Gate judged it/i]);
  const partial = [{ number: 8 }, { state: 'merged' }, { base: {} }, { draft: undefined }, { title: undefined }, { body: undefined }, { body: 1 }];
  const unread = [{ status: 500, data: { message: 'boom\n::error::x' } }, ok({}), ...partial.map((changes) => ok({ ...live, ...changes }))]
    .map((route) => [route, /could not be read/]);
  for (const [route, what] of [...changed, ...unread]) {
    const judged = passing({ pull: { ...pull, textHash: textHash({ ...live, body: null }) } });
    const { checks, comments } = await post(what.source.includes('read') ? judged : passing(), { 'GET /repos/o/r/pulls/7': route });
    assert.deepEqual(states(checks), BOTH_FAILED);
    assert.match(checks[0].output.summary, what);
    assert.match(checks[0].output.summary, /NEXT: Re-run Gate with the command/);
    assert.doesNotMatch(checks[0].output.summary, /^::/m);
    assert.equal(comments.length, 1);
  }
});

test('one keeper comment is created for a refusal and reused, and another account\'s is never touched or trusted', async () => {
  assert.equal((await post(passing())).comments.length, 0);
  assert.equal((await post(make({ result: 'pending' }))).comments.length, 0);
  const [created, ...rest] = (await post(make())).comments;
  assert.deepEqual([created.method, rest.length], ['POST', 0]);
  assert.match(created.body.body, /WHAT: Too large\.\nWHY: Limit\.\nNEXT: Split it\.\n```\nhttps:\/\/github\.com\/o\/r\/pull\/7\n\n<!-- groundwork:gate -->\n$/);
  const own = (body) => ({ [COMMENTS]: ok([{ id: 1, user: { login: 'keeper[bot]' }, body }]) });
  assert.equal((await post(make(), own(created.body.body.replaceAll('\n', '\r\n')))).comments.length, 0);
  const updated = (await post(passing(), own(created.body.body))).comments;
  assert.deepEqual([updated.length, updated[0].method], [1, 'PATCH']);
  assert.match(updated[0].body.body, /Gate: passed/);
  const forged = { [COMMENTS]: ok([{ id: 1, user: { login: 'github-actions[bot]' }, body: '<!-- groundwork:gate -->' }]) };
  assert.equal((await post(passing(), forged)).comments.length, 0);
  assert.deepEqual((await post(make(), forged)).comments.map(({ method }) => method), ['POST']);
});

test('the longest verdict keeps every refusal and longer text is left out in whole blocks', async () => {
  const failures = Array.from({ length: 50 }, (_, index) => ({ ...failure, what: `${index} ${'w'.repeat(1050)}` }));
  const verdict = make({ failures, moreFailures: 3, warnings: ['careful'] }); // near the 60 KB a verdict may hold
  const { checks, comments } = await post(readVerdict(JSON.stringify(verdict), { mode: 'active' }));
  for (const text of [checks[0].output.summary, comments[0].body.body]) {
    assert.equal(text.match(/^NEXT: Split it\.$/gm).length, 50);
    assert.match(text, /3 more refusals/);
    assert.ok(text.includes(COMMAND) && text.length <= 65535);
  }
  assert.match(checks[0].output.text, /^(`{3,})[^\n]*\ncareful\n\1$/);
  const ticks = '`'.repeat(25000);
  const huge = await post(make({ failures: [{ ...failure, what: ticks }, failure], details: ticks }));
  for (const markdown of [huge.checks[0].output.summary, huge.checks[0].output.text, huge.comments[0].body.body]) {
    assert.ok(markdown.length <= 65535);
    assert.match(outsideBlocks(markdown), /did not fit/);
    assert.doesNotMatch(outsideBlocks(markdown), /`/);
  }
  assert.match(huge.checks[0].output.summary, /WHAT: Too large/);
});

test('verdict text stays inside a fence and only a pull or issue of this repository is linked', async () => {
  const items = ['https://github.com/o/r/issues/3', 'https://github.com/o/other/pull/1', 'https://github.com/o/r/pull/1?x=@octocat', 'https://github.com/o/r/commit/abc'];
  const hostile = { what: 'Bad @octocat ```` <img src=x>', why: '[y](https://evil.test)', next: '```' };
  const failures = items.map((item) => ({ ...failure, ...hostile, item }));
  const { checks, comments } = await post(make({ failures, warnings: ['`````\n@octocat'], details: '<b>@octocat</b>', rerun: 'safe` @octocat' }));
  for (const markdown of [checks[0].output.summary, checks[0].output.text, comments[0].body.body]) assert.doesNotMatch(outsideBlocks(markdown), /@octocat|<img|<b>|evil|`|other|commit/);
  assert.deepEqual(outsideBlocks(checks[0].output.summary).match(/https:\S+/g), [items[0]]);
  assert.ok(checks[0].output.summary.includes(`\`\`\`\n${COMMAND}\n\`\`\``), 'the command stands in its own block');
  await assert.rejects(post(make(), {}, { ...trigger, judgeRunId: '9; id' }), /run id/);
});

test('another PR gets the comment only while it is open with the judged head', async () => {
  const eight = (changes) => ({ 'GET /repos/o/r/pulls/8': ok({ ...live, number: 8, ...changes }),
    'GET /repos/o/r/issues/8/comments?per_page=100': ok([]), 'POST /repos/o/r/issues/8/comments': { status: 201 } });
  assert.equal((await post(make({ pull: null, commentOn: [8] }), eight())).comments.length, 1);
  for (const changes of [{ state: 'closed' }, { head: { sha: OTHER } }]) {
    assert.equal((await post(make({ pull: null, commentOn: [8] }), eight(changes))).comments.length, 0);
    assert.deepEqual((await post(make({ commentOn: [7, 8] }), eight(changes))).comments.map(({ path }) => path), ['/repos/o/r/issues/7/comments']);
  }
});

test('a refusal of several PRs is not posted once all of them closed or moved, and stays when one cannot be read', async () => {
  const [closed, moved] = [{ state: 'closed' }, { head: { sha: OTHER } }];
  const reads = (seven, eight) => ({ 'GET /repos/o/r/pulls/7': ok({ ...live, ...seven }), 'GET /repos/o/r/pulls/8': eight && ok({ ...live, number: 8, ...eight }),
    'GET /repos/o/r/issues/8/comments?per_page=100': ok([]), 'POST /repos/o/r/issues/8/comments': { status: 201 } });
  const several = make({ pull: null, commentOn: [7, 8] });
  const { outcome, checks, comments } = await post(several, reads(closed, moved));
  assert.deepEqual([outcome.reason, checks, comments], ['pull-moved', [], []]);
  for (const eight of [{}, undefined]) assert.deepEqual(states((await post(several, reads(closed, eight))).checks), BOTH_FAILED);
  // The judge names five PRs at most, so a full list may leave out one that is still open here.
  assert.deepEqual(states((await post({ ...several, commentOn: [7, 8, 7, 8, 7] }, reads(closed, moved))).checks), BOTH_FAILED);
  const queued = await post(several, reads(closed, moved), { ...trigger, event: 'merge_group' });
  assert.deepEqual(states(queued.checks), [done('Gate', 'failure')]);
});

test('the command posts with the keeper token and logs each refusal as text and annotation', async () => {
  const env = { VERDICT: JSON.stringify(make()), GATE_MODE: 'active', KEEPER_TOKEN: 'k', GITHUB_REPOSITORY: 'o/r',
    GITHUB_EVENT_PATH: 'event.json', GITHUB_RUN_ID: '99', GITHUB_RUN_ATTEMPT: '1', GITHUB_SERVER_URL: 'https://github.com' };
  const readFile = async () => JSON.stringify({ workflow_run: { head_sha: HEAD, event: 'pull_request' } });
  let [log, failed] = ['', ''];
  const createClient = ({ token }) => (assert.equal(token, 'k'), createFixtureClient(routes({ 'POST /repos/o/r/issues/7/comments': { status: 403 } })));
  const code = await run({ env, readFile, createClient, stdout: (text) => { log += text; } });
  assert.equal(code, 1, 'a failed comment fails the job after the check is posted');
  assert.match(log, /^::stop-commands::(\S+)\n[\s\S]*WHAT: Too large[\s\S]*\n::\1::\n::error title=Gate size::WHAT: Too large\.%0A[\s\S]*posted: Gate [\s\S]*comment on #7: POST .*403/);
  const broken = { env, readFile, createClient: () => createFixtureClient(routes({ 'POST /repos/o/r/check-runs': { status: 422 } })), stdout: (text) => { failed += text; } };
  await assert.rejects(run(broken), /422/);
  assert.match(failed, /::error title=Gate size::WHAT: Too large/);
  const unclosed = { ...broken, env: { ...env, VERDICT: JSON.stringify(passing()) }, createClient: () => createFixtureClient(routes({ [checksAt(HEAD)]: { status: 403 } })) };
  assert.equal(await run(unclosed), 1);
  assert.match(failed, /WHAT: Gate could not close its older waiting checks .+\nWHY: .+\nNEXT: Run `node .+ gh run rerun 99`\. .*hourly sweep.*\n[^]*::error title=Gate waiting-unclosed::[^]*posted: nothing/);
  await assert.rejects(run({ env: { ...env, KEEPER_TOKEN: undefined, GITHUB_TOKEN: 'other' }, readFile }), /token is empty/);
});
