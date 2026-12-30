import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertVoice } from './assert-voice.mjs';

// No YAML parser here: comments and blank lines go, then a block is what is indented deeper than its key.
const read = (name) =>
  readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const bare = (name) => read(name).split('\n').map((line) => line.replace(/(^|\s+)#.*$/, '')).filter(Boolean).join('\n');
const indentOf = (line) => line.length - line.trimStart().length;
const linesUnder = (all, indent) => {
  const end = all.findIndex((line) => indentOf(line) <= indent);
  return all.slice(0, end === -1 ? all.length : end);
};
function blockOf(text, header) {
  const all = text.split('\n');
  assert.ok(all.includes(header), `no line "${header}"`);
  return linesUnder(all.slice(all.indexOf(header) + 1), indentOf(header)).join('\n');
}

const SIGNAL = bare('gate-signal');
const GATE = bare('gate');
const entries = (text, header) => blockOf(text, header).split('\n').map((line) => line.trim());
const count = (text, part) => text.split(part).length - 1;
const jobNames = (text) => [...blockOf(text, 'jobs:').matchAll(/^ {2}([\w-]+):/gm)].map((match) => match[1]);
const job = (name) => blockOf(blockOf(GATE, 'jobs:'), `  ${name}:`);
const stepsOf = (name) => blockOf(job(name), '    steps:').split(/^ {6}- /m).slice(1).map((step) => step.trimEnd());
const actionsOf = (name) => [...job(name).matchAll(/uses: (.+)@/g)].map((match) => match[1]);
// An if stands on the line of its key or folded under it.
const conditionOf = (name) =>
  job(name).match(/^ {4}if: (?:>-)?(.*(?:\n {6}.*)*)/m)[1].trim().split(/\s*\n\s*/).join(' ');

function runScripts(text) {
  return text.split('\n').flatMap((line, index, all) => {
    const [, prefix, value] = line.match(/^(\s*(?:- )?)run:\s*(.*)$/) ?? [];
    if (value === undefined) return [];
    if (value !== '' && !/^[|>]/.test(value)) return [value];
    return [linesUnder(all.slice(index + 1), prefix.length).map((next) => next.trim()).join('\n')];
  });
}

const CHECKOUT = 'actions/checkout';
const SETUP_NODE = 'actions/setup-node';
const APP_TOKEN = 'actions/create-github-app-token';
const MODE_IS_ON = "needs.mode.outputs.mode != ''";
const SIGNAL_STARTED =
  `contains(fromJSON('["pull_request","pull_request_review","merge_group"]'), github.event.workflow_run.event)`;

test('the signal reports every pull request, review and merge group change, with no filter, if or right', () => {
  const types = 'types: [opened, edited, synchronize, reopened, ready_for_review, labeled, unlabeled]';
  assert.deepEqual(entries(SIGNAL, 'on:'), ['pull_request:', types, 'pull_request_review:', 'merge_group:']);
  assert.doesNotMatch(SIGNAL, /^\s*(- )?if:|uses:|secrets|environment:/m);
  assert.deepEqual(jobNames(SIGNAL), ['signal']);
  assert.match(SIGNAL, /^permissions: \{\}$/m);
  assert.equal(count(SIGNAL, 'permissions:'), 1);
  assert.match(SIGNAL, /^ {4}timeout-minutes: 5$/m);
  assert.deepEqual(entries(SIGNAL, '    steps:'), [
    '- env:', 'EVENT_NAME: ${{ github.event_name }}', 'PR_NUMBER: ${{ github.event.pull_request.number }}',
    'HEAD_SHA: ${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha }}',
    'run: echo "event=${EVENT_NAME} pr=${PR_NUMBER} sha=${HEAD_SHA}"',
  ]);
});

test('Gate starts when the signal or ci completes and never judges one head SHA twice at once', () => {
  const kind = `\${{ ${SIGNAL_STARTED} && 'judged' || 'unjudged' }}`;
  const group = `group: gate-\${{ github.event.workflow_run.head_sha }}-${kind}`;
  assert.deepEqual(entries(GATE, 'on:'), ['workflow_run:', 'workflows: [gate-signal, ci]', 'types: [completed]']);
  assert.match(SIGNAL, /^name: gate-signal$/m);
  assert.match(read('ci'), /^name: ci$/m);
  assert.equal(count(GATE, 'concurrency:'), 1);
  assert.deepEqual(entries(GATE, 'concurrency:'), [group, 'cancel-in-progress: false']);
});

test('the three jobs hold only the rights and the time they need', () => {
  const judgeRights = ['actions: read', 'contents: read', 'issues: read', 'pull-requests: read'];
  assert.deepEqual(jobNames(GATE), ['mode', 'judge', 'post']);
  assert.match(GATE, /^permissions: \{\}$/m);
  assert.doesNotMatch(job('mode'), /permissions:/);
  assert.deepEqual(entries(job('judge'), '    permissions:'), judgeRights);
  assert.deepEqual(entries(job('post'), '    permissions:'), ['contents: read']);
  const timeouts = ['mode', 'judge', 'post'].map((name) => job(name).match(/^ {4}timeout-minutes: (\d+)$/m)?.[1]);
  assert.deepEqual(timeouts, ['5', '20', '10']);
});

test('only post names the keeper key or an environment, and its token writes only checks and pull requests', () => {
  for (const name of ['mode', 'judge']) assert.doesNotMatch(job(name), /KEEPER_APP_KEY|secrets|environment:/);
  assert.equal(count(GATE, 'secrets'), 1);
  assert.equal(count(GATE, 'environment:'), 1);
  assert.match(job('post'), /^ {4}environment: \{name: main, deployment: false\}$/m);
  assert.deepEqual(entries(stepsOf('post').find((step) => step.includes(APP_TOKEN)), '        with:'), [
    'client-id: Iv23liaJleQs0W1ikljd', 'private-key: ${{ secrets.KEEPER_APP_KEY }}',
    'permission-checks: write', 'permission-pull-requests: write',
  ]);
});

test('the jobs use only pinned actions, and every checkout takes the default branch without credentials', () => {
  const checkouts = ['judge', 'post'].flatMap(stepsOf).filter((step) => step.includes(CHECKOUT));
  const inputs = ['ref: ${{ github.event.repository.default_branch }}', 'persist-credentials: false'];
  assert.equal(checkouts.length, 2);
  assert.equal(count(GATE, CHECKOUT), 2);
  for (const checkout of checkouts) assert.deepEqual(entries(checkout, '        with:'), inputs);
  const setups = ['judge', 'post'].flatMap(stepsOf).filter((step) => step.includes(SETUP_NODE));
  const uncached = ['node-version: 24', 'package-manager-cache: false'];
  assert.equal(setups.length, 2);
  for (const setup of setups) assert.deepEqual(entries(setup, '        with:'), uncached);
  assert.deepEqual(['mode', 'judge', 'post'].map(actionsOf), [[], [CHECKOUT, SETUP_NODE], [CHECKOUT, SETUP_NODE, APP_TOKEN]]);
  for (const line of read('gate').split('\n').filter((each) => each.includes('uses:'))) {
    assert.match(line, /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  }
});

test('#600 AC4: the refusal of an unknown mode has the voice of every other one', () => {
  const [, what, why, next] = job('mode').match(/WHAT: (.*?\.) WHY: (.*?\.) NEXT: (.*)"$/m);
  assertVoice({ kind: 'mode', what, why, next });
});

test('judge and post run only when the mode is on and a signal event started the first run', () => {
  const posting = `always() && ${MODE_IS_ON} && needs.judge.outputs.verdict != 'none' && ${SIGNAL_STARTED}`;
  assert.match(job('judge'), /^ {4}needs: mode$/m);
  assert.equal(conditionOf('judge'), `${MODE_IS_ON} && ${SIGNAL_STARTED}`);
  assert.match(job('post'), /^ {4}needs: \[mode, judge\]$/m);
  assert.equal(conditionOf('post'), posting);
});

test('the scripts get their inputs through env, and no expression stands inside a run block', () => {
  const inputsOf = (name) => entries(stepsOf(name).at(-1), '        env:');
  const mode = 'GATE_MODE: ${{ needs.mode.outputs.mode }}';
  assert.deepEqual(entries(stepsOf('mode')[0].replace(/^/, '      '), '        env:'), ['GATE_MODE: ${{ vars.GATE_MODE }}']);
  assert.equal(count(GATE, 'vars.GATE_MODE'), 1);
  assert.match(stepsOf('mode')[0], /^id: mode\n/);
  assert.match(stepsOf('judge').at(-1), /^id: judge\n/);
  assert.match(stepsOf('post').at(-2), /^id: keeper\n/);
  assert.match(job('mode'), /^ {6}mode: \$\{\{ steps\.mode\.outputs\.mode \}\}$/m);
  assert.match(job('judge'), /^ {6}verdict: \$\{\{ steps\.judge\.outputs\.verdict \}\}$/m);
  assert.deepEqual(runScripts(GATE).slice(1), ['node scripts/gate/main.mjs', 'node scripts/gate/post.mjs']);
  assert.deepEqual(inputsOf('judge'), ['GITHUB_TOKEN: ${{ github.token }}', mode]);
  const posted = ['KEEPER_TOKEN: ${{ steps.keeper.outputs.token }}', 'VERDICT: ${{ needs.judge.outputs.verdict }}'];
  assert.deepEqual(inputsOf('post'), [...posted, mode]);
  for (const script of [...runScripts(SIGNAL), ...runScripts(GATE)]) assert.ok(!script.includes('${{'), script);
});

function runMode(context, mode) {
  const directory = mkdtempSync(join(tmpdir(), 'gate-mode-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const outputFile = join(directory, 'output');
  writeFileSync(outputFile, '');
  const env = { ...process.env, GATE_MODE: mode, GITHUB_OUTPUT: outputFile };
  const { status, stdout } = spawnSync('sh', ['-c', runScripts(GATE)[0]], { encoding: 'utf8', env });
  return { status, stdout, output: readFileSync(outputFile, 'utf8') };
}

test('an unset GATE_MODE ends green with Gate off, and shadow and active turn it on', (context) => {
  const green = (stdout, output) => ({ status: 0, stdout, output });
  assert.deepEqual(runMode(context, ''), green('Gate is off.\n', ''));
  for (const mode of ['shadow', 'active']) assert.deepEqual(runMode(context, mode), green('', `mode=${mode}\n`));
});

test('an unknown GATE_MODE fails and names both known values and what to do', (context) => {
  for (const mode of ['on', 'Active', 'shadow ', 'shadow|active', '*']) {
    const { status, stdout, output } = runMode(context, mode);
    assert.deepEqual([status, output], [1, ''], mode);
    assert.match(stdout, /^::error::WHAT: .+ WHY: .+ NEXT: .*\/settings\/variables\/actions .*shadow.*active.*\.\n$/);
  }
});
