import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { createFixtureClient } from '../lib/github.mjs';
import { assertVoice } from './assert-voice.mjs';
import { judge, parseMode, run } from './main.mjs';
import { readVerdict, textHash } from './post.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const config = await loadConfig({ root: ROOT });
const REPO = 'wimdotgg/groundwork';
const [HEAD, OTHER, BASE] = ['a', 'b', 'c'].map((digit) => digit.repeat(40));
const env = { GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '99', GITHUB_RUN_ATTEMPT: '1' };
const GROUP = { head_sha: OTHER, event: 'merge_group', head_branch: `gh-readonly-queue/main/pr-7-${BASE}` };

const ok = (data) => ({ status: 200, data });
const [OPEN, PULL] = [`GET /repos/${REPO}/pulls?state=open&per_page=100`, `GET /repos/${REPO}/pulls/7`];
const livePull = (changes) => ({ number: 7, state: 'open', title: 'chore: tidy notes', body: 'Closes #5', draft: false,
  base: { ref: 'main', sha: BASE }, head: { sha: HEAD, ref: 'issue/5' }, ...changes });
const prRoutes = (changes) => ({ [OPEN]: ok([livePull()]), [PULL]: ok(livePull()), ...changes });
const pull = { number: 7, url: `https://github.com/${REPO}/pull/7`, headSha: HEAD, baseRef: 'main', draft: false, textHash: textHash(livePull()) };
const passing = { pull, commentOn: [7], result: 'pass', failures: [], warnings: [], details: 'all good' };
const refusal = (what) => ({ kind: 'many', what, why: 'w', next: 'n', item: pull.url });
const signal = (changes) => ({ workflow_run: { head_sha: HEAD, event: 'pull_request', head_branch: 'issue/5', ...changes } });
const inputFor = (routes, trigger) => ({ payload: signal(trigger), mode: 'active', env, client: createFixtureClient(routes), config, root: ROOT });

async function judged(routes, { trigger, judgement = passing, subjects = [] } = {}) {
  const judgePull = async (_context, subject) => {
    subjects.push(subject);
    return judgement;
  };
  const outcome = await judge(inputFor(routes, trigger), { judgePull });
  if (judgement === passing) outcome.verdict?.failures.forEach(assertVoice);
  if (outcome.verdict) assert.ok(readVerdict(JSON.stringify(outcome.verdict), { mode: 'active' }), JSON.stringify(outcome.verdict));
  return outcome;
}
const kinds = ({ verdict }) => verdict.failures.map((failure) => failure.kind);

test('the command exits before any read when Gate is off, and refuses an unknown mode by naming both', async () => {
  assert.deepEqual([undefined, '', 'shadow', 'active'].map(parseMode), ['off', 'off', 'shadow', 'active']);
  for (const value of ['off', 'Active', 'on']) assert.throws(() => parseMode(value), /WHAT:.*WHY:.*NEXT:.*`shadow` or `active`/);
  const folder = await mkdtemp(path.join(os.tmpdir(), 'gate-main-'));
  const [event, output] = [path.join(folder, 'event.json'), path.join(folder, 'output')];
  await writeFile(event, JSON.stringify(signal({ event: 'push' })));
  const start = (extra) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/gate/main.mjs')], { encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env, GITHUB_ACTIONS: 'true', GITHUB_TOKEN: 'read', GITHUB_OUTPUT: output, ...extra } });
  assert.equal(start({}).status, 0);
  const unknown = start({ GATE_MODE: 'on' });
  assert.deepEqual([unknown.status, /`shadow` or `active`/.test(unknown.stderr)], [1, true]);
  for (const GATE_MODE of ['shadow', 'active']) assert.equal(start({ GATE_MODE, GITHUB_EVENT_PATH: event }).status, 0);
  assert.equal(await readFile(output, 'utf8'), 'verdict=none\nverdict=none\n');
  await rm(folder, { recursive: true });
});

test('the verdict names the mode, the judged commit and what the judge found, for a PR and a merge group', async () => {
  const subjects = [];
  const { verdict } = await judged(prRoutes(), { subjects });
  assert.deepEqual(verdict, { version: 1, attempt: '1', mode: 'active', headSha: HEAD, result: 'pass', pull, commentOn: [7], failures: [], moreFailures: 0,
    warnings: [], details: 'all good' });
  const group = (await judged(prRoutes(), { trigger: GROUP, subjects })).verdict;
  assert.deepEqual([group.headSha, group.pull.headSha], [OTHER, HEAD]);
  assert.deepEqual(subjects, [{ live: livePull(), openPulls: [livePull()] }, { live: livePull(), queuedBase: 'main' }]);
});

test('the result of the judge is handed on as it is', async () => {
  for (const result of ['pass', 'pending', 'fail', 'anything']) {
    const judgement = { ...passing, result, failures: [refusal('x')] };
    const { verdict } = await judge(inputFor(prRoutes()), { judgePull: async () => judgement });
    assert.equal(verdict.result, result);
  }
});

