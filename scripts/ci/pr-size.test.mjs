import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createFixtureClient } from '../lib/github.mjs';
import { loadConfig, repoRoot } from '../lib/config.mjs';
import { collect, evaluate } from './pr-size.mjs';
import { collect as collectMetadata, evaluate as evaluateMetadata } from './pr-metadata.mjs';

const root = repoRoot(import.meta.url);
const configRoot = fileURLToPath(new URL('../lib/fixtures/config-root/', import.meta.url));
const cases = JSON.parse(await readFile(new URL('./fixtures/pr-size.json', import.meta.url), 'utf8'));
const baseConfig = { ...await loadConfig({ root: configRoot }), legacyEpics: [3] };
const REPO = { owner: 'wimdotgg', repo: 'groundwork' };
// The repo config ships no generatedGlobs; cases run against it plus one glob so that rule is exercised.
const config = { ...baseConfig, generatedGlobs: ['src/generated/**'] };

const BOT = 'dependabot[bot]';
// The fixture file predates the proof of a bot PR: whose commits it holds, and where a release PR comes from and goes to.
const PROVEN = { commitAuthors: [BOT], headRef: 'release-please--branches--main', headRepo: 'wimdotgg/groundwork', baseRef: 'main', repo: 'wimdotgg/groundwork' };
const botRoutes = (login = BOT, verified = true) => ({
  'GET /repos/wimdotgg/groundwork/pulls/7/commits?per_page=100': ok([{ sha: 'a'.repeat(40), author: { login: BOT }, commit: { verification: { verified } } }]),
  'GET /repos/wimdotgg/groundwork/activity?per_page=100&ref=refs/heads/undefined': ok([{ actor: { login }, after: 'a'.repeat(40), timestamp: '2026-01-01T00:00:00Z' }]),
});

async function factsFor(testCase) {
  if (testCase.facts) return { ...PROVEN, ...testCase.facts };
  const client = testCase.routes ? createFixtureClient({ ...botRoutes(), ...testCase.routes }) : undefined;
  const { eventName, payload, env } = testCase;
  return collect({ eventName, payload, env, repo: REPO, client, config, root });
}

for (const testCase of cases) {
  test(testCase.description, async () => {
    if (testCase.expected.throws) {
      await assert.rejects(factsFor(testCase), (error) => error.message.includes(testCase.expected.throws));
      return;
    }
    const result = evaluate(await factsFor(testCase), config);
    assert.equal(result.conclusion, testCase.expected.conclusion);
    for (const text of testCase.expected.errorsInclude) {
      assert.ok(result.errors.some((error) => error.includes(text)), `no error includes ${text}: ${result.errors.join(' | ')}`);
    }
    for (const text of testCase.expected.warningsInclude ?? []) {
      assert.ok(result.warnings.some((warning) => warning.includes(text)), `no warning includes ${text}: ${result.warnings.join(' | ')}`);
    }
    if (!testCase.expected.warningsInclude) assert.deepEqual(result.warnings, []);
    if (testCase.expected.conclusion !== 'fail') assert.deepEqual(result.errors, []);
    assert.deepEqual(result.actions, testCase.expected.actions);
  });
}

const oversized = cases.find((entry) => entry.description === 'lines over limit -> fail').facts;
const ok = (data) => ({ status: 200, data, headers: {} });
const EPIC_BODY = '## Goal\ng\n## Success criteria\n- [ ] E1 x\n## Constraints\nc\n## Plan\np\n## Decisions\nd\n## Open questions\nq';

