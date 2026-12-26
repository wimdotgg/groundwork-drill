import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { createClient } from '../lib/github.mjs';
import { addMarker } from '../lib/markdown.mjs';
import { compareStates, loadDesiredState } from '../lib/settings.mjs';
import { run } from './sweep.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const textOf = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const config = await loadConfig({ root: ROOT });
const { pulls: PULLS, answers } = JSON.parse(textOf('scripts/ci/fixtures/gate-sweep.json'));
const REPO = '/repos/wimdotgg/groundwork';
const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'wimdotgg/groundwork', GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '99',
  GITHUB_TOKEN: 'read', GITHUB_OUTPUT: 'output', GATE_MODE: 'shadow' };
const [MAIN, CHILD, LANDING, TWO] = ['a', 'b', 'c', 'd'].map((digit) => digit.repeat(40));
const EMPTY = /\/(timeline|events|comments|blocked_by|reviews)$|&state=closed$/;

/** GitHub over HTTP, below the real client, so that no request of any command can miss the record. */
function gitHub({ change = {}, routes = {} } = {}) {
  const pulls = PULLS.map((pull) => (pull.number === 7 ? { ...pull, ...change } : pull));
  const calls = [], jobs = { jobs: config.checks.required.map((name) => ({ name, status: 'completed', conclusion: 'success', html_url: null })) };
  const known = Object.assign({ 'actions/runs/1/jobs': jobs, 'actions/runs/2/jobs': jobs, 'pulls?state=open': pulls.filter((pull) => pull.state === 'open') }, ...answers, routes);
  for (const pull of pulls) Object.assign(known, { [`pulls/${pull.number}`]: pull, [`issues/${pull.number}`]: { ...pull, labels: [] } });
  const fetchImpl = async (url, { method, headers, body }) => {
    const path = decodeURIComponent(url.slice('https://api.github.com'.length)).replace(/([?&])per_page=100&?/, '$1').replace(/[?&]$/, '');
    calls.push({ method, path, token: headers.Authorization.slice('Bearer '.length), body: body && JSON.parse(body) });
    if (path === '/graphql') return Response.json({ data: { repository: { pullRequest: { isInMergeQueue: false } } } });
    if (method !== 'GET') return Response.json({}, { status: 201 });
    const found = known[path.slice(REPO.length + 1)] ?? (EMPTY.test(path) ? [] : null);
    return Response.json(found ?? { message: 'Not Found' }, { status: found ? 200 : 404 });
  };
  return { calls, fetchImpl, writes: () => calls.filter(({ method, path }) => method !== 'GET' && path !== '/graphql') };
}

async function start(name, world, extra) {
  let [log, output] = ['', ''];
  const code = await run(name, { env: { ...env, ...extra }, stdout: (text) => { log += text; }, appendFile: async (_file, text) => { output += text; },
    createClient: (options) => createClient({ ...options, fetchImpl: world.fetchImpl }),
    evaluators: { findCleanUpdates: async () => ({ from: [], stop: { commit: MAIN, reason: 'an ordinary commit' } }) } });
  assert.equal(code, 0);
  return { log, output: Object.fromEntries(output.trim().split('\n').map((line) => line.split(/=(.*)/s))) };
}

/** What the called workflow does for one head: post runs unless judge handed over "none". */
async function sweepHead(sha, world, { postWorld = world, GATE_MODE = 'shadow' } = {}) {
  const { verdict } = (await start('judge', world, { HEAD_SHA: sha, GATE_MODE })).output;
  if (verdict !== 'none') await start('post', postWorld, { HEAD_SHA: sha, GATE_MODE, VERDICT: verdict, GITHUB_TOKEN: undefined, KEEPER_TOKEN: 'keeper' });
  return verdict;
}