test('an event Gate does not judge, a closed PR and a moved head end without a verdict, and a bad payload fails', async () => {
  const closed = prRoutes({ [PULL]: ok(livePull({ state: 'closed' })) });
  const cases = [
    [prRoutes(), { trigger: { event: 'push' } }], [prRoutes(), { trigger: { head_sha: OTHER } }], [closed],
    [prRoutes({ [PULL]: ok(livePull({ head: { sha: OTHER, ref: 'issue/5' } })) })], [closed, { trigger: GROUP }],
  ];
  for (const [routes, options] of cases) assert.deepEqual(Object.keys(await judged(routes, options)), ['none']);
  for (const trigger of [{ head_sha: 'main' }, { event: undefined }, { head_branch: 7 }]) await assert.rejects(judged({}, { trigger }), /malformed/);
});

test('several open PRs on one head and a merge group of the wrong name are refused', async () => {
  const two = await judged(prRoutes({ [OPEN]: ok([livePull(), livePull({ number: 12 })]) }));
  assert.deepEqual([two.verdict.result, two.verdict.pull, two.verdict.commentOn, kinds(two)], ['fail', null, [7, 12], ['pull-several']]);
  assert.match(two.verdict.failures[0].what, /#7, #12/);
  assert.match(two.verdict.failures[0].next, /^Close all but one of these PRs, then close and reopen the one that stays/);
  // post.mjs accepts five PRs to comment on, so a longer list is cut and the refusal still names each.
  const many = await judged(prRoutes({ [OPEN]: ok([7, 8, 9, 10, 11, 12].map((number) => livePull({ number }))) }));
  assert.deepEqual([many.verdict.commentOn, /#12/.test(many.verdict.failures[0].what)], [[7, 8, 9, 10, 11], true]);
  const unnamed = await judged({}, { trigger: { ...GROUP, head_branch: 'main' } });
  assert.deepEqual([unnamed.verdict.pull, unnamed.verdict.headSha, kinds(unnamed)], [null, OTHER, ['merge-group-name']]);
  // The name of the branch stays what it is, so the same run would end the same way.
  assert.match(unnamed.verdict.failures[0].next, /^Enqueue the PR again/);
});

test('a PR that cannot be read is refused on the judged commit', async () => {
  for (const [route, trigger] of [[OPEN], [PULL], [PULL, GROUP]]) {
    const outcome = await judged(prRoutes({ [route]: undefined }), { trigger });
    assert.deepEqual([outcome.verdict.result, outcome.verdict.pull, kinds(outcome)], ['fail', null, ['pull-unread']]);
  }
});

test('a long list of refusals is cut under 60 KB and counts what is missing', async () => {
  for (const what of ['short', 'é'.repeat(5000)]) {
    const judgement = { ...passing, result: 'fail', failures: Array(200).fill(refusal(what)), warnings: ['x'.repeat(70000)] };
    const { verdict } = await judged(prRoutes(), { judgement });
    assert.ok(Buffer.byteLength(JSON.stringify(verdict)) <= 60 * 1024);
    assert.ok(verdict.failures.length <= 50 && verdict.failures.length + verdict.moreFailures === 200);
  }
});

test('#419 the refusals that ask the owner for something stand before the cut, one of each kind first', async () => {
  const [size, integrity, exceptions, approval] = ['size', 'integrity', 'owner-exceptions', 'approval-protected'].map((kind) => (count) => Array(count).fill({ ...refusal(kind), kind }));
  const [unread, plan] = ['approval-unread', 'epic-plan'].map((kind) => ({ ...refusal(kind), kind }));
  const cutTo50 = async (failures) => (await judged(prRoutes(), { judgement: { ...passing, result: 'fail', failures } })).verdict;
  // The PR that showed this had 76 refusals, and the line for its size was cut.
  const seen = await cutTo50([...Array(59).fill(refusal('other')), unread, plan, ...approval(8), ...exceptions(1), ...integrity(5), ...size(1)]);
  assert.deepEqual([seen.failures.length, seen.moreFailures], [50, 26]);
  assert.deepEqual(seen.failures.slice(0, 17).map(({ kind }) => kind), ['size', 'integrity', 'owner-exceptions', 'epic-plan', 'approval-protected',
    ...Array(4).fill('integrity'), ...Array(7).fill('approval-protected'), refusal('other').kind]);
  const full = await cutTo50([...approval(60), ...integrity(60), ...size(1)]);
  assert.deepEqual(full.failures.slice(0, 4).map(({ kind }) => kind), ['size', 'integrity', 'approval-protected', 'integrity']);
});

/** What stands inside the stop-commands block, and the lines after it. */
function partsOf(log) {
  const [, token] = /^::stop-commands::(\S+)\n/.exec(log);
  const [inside, outside] = log.split(`\n::${token}::\n`);
  return [inside, outside.trimEnd().split('\n')];
}
const RERUN_LINE = 'Run this judgement again: node scripts/agent/token.mjs exec -- gh run rerun 99';

async function logOf(routes, evaluators, changes) {
  let [log, output] = ['', ''];
  const code = await run({ env: { ...env, GATE_MODE: 'shadow', GITHUB_EVENT_PATH: 'event', GITHUB_OUTPUT: 'output', ...changes },
    readFile: async () => JSON.stringify(signal()), appendFile: async (_file, text) => { output += text; },
    createClient: () => createFixtureClient(routes), stdout: (text) => { log += text; }, evaluators });
  assert.deepEqual([code, output.split('\n').length], [0, 2]);
  return { log, verdict: readVerdict(output.slice('verdict='.length, -1), { mode: 'shadow' }) };
}

test('the log prints every refusal with the rerun command, and PR text starts no workflow command', async () => {
  const hostile = '::error::owned\n::add-mask::x';
  const judgement = { ...passing, result: 'fail', warnings: [hostile], failures: [refusal('::error::owned')] };
  const text = { title: 'x\n::error::owned', body: '::add-mask::x' };
  const readable = prRoutes({ [PULL]: ok(livePull(text)), [`GET /repos/${REPO}/issues/7`]: ok({ labels: [], ...text }),
    [`GET /repos/${REPO}/issues/7/timeline?per_page=100`]: ok([]) });
  // The real judge of judge.mjs refuses the hostile title; the stand-in also sends a warning that tries to start a command.
  const real = { findCleanUpdates: async () => ({ from: null, stop: null }) };
  for (const [routes, evaluators] of [[readable, real], [prRoutes(), { judgePull: async () => judgement }]]) {
    const { log, verdict } = await logOf(routes, evaluators);
    assert.ok(verdict.result === 'fail' && verdict.failures.some(({ what }) => what.includes('::error::owned')));
    const [inside, lines] = partsOf(log);
    for (const { what, why, next } of verdict.failures) assert.ok(inside.includes(`WHAT: ${what}\nWHY: ${why}\nNEXT: ${next}\n`));
    assert.equal(lines.pop(), RERUN_LINE);
    assert.ok(lines.length === verdict.failures.length && lines.every((line) => line.startsWith('::error title=Gate ')));
  }
  for (const GITHUB_RUN_ID of [undefined, '', '99; x']) await assert.rejects(logOf(prRoutes(), real, { GITHUB_RUN_ID }), /GITHUB_RUN_ID/);
});

test('a refusal is printed before the output is written, so an unwritable output does not hide it', async () => {
  let log = '';
  const appendFile = async () => { throw new Error('read-only'); };
  const started = run({ env: { ...env, GATE_MODE: 'shadow' }, readFile: async () => JSON.stringify(signal()), appendFile,
    createClient: () => createFixtureClient(prRoutes()), stdout: (text) => { log += text; },
    evaluators: { judgePull: async () => ({ ...passing, result: 'fail', failures: [refusal('too large')] }) } });
  await assert.rejects(started, /read-only/);
  assert.match(partsOf(log)[0], /WHAT: too large/);
});

test('an error of the command itself is printed like a refusal, with the rerun command', async () => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'gate-main-')));
  const [event, empty, output] = ['event.json', 'empty.json', 'output'].map((name) => path.join(folder, name));
  await writeFile(event, JSON.stringify(signal({ event: 'push' })));
  await writeFile(empty, '{}');
  // A copy of the scripts without .github is a checkout whose config does not load.
  await cp(path.join(ROOT, 'scripts'), path.join(folder, 'scripts'), { recursive: true });
  const start = (extra, root = ROOT) => spawnSync(process.execPath, [path.join(root, 'scripts/gate/main.mjs')], { encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env, GITHUB_ACTIONS: 'true', GITHUB_TOKEN: 'read', GITHUB_OUTPUT: output,
      GITHUB_EVENT_PATH: event, GATE_MODE: 'shadow', ...extra } });
  const retry = /\nNEXT: Fix what WHAT names\. Re-run Gate /;
  const cases = [
    [start({ GATE_MODE: 'on' }), /unknown value `on`/, /\nNEXT: Ask the owner to set the repository variable `GATE_MODE` to `shadow` or `active`/],
    [start({ GITHUB_EVENT_PATH: empty }), /payload is malformed/, retry],
    [start({}, folder), /config\.json: file not found/, retry],
    [start({ GITHUB_OUTPUT: folder }), /EISDIR|EPERM|EACCES/, retry],
  ];
  for (const [{ status, stderr }, what, next] of cases) {
    assert.equal(status, 1);
    const [inside, lines] = partsOf(stderr);
    for (const pattern of [/\nWHAT: /, what, /\nWHY: /, next]) assert.match(inside, pattern);
    assert.deepEqual([lines.length, lines[0].startsWith('::error title=Gate command-failed::WHAT: '), lines[1]], [2, true, RERUN_LINE]);
  }
  const unnumbered = start({ GITHUB_RUN_ID: '99; x' });
  assert.deepEqual([unnumbered.status, partsOf(unnumbered.stderr)[1].length], [1, 1]);
  await rm(folder, { recursive: true });
});