function pairInput(kind, options = {}) {
  const landing = kind === 'landing', accepted = options.accepted ?? true;
  const prLabel = options.sizeActor ? { name: 'size-exception', actor: options.sizeActor } : options.noIssue ? { name: 'no-issue', actor: 'wianvdm' } : null;
  const routes = {
    'GET /repos/wimdotgg/groundwork/pulls/7': ok({ head: { sha: options.headSha ?? 'abc' }, base: { ref: options.baseRef ?? (landing ? 'main' : 'epic/3') } }),
    'GET /repos/wimdotgg/groundwork/issues/7': ok({ title: 'docs: pair', body: options.body ?? (landing ? 'Epic: #3' : ''), labels: prLabel ? [{ name: prLabel.name }] : [] }),
    'GET /repos/wimdotgg/groundwork/issues/3': ok({ number: 3, type: { name: options.type ?? 'Epic' }, state: options.state ?? 'open', user: { login: options.author ?? 'wimdotgg-agent[bot]' }, body: EPIC_BODY, labels: accepted ? [{ name: 'accepted' }] : [] }),
    'GET /repos/wimdotgg/groundwork/issues/3/timeline?per_page=100': ok(accepted ? [{ event: 'labeled', label: { name: 'accepted' }, actor: { login: 'wianvdm' }, created_at: '2026-01-01' }] : []),
    'GET /repos/wimdotgg/groundwork/issues/7/timeline?per_page=100': ok(prLabel ? [{ event: 'labeled', label: { name: prLabel.name }, actor: { login: prLabel.actor }, created_at: '2026-01-01T10:05:00Z' }] : []),
    'GET /repos/wimdotgg/groundwork/issues/3/parent': { status: 404, data: {}, headers: {} },
    'GET /repos/wimdotgg/groundwork/issues/3/dependencies/blocked_by?per_page=100': ok([]),
    'GET /repos/wimdotgg/groundwork/git/ref/heads/issue/3': { status: 404, data: {}, headers: {} },
    'GET /repos/wimdotgg/groundwork/issues/3/comments?per_page=100': ok([]),
    'GET /repos/wimdotgg/groundwork/pulls?head=wimdotgg:issue/3&per_page=100&state=all': ok([]),
    'GET /repos/wimdotgg/groundwork/contents/docs%2Fplans%2F3.md?ref=abc': { status: options.planMissing ? 404 : 200, data: { type: 'file' }, headers: {} },
    'GET /repos/wimdotgg/groundwork/pulls?base=epic%2F3&per_page=100&state=closed': ok([]),
  };
  if (options.noIssue) {
    routes['GET /repos/wimdotgg/groundwork/issues/7/events?per_page=100'] = ok([]);
    routes['GET /repos/wimdotgg/groundwork/activity?per_page=100&ref=refs%2Fheads%2Fepic%2F3'] = ok([{ after: options.headSha ?? 'abc', timestamp: '2026-01-01T10:00:00Z', activity_type: 'push' }]);
  }
  if (options.includeFiles !== false) routes['GET /repos/wimdotgg/groundwork/pulls/7/files?per_page=100'] = ok([{ filename: 'src/a.js', status: 'modified', additions: options.additions ?? 401, deletions: 0 }]);
  const pull_request = { number: 7, changed_files: options.changedFiles ?? 1, user: { login: 'wimdotgg-agent[bot]' }, head: { ref: `${landing ? 'epic' : 'sync'}/3`, sha: options.headSha ?? 'abc', repo: { full_name: options.headRepo ?? 'wimdotgg/groundwork' } } };
  return { routes, payload: { pull_request }, env: options.env ?? {} };
}

async function runPair(kind, options = {}) {
  const input = pairInput(kind, options), calls = [];
  const client = createFixtureClient(input.routes, { onCall: (call) => calls.push(call.path) });
  const facts = await collect({ ...input, eventName: 'pull_request', repo: REPO, client, config, root });
  return { facts, calls };
}

test('#570: a bot PR is exempt only with proven commits, a release PR only as one', async () => {
  const entry = cases.find(({ description }) => description.startsWith('end-to-end: dependabot author with dependencies labeled by dependabot'));
  for (const [login, verified] of [['wimdotgg-agent[bot]', true], [BOT, false]]) {
    const facts = await factsFor({ ...entry, routes: { ...entry.routes, ...botRoutes(login, verified) } });
    assert.match(evaluate(facts, config).errors.join('\n'), /900 changed lines exceed the limit/);
  }
  const release = structuredClone(entry), user = { login: 'wimdotgg-release[bot]' };
  release.payload.pull_request = { ...release.payload.pull_request, user, base: { ref: 'main' }, head: { ref: PROVEN.headRef, repo: { full_name: PROVEN.repo } } };
  release.routes['GET /repos/wimdotgg/groundwork/issues/7'] = ok({ labels: [{ name: 'automated' }] });
  release.routes['GET /repos/wimdotgg/groundwork/issues/7/timeline?per_page=100'] = ok([{ event: 'labeled', label: { name: 'automated' }, actor: user, created_at: '2026-01-01T00:00:00Z' }]);
  // The payload still says main; the PR was moved to another base since.
  for (const [ref, conclusion] of [['main', 'pass'], ['epic/3', 'fail']]) {
    release.routes['GET /repos/wimdotgg/groundwork/pulls/7'] = ok({ base: { ref } });
    assert.equal(evaluate(await factsFor(release), config).conclusion, conclusion, ref);
  }
});

test('aggregate epic landing over the cap passes with exact totals', async () => {
  const { facts } = await runPair('landing');
  facts.files[0].deletions = 100;
  facts.files[0].additions = 301;
  facts.files.push({ filename: 'src/generated/skip.js', previousFilename: null, status: 'modified', additions: 500, deletions: 500, patch: null });
  const result = evaluate(facts, config);
  assert.equal(result.conclusion, 'pass');
  assert.equal(result.details, '301 added, 100 deleted, 401 total lines across 1 files; the PR size cap does not apply.');
  assert.deepEqual(result.warnings, []);
});

