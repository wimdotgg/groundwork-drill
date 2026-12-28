import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { createClient } from '../lib/github.mjs';
import { addMarker } from '../lib/markdown.mjs';
import { compareStates, loadDesiredState } from '../lib/settings.mjs';
import { NEW_HEAD_STEP } from './guidance.mjs';
import { run } from './sweep.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const textOf = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const shipped = await loadConfig({ root: ROOT });
// A project has no required checks in its config until it switches Gate on.
const config = shipped.checks.required.length > 0 ? shipped : { ...shipped, checks: { required: ['scripts'] } };
const { pulls: PULLS, answers } = JSON.parse(textOf('scripts/ci/fixtures/gate-sweep.json'));
const REPO = '/repos/wimdotgg/groundwork';
const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'wimdotgg/groundwork', GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '99', GITHUB_RUN_ATTEMPT: '1',
  GITHUB_TOKEN: 'read', GITHUB_OUTPUT: 'output', GATE_MODE: 'shadow' };
const [MAIN, CHILD, LANDING, TWO] = ['a', 'b', 'c', 'd'].map((digit) => digit.repeat(40));
const NAMES = ['Gate (shadow)', 'Gate', 'Gate (epic)'];
const STORED = /^commits\/(\w+)\/check-runs\?filter=all$/;
/** One check of the keeper. */
const check = (sha, name, change = {}) => ({ id: 1, name, status: 'completed', head_sha: sha, app: { slug: config.apps.release },
  output: { title: 'passed', summary: 'text' }, ...change });
const WAITING = { output: { title: 'waiting for project checks', summary: 'text' } };
const PENDING = [MAIN, CHILD, LANDING, TWO].flatMap((sha) => NAMES.map((name) => check(sha, name, WAITING)));
const EMPTY = /\/(timeline|events|comments|blocked_by|reviews)$|&state=closed$/;

/** GitHub over HTTP, with the checks that a sweep posts, below the real client, so that no request of any command can miss the record. */
function gitHub({ change = {}, routes = {}, checks: before = PENDING, lastEditedAt = null } = {}) {
  const pulls = PULLS.map((pull) => (pull.number === 7 ? { ...pull, ...change } : pull));
  const checks = [...before], calls = [], jobs = { jobs: config.checks.required.map((name) => ({ name, status: 'completed', conclusion: 'success', html_url: null })) };
  const known = Object.assign({ 'actions/runs/1/jobs': jobs, 'actions/runs/2/jobs': jobs, 'pulls?state=open': pulls.filter((pull) => pull.state === 'open') }, ...answers);
  for (const pull of pulls) Object.assign(known, { [`pulls/${pull.number}`]: pull, [`issues/${pull.number}`]: { ...pull, labels: [] } });
  Object.assign(known, routes);
  const fetchImpl = async (url, { method, headers, body }) => {
    const path = decodeURIComponent(url.slice('https://api.github.com'.length)).replace(/([?&])per_page=100&?/, '$1').replace(/[?&]$/, '');
    calls.push({ method, path, token: headers.Authorization.slice('Bearer '.length), body: body && JSON.parse(body) });
    if (path === '/graphql') return Response.json({ data: { repository: { pullRequest: { isInMergeQueue: false, lastEditedAt } } } });
    if (path.endsWith('/check-runs')) checks.push({ ...JSON.parse(body), id: 1000 + checks.length, app: { slug: config.apps.release } });
    const edited = method === 'PATCH' && checks.find(({ id }) => path.endsWith(`/check-runs/${id}`));
    if (edited) Object.assign(edited, JSON.parse(body));
    if (method !== 'GET') return Response.json({}, { status: 201 });
    const name = path.slice(REPO.length + 1), stored = STORED.exec(name);
    const answer = stored && !(name in known) ? { check_runs: checks.filter((run) => run.head_sha === stored[1]) } : known[name];
    const found = (typeof answer === 'function' ? answer() : answer) ?? (EMPTY.test(path) ? [] : null);
    return Response.json(found ?? { message: 'Not Found' }, { status: found ? 200 : 404 });
  };
  return { calls, fetchImpl, writes: () => calls.filter(({ method, path }) => method !== 'GET' && path !== '/graphql') };
}