test('settings.json declares the keeper environment for main only, and GATE_MODE neither there nor as drift', async () => {
  const { settings, ...desired } = await loadDesiredState({ root: ROOT });
  assert.deepEqual(settings.environments.main, { repos: 'control', reviewers: [], prevent_self_review: false, can_admins_bypass: true,
    deployment_refs: [{ name: 'main', type: 'branch' }], secrets: ['KEEPER_APP_KEY'], variables: ['KEEPER_APP_CLIENT_ID'] });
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

test('an unset mode ends every command before any read, and an unknown mode or command is refused', async () => {
  const touched = () => assert.fail('touched');
  const input = { createClient: touched, readFile: touched, appendFile: touched, stdout: () => {} };
  for (const name of ['plan', 'judge', 'post']) {
    for (const GATE_MODE of [undefined, '']) assert.equal(await run(name, { ...input, env: { GATE_MODE } }), 0);
    const { status, stderr } = spawnSync(process.execPath, [`${ROOT}scripts/gate/sweep.mjs`, name], { encoding: 'utf8', env: { ...env, GATE_MODE: 'on' } });
    assert.deepEqual([status, /WHAT: GATE_MODE holds the unknown value `on`\nWHY: .+\nNEXT: .*shadow or active/.test(stderr)], [1, true], stderr);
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

test('the sweep starts hourly or by hand, on the default branch with a mode set, and shares the group of a judged event', () => {
  assert.deepEqual(entries(SWEEP, 'on:'), ['workflow_dispatch:']);
  const [plan, sweep] = ['  plan:', '  sweep:'].map((header) => below(SWEEP, header));
  assert.match(plan, /^ {4}if: github\.event_name == 'schedule' \|\| github\.ref_name == github\.event\.repository\.default_branch$/m);
  assert.deepEqual(entries(plan, '    permissions:'), ['contents: read', 'pull-requests: read']);
  assert.deepEqual(entries(plan, '        env:'), ['GITHUB_TOKEN: ${{ github.token }}', 'GATE_MODE: shadow']);
  assert.ok(plan.includes(below(GATE, '  judge:').match(/ {4}steps:\n[^]*?(?= {6}- id: judge)/)[0]), 'plan checks out and sets up as gate.yml does');
  assert.match(sweep, /^ {4}if: needs\.plan\.outputs\.heads != ''$/m);
  const judged = GATE.match(/^ {2}group: (.*)$/m)[1].replace(/\$\{\{ github\S+ \}\}/, 'SHA').replace(/\$\{\{ contains\(.*&& '(\w+)' \|\|.*\}\}/, '$1');
  assert.deepEqual(entries(sweep, '    concurrency:'), [`group: ${judged.replace('SHA', '${{ matrix.head.sha }}')}`, 'cancel-in-progress: false']);
  assert.deepEqual(entries(sweep, '    permissions:'), ['actions: read', 'contents: read', 'issues: read', 'pull-requests: write', 'checks: write']);
});

test('only post can use the keeper key: the caller passes that one secret by name', () => {
  // The drill has no keeper App: post writes with the token of its own job, and nothing names a secret or an environment.
  assert.doesNotMatch(SWEEP, /KEEPER|inherit|environment:|secrets/);
  assert.deepEqual(CALLED.match(/KEEPER.*|inherit.*|environment:.*|secrets.*/g), ['KEEPER_TOKEN: ${{ github.token }}']);
  assert.deepEqual(entries(below(CALLED, '  post:'), '    permissions:'), ['checks: write', 'contents: read', 'pull-requests: write']);
  assert.doesNotMatch(below(CALLED, '  judge:'), /KEEPER|secrets|environment:/);
  for (const text of [SWEEP, CALLED]) assert.match(text, /^permissions: \{\}$/m);
});

test('judge and post are those of gate.yml apart from the listed replacements, and no expression stands in a run', () => {
  const inputs = ['GATE_MODE: ${{ needs.mode.outputs.mode }}', 'GATE_MODE: ${{ inputs.mode }}\n          HEAD_SHA: ${{ inputs.head_sha }}'];
  const replacements = {
    '  judge:': [[/ {4}needs: mode\n {4}if: .*\n/, ''], inputs, ['gate/main.mjs', 'gate/sweep.mjs judge']],
    '  post:': [['needs: [mode, judge]', 'needs: judge'], [/if: >-\n.*\n.*/, "if: always() && needs.judge.outputs.verdict != 'none'"], inputs, ['gate/post.mjs', 'gate/sweep.mjs post'],
      // The drill's gate.yml is off and unedited, so the stand-in stands only in the called workflow.
      ['    environment: main\n', ''], ['      contents: read\n', '      checks: write\n      contents: read\n      pull-requests: write\n'],
      [/ {6}- id: keeper\n[^]*?(?= {6}- name: Post)/, ''], ['steps.keeper.outputs.token', 'github.token']],
  };
  const replaced = (header) => replacements[header].reduce((text, [from, to]) => text.replace(from, () => to), below(GATE, header));
  for (const header of Object.keys(replacements)) assert.equal(below(CALLED, header), replaced(header));
  assert.deepEqual(CALLED.split('\njobs:\n')[1].match(/^ {2}\w+:$/gm), Object.keys(replacements));
  const scripts = [...`${SWEEP}${CALLED}`.matchAll(/\brun: *(.*)$/gm)].map((match) => match[1]).join();
  assert.equal(scripts, 'node scripts/gate/sweep.mjs plan,node scripts/gate/sweep.mjs judge,node scripts/gate/sweep.mjs post');
});