test('invalid epic landing contracts keep the ordinary cap', async () => {
  const variants = [
    { headRepo: 'fork/groundwork' }, { baseRef: 'epic/3' }, { type: 'Feature' }, { state: 'closed' },
    { accepted: false }, { author: 'stranger' }, { body: '' }, { body: `Epic: #3\n${'Closes'} ${'#3'}` }, { planMissing: true },
  ];
  for (const options of variants) {
    const { facts } = await runPair('landing', options), result = evaluate(facts, config);
    assert.equal(result.conclusion, 'fail', JSON.stringify(options));
    assert.match(result.details, /No landing exemption: /);
    assert.match(result.errors.join('; '), /401 changed lines/);
  }
  const { facts } = await runPair('landing', { planMissing: true, additions: 1 });
  assert.match(evaluate(facts, config).details, /Landing requires docs\/plans\/3.md/);
});

test('invalid epic landing with valid no-issue gets no exemption', async () => {
  const input = pairInput('landing', { planMissing: true, noIssue: true });
  const client = createFixtureClient(input.routes), ctx = { ...input, eventName: 'pull_request', repo: REPO, client, config, root };
  const metadata = await collectMetadata(ctx);
  assert.match(evaluateMetadata(metadata, config).details, /^Exempt: no-issue/);
  const result = evaluate(await collect(ctx), config);
  assert.equal(result.conclusion, 'fail');
  assert.match(result.details, /Landing requires docs\/plans\/3.md/);
});

test('invalid sync with a truncated file list rejects instead of undercounting', async () => {
  await assert.rejects(runPair('sync', { baseRef: 'main', changedFiles: 2 }), /PR file list is incomplete: 1 listed, 2 changed/);
});

test('aggregate epic landing with a truncated file list tells the owner how to split it', async () => {
  await assert.rejects(runPair('landing', { changedFiles: 3001 }), (error) => {
    assert.match(error.message, /GitHub lists at most 3000 files: 1 listed, 3001 changed/);
    assert.match(error.message, /moving part of the work off epic\/3 to a second Epic/);
    return true;
  });
});

function syncFacts(sync, validLabels = []) {
  return { ...oversized, validLabels, files: [], pair: { kind: 'sync', epic: 3, contractErrors: [], sync } };
}

test('sync measures only its delta, including conflict-only paths', () => {
  assert.equal(evaluate(syncFacts({ conflicted: [], changed: [] }), config).conclusion, 'pass');
  const conflict = syncFacts({ conflicted: ['a` b'], changed: [{ path: 'a` b', lines: 6 }, { path: 'extra', lines: 1 }] });
  const result = evaluate(conflict, config);
  assert.equal(result.conclusion, 'pass');
  assert.match(result.details, /7 changed lines across 2 files/);
  assert.match(result.details, /`a' b`: 6 lines; `extra`: 1 lines/);
  const exact = Array.from({ length: 20 }, (_, i) => ({ path: `f${i}`, lines: 20 }));
  assert.equal(evaluate(syncFacts({ conflicted: [], changed: exact }), config).conclusion, 'pass');
  const conflictOnly = evaluate(syncFacts({ conflicted: ['only'], changed: [] }), config);
  assert.match(conflictOnly.details, /0 changed lines across 1 files.*`only`: 0 lines/);
});

test('sync over either cap fails and size-exception cannot lift it', () => {
  const lines = evaluate(syncFacts({ conflicted: [], changed: [{ path: 'a', lines: 401 }] }, ['size-exception']), config);
  assert.equal(lines.conclusion, 'fail');
  assert.match(lines.errors.join('; '), /401 changed lines.*split or reduce the resolution.*issue\/N PR/);
  assert.match(lines.errors.join('; '), /size-exception does not lift the sync cap/);
  const files = Array.from({ length: 21 }, (_, i) => ({ path: `f${i}`, lines: 0 }));
  const result = evaluate(syncFacts({ conflicted: [], changed: files }), config);
  assert.equal(result.conclusion, 'fail');
  assert.match(result.errors.join('; '), /21 files exceed/);
  assert.match(result.details, /1 more paths not listed/);
  for (const sync of [null, { conflicted: [], changed: [] }]) {
    const invalid = { ...oversized, pair: { kind: 'sync', epic: 3, contractErrors: ['wrong base'], sync } };
    const invalidResult = evaluate(invalid, config);
    assert.equal(invalidResult.conclusion, 'fail');
    assert.match(invalidResult.errors.join('; '), /401 changed lines/);
    assert.match(invalidResult.details, /No sync exemption: wrong base/);
  }
});