async function start(name, world, extra) {
  let [log, output] = ['', ''];
  const code = await run(name, { config, env: { ...env, ...extra }, stdout: (text) => { log += text; }, appendFile: async (_file, text) => { output += text; },
    createClient: (options) => createClient({ ...options, fetchImpl: world.fetchImpl }),
    evaluators: { findCleanUpdates: async () => ({ from: [], stop: { commit: MAIN, reason: 'an ordinary commit' } }) } });
  assert.equal(code, 0);
  return { log, output: Object.fromEntries(output.trim().split('\n').map((line) => line.split(/=(.*)/s))) };
}

/** What the called workflow does for one head: post runs unless judge handed over "none". */
async function sweepHead(sha, world, { postWorld = world, GATE_MODE = 'shadow' } = {}) {
  const { verdict } = (await start('judge', world, { HEAD_SHA: sha, GATE_MODE })).output;
  if (verdict !== 'none') await start('post', postWorld, { HEAD_SHA: sha, GATE_MODE, VERDICT: verdict, GITHUB_TOKEN: undefined, KEEPER_TOKEN: 'keeper' });
  assertOnlyObserves([world, postWorld]);
  return verdict;
}

function assertOnlyObserves(worlds) {
  for (const { calls, writes } of worlds) {
    for (const { method, path, token } of writes()) assert.match(`${token}: ${method} ${path}`, /^keeper: (POST \S+\/check-runs|PATCH \S+\/check-runs\/\d+|POST \S+\/issues\/\d+\/comments|PATCH \S+\/issues\/comments\/\d+)$/);
    for (const { body } of calls.filter(({ path }) => path === '/graphql')) assert.match(body.query, /^query\((?!.*mutation)/s);
  }
}

const KEEPER_ENVIRONMENT = { repos: 'all', reviewers: [], prevent_self_review: false, can_admins_bypass: true,
  deployment_refs: [{ name: 'main', type: 'branch' }], secrets: ['KEEPER_APP_KEY'], variables: ['KEEPER_APP_CLIENT_ID'] };

test('settings.json declares the keeper environment for main only, and GATE_MODE neither there nor as drift', async () => {
  const { settings, ...desired } = await loadDesiredState({ root: ROOT });
  // An updated project declares it only when it switches Gate on.
  const isProject = existsSync(new URL('../../.github/groundwork/kit-version.txt', import.meta.url));
  assert.deepEqual(settings.environments.main ?? (isProject ? KEEPER_ENVIRONMENT : undefined), KEEPER_ENVIRONMENT);
  const rows = compareStates({ settings, ...desired }, { variables: { readable: true, value: [{ name: 'GATE_MODE', value: 'shadow' }] } },
    { repoKind: 'control', config, signals: { kitInstalled: true } });
  assert.deepEqual([rows.some(({ section }) => section === 'variables'), /GATE_MODE/.test(JSON.stringify([settings, rows]))], [true, false]);
});

test('plan lists each head of a PR to main or an Epic once, names what it skips, and fails on an unreadable base', async () => {
  const { log, output } = await start('plan', gitHub());
  assert.deepEqual(JSON.parse(output.heads), [{ sha: MAIN, pulls: [7] }, { sha: CHILD, pulls: [11] }, { sha: LANDING, pulls: [9] }, { sha: TWO, pulls: [12, 13] }]);
  assert.deepEqual([output.mode, /^Skipped.*: #14$/m.test(log), log.includes('::warning::')], ['shadow', true, false]);
  assert.deepEqual((await start('plan', gitHub({ routes: { 'pulls?state=open': [] } }))).output, { mode: 'shadow' });
  await assert.rejects(start('plan', gitHub({ change: { base: {} } })), /no base for #7/);
});

test('a flood of fork PRs is cut at the 256 heads of one matrix, never pushes out a branch of this repository, and is named', async () => {
  const fork = (_, index) => ({ ...PULLS[0], number: 1000 + index, head: { sha: String(index).padStart(40, '0'), repo: index ? { full_name: 'stranger/groundwork' } : null } });
  const { log, output } = await start('plan', gitHub({ routes: { 'pulls?state=open': [...Array.from({ length: 300 }, fork), ...PULLS] } }));
  const shas = JSON.parse(output.heads).map(({ sha }) => sha);
  assert.deepEqual([shas.length, ...shas.slice(0, 5)], [256, MAIN, CHILD, LANDING, TWO, '0'.repeat(40)]);
  assert.match(log, /^::warning::48 heads .*event judgements still run/m);
});

test('a good PR to main and a good child of an Epic pass, in active mode under the name of their base', async () => {
  const shadow = ['shadow', 'Gate (shadow)', 'neutral'];
  for (const [sha, GATE_MODE, ...expected] of [[MAIN, ...shadow], [CHILD, ...shadow], [MAIN, 'active', 'Gate', 'success'], [CHILD, 'active', 'Gate (epic)', 'success']]) {
    const world = gitHub();
    const { result, failures } = JSON.parse(await sweepHead(sha, world, { GATE_MODE }));
    assert.deepEqual([result, failures], ['pass', []]);
    assert.deepEqual(world.writes().map(({ body }) => [body.name, body.conclusion, body.head_sha]), [[...expected, sha]]);
  }
});

test('a closed PR and a head that moved before or after the judgement get no write', async () => {
  for (const change of [{ state: 'closed' }, { head: { ...PULLS[0].head, sha: 'e'.repeat(40) } }]) {
    const early = [gitHub({ change }), gitHub({ change, routes: { 'pulls?state=open': PULLS } })];
    for (const world of early) assert.deepEqual([await sweepHead(MAIN, world), world.writes()], ['none', []]);
    const [world, postWorld] = [gitHub(), gitHub({ change })];
    assert.notEqual(await sweepHead(MAIN, world, { postWorld }), 'none');
    assert.deepEqual([postWorld.calls.length > 0, ...world.writes(), ...postWorld.writes()], [true]);
  }
});

test('a whole shadow sweep writes only neutral shadow checks and the one keeper comment', async () => {
  const world = gitHub({ routes: { 'issues/12/comments': [{ id: 900, user: { login: 'wimdotgg-release[bot]' }, body: addMarker('old', 'gate') }] } });
  for (const { sha } of JSON.parse((await start('plan', world)).output.heads)) await sweepHead(sha, world);
  const check = `keeper: POST ${REPO}/check-runs`;
  assert.deepEqual(world.writes().map(({ method, path, token }) => `${token}: ${method} ${path}`), [check, check, check, `keeper: POST ${REPO}/issues/9/comments`,
    check, `keeper: PATCH ${REPO}/issues/comments/900`, `keeper: POST ${REPO}/issues/13/comments`]);
  for (const { query } of world.calls.filter(({ path }) => path === '/graphql').map(({ body }) => body)) assert.match(query, /^query\((?!.*mutation)/s);
  const checks = world.writes().map(({ body }) => body).filter((body) => 'conclusion' in body);
  for (const { output, head_sha: _sha, ...rest } of checks) {
    assert.deepEqual(rest, { name: 'Gate (shadow)', status: 'completed', conclusion: 'neutral', details_url: 'https://github.com/wimdotgg/groundwork/actions/runs/99' });
    if (output.title === 'refused') assert.match(output.summary, /WHAT: .+\nWHY: .+\nNEXT: .+/);
  }
  assert.deepEqual(checks.map((body) => [body.head_sha, body.output.title]), [[MAIN, 'passed'], [CHILD, 'passed'], [LANDING, 'refused'], [TWO, 'refused']]);
});

const SIGNAL_PATH = '.github/workflows/gate-signal.yml';
const runsAt = (sha) => `actions/runs?event=pull_request&head_sha=${sha}`;
const signalRun = (change = {}) => ({ id: 60, event: 'pull_request', head_sha: MAIN, path: SIGNAL_PATH, status: 'completed', conclusion: 'success',
  html_url: 'https://github.com/wimdotgg/groundwork/actions/runs/60', updated_at: '2026-01-03T00:00:00Z', ...change });
const withRuns = (...runs) => ({ [runsAt(MAIN)]: { workflow_runs: runs } });
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const W = 'node scripts/agent/token.mjs exec --';
const LOST = `Run \`${W} gh pr close 7 && ${W} gh pr reopen 7\` to start a new event.`;
const RERUN = `Run \`${W} gh run rerun 60\`.`;
const RESTORE = `Restore \`${SIGNAL_PATH}\` from the base \`main\` and push it. ${NEW_HEAD_STEP}`;
const UNREAD_NEXT = 'Re-run Gate with the command it prints under its result, or re-run the gate-signal job from the Checks tab of this PR.';
const MERGE = `Merge the base \`main\` into the branch of this PR, resolve the conflicts and push it. ${NEW_HEAD_STEP}`;

test('a head without a result gets one failing keeper check that names what is missing, never a pass', async () => {
  const shadow = ['Gate (shadow)', 'neutral'];
  for (const [sha, number, GATE_MODE, ...expected] of [[MAIN, 7, 'shadow', ...shadow], [CHILD, 11, 'shadow', ...shadow], [MAIN, 7, 'active', 'Gate', 'failure'], [CHILD, 11, 'active', 'Gate (epic)', 'failure']]) {
    const world = gitHub({ checks: [] });
    const { result, failures: [failure, ...others] } = JSON.parse(await sweepHead(sha, world, { GATE_MODE }));
    assert.deepEqual([result, others, failure], ['fail', [], { kind: 'signal-lost', what: `Commit ${sha} has no Gate result and no run of the gate-signal workflow.`,
      why: 'A missing result is not permission to merge.', next: LOST.replaceAll(' 7', ` ${number}`), item: `https://github.com/wimdotgg/groundwork/pull/${number}` }]);
    const [posted, comment, ...rest] = world.writes();
    assert.deepEqual([posted.token, posted.body.name, posted.body.conclusion, posted.body.head_sha, posted.body.output.title], ['keeper', ...expected, sha, 'refused']);
    assert.deepEqual([comment.path, rest], [`${REPO}/issues/${number}/comments`, []]);
    for (const text of [posted.body.output.summary, comment.body.body]) assert.ok(text.includes(`WHAT: ${failure.what}\nWHY: ${failure.why}\nNEXT: ${failure.next}\n`), text);
  }
});

test('each cause of a missing result has its own next step, and a judgement that can still come is left alone', async () => {
  const files = (file) => ({ ...withRuns(), 'pulls/7/files': [{ filename: 'docs/a.md', ...file }] });
  const mergeable = [null, false];
  const slow = () => ({ ...PULLS[0], mergeable: mergeable.shift() });
  const approve = `Ask the owner to open ${signalRun().html_url}, read the workflow changes of this PR and approve the workflows to run.`;
  // The merge commit of a PR; the answer is what GitHub gives for the signal file there, 404 without one.
  const merged = (answer, change) => ({ change: { created_at: minutesAgo(31), merge_commit_sha: '7'.repeat(40), ...change },
    routes: { ...withRuns(), [`contents/${SIGNAL_PATH}?ref=${'7'.repeat(40)}`]: answer } });
  const rows = [
    ['merge commit without the signal, at once', merged(null, { created_at: minutesAgo(1) }), 'signal-outdated', `Run \`${W} gh pr update-branch 7\`.`],
    ['Dependabot PR without the signal', merged(null, { user: { login: 'dependabot[bot]' } }), 'signal-outdated', `Ask the owner to comment \`@dependabot rebase\` on this PR. ${NEW_HEAD_STEP}`],
    ['merge commit with the signal', merged({ type: 'file' }), 'signal-lost', LOST], ['no merge commit', merged(null, { merge_commit_sha: null }), 'signal-lost', LOST],
    ['unread merge commit', merged(() => { throw new Error('down'); }), 'result-unread', UNREAD_NEXT],
    ['queued signal', { routes: withRuns(signalRun({ status: 'queued', conclusion: null })) }],
    ['running signal, after a finished one', { routes: withRuns(signalRun(), signalRun({ id: 61, status: 'in_progress', conclusion: null })) }],
    ['fork waits for approval', { routes: withRuns(signalRun({ conclusion: 'action_required', updated_at: minutesAgo(1) })) }, 'signal-unapproved', approve],
    ['crashed judge', { routes: withRuns(signalRun({ path: `${SIGNAL_PATH}@main`, updated_at: minutesAgo(31) })) }, 'result-missing', RERUN],
    ['judge within the grace time', { routes: withRuns(signalRun({ updated_at: minutesAgo(29) })) }],
    ['conflicted PR', { change: { mergeable: false }, routes: withRuns() }, 'signal-conflict', MERGE],
    ['conflict GitHub had not computed yet', { routes: { ...withRuns(), 'pulls/7': slow } }, 'signal-conflict', MERGE],
    ['removed signal', { routes: files({ filename: SIGNAL_PATH }) }, 'signal-removed', RESTORE],
    ['renamed signal', { routes: files({ previous_filename: SIGNAL_PATH }) }, 'signal-removed', RESTORE],
    ['lost event', { change: { created_at: minutesAgo(31) }, routes: withRuns() }, 'signal-lost', LOST],
    ['new PR within the grace time', { change: { created_at: minutesAgo(29) }, routes: withRuns() }],
    ['body edited within the grace time', { routes: withRuns(), lastEditedAt: minutesAgo(29) }],
    ['label within the grace time', { routes: { ...withRuns(), 'issues/7/timeline': [{ event: 'labeled', created_at: minutesAgo(29) }] } }],
    ['review within the grace time', { routes: { ...withRuns(), 'issues/7/timeline': [{ event: 'reviewed', submitted_at: minutesAgo(29) }] } }],
    ['unread event time', { routes: { ...withRuns(), 'issues/7/timeline': [{ event: 'renamed' }] } }, 'result-unread', UNREAD_NEXT],
    ['result of another App', { routes: withRuns(), checks: [check(MAIN, 'Gate (shadow)', { app: { slug: 'stranger' } })] }, 'signal-lost', LOST],
  ];
  for (const [name, options, ...expected] of rows) {
    const world = gitHub({ checks: [], ...options });
    const verdict = await sweepHead(MAIN, world);
    const found = verdict === 'none' ? [] : JSON.parse(verdict).failures.flatMap(({ kind, next }) => [kind, next]);
    assert.deepEqual([found, world.writes().length], [expected, expected.length], name);
  }
});

test('a result under the name of the other mode shows that signal and judge work, so the PR is judged', async () => {
  for (const [sha, GATE_MODE, posted, name] of [[MAIN, 'active', 'Gate (shadow)', 'Gate'], [CHILD, 'active', 'Gate (shadow)', 'Gate (epic)'], [MAIN, 'shadow', 'Gate', 'Gate (shadow)']]) {
    for (const [checks, result] of [[[check(sha, posted)], 'pass'], [[], 'fail'], [[check(sha, posted, { app: { slug: 'stranger' } })], 'fail']]) {
      const world = gitHub({ checks });
      assert.equal(JSON.parse(await sweepHead(sha, world, { GATE_MODE })).result, result);
      assert.equal(world.writes()[0].body.name, name);
    }
  }
});

const kindsOf = (verdict) => (verdict === 'none' ? [] : JSON.parse(verdict).failures.map(({ kind }) => kind));

test('every sweep judges again and writes only a verdict that differs from the posted one', async () => {
  const jobs = (change) => ({ 'actions/runs/1/jobs': { jobs: config.checks.required.map((name) => ({ name, status: 'completed', conclusion: 'success', html_url: null, ...change })) } });
  const result = (change) => ({ checks: [check(MAIN, 'Gate (shadow)', change)] });
  const refused = (what) => result({ output: { title: 'refused', summary: `WHAT: ${what}\nWHY: x` } });
  const rows = [
    ['the same pass', {}, 'none'],
    ['odd check of another App', { checks: [...result().checks, check(MAIN, 'Gate (shadow)', { id: 2, app: { slug: 'stranger' }, output: { title: '', summary: '' } })] }, 'none'],
    ['deleted project runs', { routes: withRuns() }, 'fail', 'check-missing'],
    ['title change', { change: { title: 'tidy' } }, 'fail'], ['body edit', { change: { body: 'Closes #5' } }, 'fail'],
    ['dismissed review', { routes: { 'pulls/7/reviews': [] } }, 'fail'], ['later ci run', { routes: jobs({ conclusion: 'failure' }) }, 'fail'],
    ['running ci', { routes: jobs({ status: 'in_progress', conclusion: null }) }, 'pending', 'check-pending'],
    ['label after a refusal', { ...refused('old'), routes: { 'issues/7/timeline': [{ event: 'labeled', created_at: '2026-01-05T00:00:00Z' }] } }, 'pass'],
    ['cancelled judgement', refused('Judge run 50 gave no usable verdict for this commit'), 'pass'],
    ['other refusal', { ...refused('old'), routes: withRuns() }, 'fail', 'check-missing'],
    ['finished ci', result(WAITING), 'pass'], ['no title', result({ output: { title: null, summary: null } }), 'pass'],
  ];
  for (const [name, options, expected, kind] of rows) {
    const world = gitHub({ ...result(), ...options });
    const verdict = await sweepHead(MAIN, world);
    assert.equal(verdict === 'none' ? verdict : JSON.parse(verdict).result, expected, name);
    if (kind) assert.ok(kindsOf(verdict).includes(kind), name);
    const written = world.writes().length;
    assert.deepEqual([written > 0, await sweepHead(MAIN, world), world.writes().length], [expected !== 'none', 'none', written], name);
  }
  for (const options of [{ routes: { [`commits/${MAIN}/check-runs?filter=all`]: null } }, result({ output: { title: '', summary: 'text' } })]) {
    assert.deepEqual(kindsOf(await sweepHead(MAIN, gitHub(options))), ['result-unread']);
  }
});

test('a waiting check left beside a newer final result is closed once, and an unchanged waiting result is not posted again', async () => {
  const jobs = { jobs: config.checks.required.map((name) => ({ name, status: 'in_progress', conclusion: null, html_url: null })) };
  const closing = [['PATCH', 'success'], ['POST', 'success']];
  for (const [sha, name] of [[MAIN, 'Gate'], [CHILD, 'Gate (epic)']]) {
    const [waiting, passed] = [{ ...WAITING, status: 'in_progress' }, { id: 2 }].map((change) => check(sha, name, change));
    const refused = { ...passed, output: { title: 'refused', summary: 'WHAT: old\nWHY: x' } };
    for (const [checks, writes, routes] of [[[waiting, passed], closing], [[waiting, refused], closing], [[waiting], closing],
      [[passed], [['POST', undefined]], { 'actions/runs/1/jobs': jobs, 'actions/runs/2/jobs': jobs }]]) {
      const world = gitHub({ checks: structuredClone(checks), routes });
      const verdicts = [await sweepHead(sha, world, { GATE_MODE: 'active' }), await sweepHead(sha, world, { GATE_MODE: 'active' })];
      assert.deepEqual([JSON.parse(verdicts[0]).result, verdicts[1]], [routes ? 'pending' : 'pass', 'none']);
      assert.deepEqual(world.writes().map(({ method, body }) => [method, body.conclusion]), writes);
    }
  }
});

test('a missing refusal follows its cause and is never judged away, whatever changes on the PR or in the mode', async () => {
  let [runs, timeline] = [[], []];
  const world = gitHub({ checks: [], routes: { [runsAt(MAIN)]: () => runs && { workflow_runs: runs }, 'issues/7/timeline': () => timeline } });
  const sweep = async (GATE_MODE) => kindsOf(await sweepHead(MAIN, world, { GATE_MODE }));
  assert.deepEqual([await sweep(), await sweep()], [['signal-lost'], []]);
  timeline = ['labeled', 'renamed'].map((event) => ({ event, created_at: '2026-01-05T00:00:00Z' }));
  assert.deepEqual(await sweep(), []);
  runs = [signalRun({ status: 'queued', conclusion: null })];
  assert.deepEqual(await sweep(), []);
  runs = null;
  assert.deepEqual([await sweep(), await sweep()], [['result-unread'], []]);
  runs = [signalRun()];
  assert.deepEqual([await sweep(), await sweep()], [['result-missing'], []]);
  assert.deepEqual([await sweep('active'), await sweep('active')], [['result-missing'], []]);
  assert.deepEqual(world.writes().filter(({ body }) => body.name).map(({ body }) => body.name), ['Gate (shadow)', 'Gate (shadow)', 'Gate (shadow)', 'Gate']);
});

test('an unset mode ends every command before any read, and an unknown mode or command is refused', async () => {
  const touched = () => assert.fail('touched');
  const input = { createClient: touched, readFile: touched, appendFile: touched, stdout: () => {} };
  for (const name of ['plan', 'judge', 'post']) {
    for (const GATE_MODE of [undefined, '']) assert.equal(await run(name, { ...input, env: { GATE_MODE } }), 0);
    const { status, stderr } = spawnSync(process.execPath, [`${ROOT}scripts/gate/sweep.mjs`, name], { encoding: 'utf8', env: { ...env, GATE_MODE: 'on' } });
    assert.deepEqual([status, /WHAT: `GATE_MODE` holds the unknown value `on`\.\nWHY: .+\nNEXT: .*`shadow` or `active`/.test(stderr)], [1, true], stderr);
  }
  await assert.rejects(run('merge', { env }), /one of plan, judge, post/);
});

const [GATE, SWEEP, CALLED] = ['gate', 'gate-sweep', 'gate-sweep-pr'].map((name) => textOf(`.github/workflows/${name}.yml`));
/** The lines below a header, down to the first line that is not indented deeper. */
function below(text, header) {
  const lines = text.split(`\n${header}\n`)[1].split('\n');
  return lines.slice(0, lines.findIndex((line) => line.search(/\S/) <= header.search(/\S/))).join('\n');
}
const entries = (text, header) => below(text, header).split('\n').map((line) => line.trim());

test('the sweep starts hourly, by hand or after a run of Gate, on the default branch with a mode set, and shares the group of a judged event', () => {
  const triggers = entries(SWEEP, 'on:').filter((line) => !line.startsWith('#')).map((line) => line.split(' #')[0]);
  assert.deepEqual(triggers, ['schedule:', "- cron: '2,17,32,47 * * * *'", 'workflow_dispatch:', 'workflow_run:', 'workflows: [gate]', 'types: [completed]']);
  const [plan, sweep] = ['  plan:', '  sweep:'].map((header) => below(SWEEP, header));
  assert.match(plan, /^ {4}if: vars\.GATE_MODE != '' && \(github\.event_name == 'schedule' \|\| github\.ref_name == github\.event\.repository\.default_branch\)$/m);
  assert.deepEqual(entries(plan, '    permissions:'), ['contents: read', 'pull-requests: read']);
  assert.ok(plan.includes(below(GATE, '  judge:').match(/ {4}steps:\n[^]*?(?= {6}- id: judge)/)[0]), 'plan checks out and sets up as gate.yml does');
  assert.match(sweep, /^ {4}if: needs\.plan\.outputs\.heads != '' && github\.event_name != 'workflow_run'$/m);
  const judged = GATE.match(/^ {2}group: (.*)$/m)[1].replace(/\$\{\{ github\S+ \}\}/, 'SHA').replace(/\$\{\{ contains\(.*&& '(\w+)' \|\|.*\}\}/, '$1');
  assert.deepEqual(entries(sweep, '    concurrency:'), [`group: ${judged.replace('SHA', '${{ matrix.head.sha }}')}`, 'cancel-in-progress: false']);
  assert.deepEqual(entries(sweep, '    permissions:'), [...new Set(['  judge:', '  post:'].flatMap((job) => entries(below(CALLED, job), '    permissions:')))]);
});

test('of plan and sweep only post can use the keeper key: the caller passes that one secret by name', () => {
  const passed = 'KEEPER_APP_KEY: ${{ secrets.KEEPER_APP_KEY }}';
  assert.deepEqual(entries(SWEEP, '    secrets:'), [passed]);
  for (const job of ['  plan:', '  sweep:']) assert.doesNotMatch(below(SWEEP, job).replace(passed, ''), /KEEPER|inherit|environment:|secrets\./);
  assert.deepEqual(entries(CALLED, '    secrets:'), ['KEEPER_APP_KEY: { required: true }']);
  assert.doesNotMatch(below(CALLED, '  judge:'), /KEEPER|secrets|environment:/);
  for (const text of [SWEEP, CALLED]) assert.match(text, /^permissions: \{\}$/m);
});

test('judge and post are those of gate.yml apart from the listed replacements, and no expression stands in a run', () => {
  const inputs = ['GATE_MODE: ${{ needs.mode.outputs.mode }}', 'GATE_MODE: ${{ inputs.mode }}\n          HEAD_SHA: ${{ inputs.head_sha }}'];
  const replacements = {
    '  judge:': [['actions: read\n', 'actions: read\n      checks: read\n'], [/ {4}needs: mode\n {4}if: .*\n/, ''], inputs, ['gate/main.mjs', 'gate/sweep.mjs judge']],
    '  post:': [['needs: [mode, judge]', 'needs: judge'], [/if: >-\n.*\n.*/, "if: always() && needs.judge.outputs.verdict != 'none'"], inputs, ['gate/post.mjs', 'gate/sweep.mjs post']],
  };
  const replaced = (header) => replacements[header].reduce((text, [from, to]) => text.replace(from, () => to), below(GATE, header));
  for (const header of Object.keys(replacements)) assert.equal(below(CALLED, header), replaced(header));
  assert.deepEqual(CALLED.split('\njobs:\n')[1].match(/^ {2}\w+:$/gm), Object.keys(replacements));
  const scripts = [...`${SWEEP}${CALLED}`.matchAll(/\brun: *(.*)$/gm)].map((match) => match[1]).join();
  assert.equal(scripts, ['sweep.mjs plan', 'sweep.mjs drift', 'lanes.mjs choose', 'lanes.mjs act', 'sweep.mjs judge', 'sweep.mjs post'].map((command) => `node scripts/gate/${command}`).join());
});