test('invalid pairs trust only owner size-exception labels', async () => {
  for (const kind of ['landing', 'sync']) for (const [sizeActor, conclusion] of [['wimdotgg-agent[bot]', 'fail'], ['wianvdm', 'pass']]) {
    const options = kind === 'landing' ? { accepted: false, sizeActor } : { baseRef: 'main', sizeActor };
    const { facts } = await runPair(kind, options), result = evaluate(facts, config);
    assert.equal(result.conclusion, conclusion);
    assert.equal(result.warnings.length, conclusion === 'pass' ? 1 : 0);
    assert.match(result.details, /401 changed lines/);
  }
});

test('ordinary child and standalone PRs retain size-exception behavior', () => {
  for (const validLabels of [[], ['size-exception']]) {
    const result = evaluate({ ...oversized, validLabels }, config);
    assert.equal(result.conclusion, validLabels.length === 0 ? 'fail' : 'pass');
    assert.equal(result.warnings.length, validLabels.length);
  }
});

const ORDINARY_CALLS = [
  '/repos/wimdotgg/groundwork/pulls/7/files?per_page=100',
  '/repos/wimdotgg/groundwork/issues/7/timeline?per_page=100',
  '/repos/wimdotgg/groundwork/issues/7',
];

async function runOrdinary(headRef) {
  const routes = {
    [`GET ${ORDINARY_CALLS[0]}`]: ok([{ filename: 'src/a.js', status: 'modified', additions: 401, deletions: 0 }]),
    [`GET ${ORDINARY_CALLS[1]}`]: ok([]), [`GET ${ORDINARY_CALLS[2]}`]: ok({ labels: [] }),
  };
  const calls = [], client = createFixtureClient(routes, { onCall: (call) => calls.push(call.path) });
  const pull_request = { number: 7, changed_files: 1, base: { ref: 'epic/3' }, head: { ref: headRef } };
  const facts = await collect({ eventName: 'pull_request', payload: { pull_request }, repo: REPO, client, config, root });
  return { facts, calls };
}

test('ordinary child and near-miss heads make only the three ordinary API calls', async () => {
  for (const head of ['issue/5', 'epic/03', 'epic/3-x', 'my/epic/3', 'sync/0']) {
    const { facts, calls } = await runOrdinary(head);
    assert.equal(facts.pair, undefined);
    assert.equal(evaluate(facts, config).conclusion, 'fail');
    assert.deepEqual(calls, ORDINARY_CALLS);
  }
});

test('plan collect makes no pair-related API calls', async () => {
  const { facts, calls } = await runOrdinary('plan/3');
  assert.equal(facts.pair, undefined);
  assert.deepEqual(calls, ORDINARY_CALLS);
});

const execute = promisify(execFile);
async function realSync(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pr-size-sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'wimdotgg', 'groundwork.git');
  await mkdir(repo, { recursive: true });
  const git = async (...args) => (await execute('git', args, { cwd: repo })).stdout.trim();
  await git('init', '-b', 'main'); await git('config', 'user.name', 'Test'); await git('config', 'user.email', 'test@example.com');
  await writeFile(path.join(repo, 'base.txt'), 'base\n'); await git('add', '.'); await git('commit', '-m', 'base');
  await git('checkout', '-b', 'epic/3'); await git('checkout', 'main');
  await writeFile(path.join(repo, 'main.txt'), 'main\n'.repeat(401)); await git('add', '.'); await git('commit', '-m', 'main');
  await git('checkout', 'epic/3'); await git('checkout', '-b', 'sync/3'); await git('merge', 'main');
  if (options.handEdit) {
    await writeFile(path.join(repo, 'manual.txt'), 'extra\n'); await git('add', '.'); await git('commit', '-m', 'extra');
  }
  return { dir, git, headSha: await git('rev-parse', 'HEAD') };
}

test('sync collect measures a real-Git hand edit without listing PR files', async (t) => {
  const { dir, headSha } = await realSync(t, { handEdit: true });
  const options = { headSha, includeFiles: false, env: { GITHUB_SERVER_URL: dir.replaceAll('\\', '/') } };
  const { facts, calls } = await runPair('sync', options), result = evaluate(facts, config);
  assert.equal(result.conclusion, 'pass');
  assert.match(result.details, /1 changed lines across 1 files.*`manual.txt`: 1 lines/);
  assert.ok(!calls.some((call) => call.includes('/files')));
});

test('sync collect ignores main-only size, never lists PR files, and propagates Git failure', async (t) => {
  const { dir, git, headSha } = await realSync(t);
  const options = { headSha, changedFiles: 999, includeFiles: false, env: { GITHUB_SERVER_URL: dir.replaceAll('\\', '/') } };
  const { facts, calls } = await runPair('sync', options);
  assert.equal(evaluate(facts, config).conclusion, 'pass');
  assert.match(evaluate(facts, config).details, /0 changed lines across 0 files/);
  assert.ok(!calls.some((call) => call.includes('/files')));
  await git('branch', '-D', 'epic/3');
  await assert.rejects(runPair('sync', options), /fetch refs failed/);
});
