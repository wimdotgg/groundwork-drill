import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createFixtureClient } from '../lib/github.mjs';
import { loadConfig, repoRoot } from '../lib/config.mjs';
import { assertVoice } from '../gate/assert-voice.mjs';
import { evaluateMetadata } from '../gate/metadata.mjs';
import { collect, dependabotUpdateType, evaluate, landingSquashMessage, measureSyncMerge, mergeMethod } from './pr-metadata.mjs';

const root = repoRoot(import.meta.url);
const configRoot = fileURLToPath(new URL('../lib/fixtures/config-root/', import.meta.url));
const cases = JSON.parse(await readFile(new URL('./fixtures/pr-metadata.json', import.meta.url), 'utf8'));
const config = { ...await loadConfig({ root: configRoot }), legacyEpics: [3] };
const REPO = { owner: 'wimdotgg', repo: 'groundwork' };
const ok = (data) => ({ status: 200, data, headers: {} });
const PASS = { conclusion: 'pass', errorsInclude: [], actions: [] }, epicBody = '## Goal\ng\n## Success criteria\n- [ ] E1 x\n## Constraints\nc\n## Plan\np\n## Decisions\nd\n## Open questions\nq';
const epic = { number: 3, type: 'Epic', state: 'open', author: 'wimdotgg-agent[bot]', body: epicBody, labels: [], validLabels: [], ancestors: [] };

function pair(kind) {
  const landing = kind === 'landing';
  return { facts: { eventName: 'pull_request', repo: 'wimdotgg/groundwork', pr: {
    number: 7, title: 'docs: update Epic', body: landing || kind === 'plan' ? 'Epic: #3' : '', draft: false,
    author: 'wimdotgg-agent[bot]', headRef: `${landing ? 'epic' : kind}/3`, headRepo: 'wimdotgg/groundwork', headSha: 'abc', baseRef: landing ? 'main' : 'epic/3', labels: [], validLabels: [],
  }, closingRefs: [], issue: null, pair: { kind, epic: 3, issue: { ...epic, validLabels: kind === 'plan' ? [] : ['accepted'] }, planExists: landing, children: landing ? [] : undefined, sync: kind === 'sync' ? { conflicted: [], changed: [], gitVersion: 'git test' } : null },
    files: kind === 'plan' ? [{ filename: 'docs/plans/3.md', status: 'added' }] : [], stateTemplate: null, noIssueLabeledAt: null, headArrivedAt: null, commitAuthors: [], renamedBy: [] }, expected: structuredClone(PASS) };
}

const child = { ...structuredClone(cases[0].facts), expectedBase: 'epic/3' };
Object.assign(child.pr, { baseRef: 'epic/3' });
const branchless = { ...structuredClone(child), expectedBase: 'main' };
Object.assign(branchless.pr, { baseRef: 'main' });
const sync20 = pair('sync');
sync20.facts.pair.sync = { conflicted: Array.from({ length: 20 }, (_, i) => `f${i}`), changed: Array.from({ length: 20 }, (_, i) => ({ path: `f${i}`, lines: 20 })), gitVersion: 'git test' };
sync20.facts.pr.body = `## Conflicts\n${sync20.facts.pair.sync.conflicted.map((file) => `- \`${file}\``).join('\n')}`;
const sync21 = structuredClone(sync20);
sync21.facts.pair.sync.conflicted.push('f20');
sync21.facts.pair.sync.changed.push({ path: 'f20', lines: 0 });
sync21.facts.pr.body += '\n- `f20`';
export const BASES = { child: { facts: child, expected: structuredClone(PASS) }, branchless: { facts: branchless, expected: structuredClone(PASS) },
  hotfix: { facts: cases.find((entry) => entry.description === 'standalone: p0 hotfix with size:S and base dev -> fail').facts, expected: structuredClone(PASS) },
  standalone: { facts: cases.find((entry) => entry.description === 'standalone: valid size:S task targeting main -> pass').facts, expected: structuredClone(PASS) },
  plan: pair('plan'), sync: pair('sync'), landing: pair('landing'), sync20, sync21 };

export function merge(base, overrides) {
  for (const [key, value] of Object.entries(overrides ?? {})) {
    base[key] = value && typeof value === 'object' && !Array.isArray(value) ? merge(base[key] ?? {}, value) : value;
  }
  return base;
}
function fixtureCommitMessage(type) {
  if (type === 'missing') return 'Dependabot update without a trailer';
  const entry = { 'dependency-name': 'x', 'dependency-version': '1.3.0' };
  if (type !== null) entry['update-type'] = `version-update:semver-${type}`;
  return trailerMessage([entry]);
}

export function withDefaults(facts, commitTypes) {
  if (facts.pr && facts.pr.baseRef === undefined) facts.pr.baseRef = 'main';
  facts.commitMessages = commitTypes?.map(fixtureCommitMessage) ?? facts.commitMessages ?? [];
  if (!facts.issue) return facts;
  const ancestors = facts.issue.ancestors.map((ancestor) => (
    ancestor.type === 'Epic' && !Object.hasOwn(ancestor, 'criterionIds') ? { ...ancestor, criterionIds: ['E1'] } : ancestor
  ));
  const expectedBase = facts.expectedBase ?? (ancestors.some((ancestor) => ancestor.type === 'Epic') ? 'main' : null);
  return { ...facts, expectedBase, issue: { ...facts.issue, ancestors } };
}

const [BOT, PUSHED] = ['dependabot[bot]', 'a'.repeat(40)];
const [COMMITS, ACTIVITY] = ['pulls/7/commits?per_page=100', 'activity?ref=refs/heads/dependabot/npm_and_yarn/x-1.3.0&per_page=100'].map((route) => `GET /repos/wimdotgg/groundwork/${route}`);
const pushedBy = (login) => ({ activity_type: 'branch_creation', actor: { login }, after: PUSHED, timestamp: '2026-01-01T00:00:00Z' });

export async function factsFor(testCase, calls, used = config) {
  if (testCase.facts) return withDefaults(testCase.facts, testCase.commitTypes);
  const routes = structuredClone(testCase.routes);
  for (const response of Object.values(routes ?? {})) {
    if (response.data?.type?.name === 'Epic' && !response.data.body) response.data.body = '## Success criteria\n- [ ] E1 done\n';
  }
  if (routes) {
    const pull = routes['GET /repos/wimdotgg/groundwork/pulls/7'];
    if (pull?.data && !pull.data.base) pull.data.base = { ref: 'main' };
    routes['GET /repos/wimdotgg/groundwork/git/ref/heads/main'] ??= { status: 200, data: { object: { sha: 'main' } }, headers: {} };
    for (const response of Object.values(routes)) {
      const number = response.data?.number;
      if (response.data?.type?.name !== 'Epic') continue;
      routes[`GET /repos/wimdotgg/groundwork/git/ref/heads/epic/${number}`] ??= { status: 404, data: {}, headers: {} };
    }
  }
  if (routes?.[COMMITS]) routes[ACTIVITY] ??= ok([pushedBy(BOT)]);
  for (const response of Object.values(routes ?? {})) {
    if (!Array.isArray(response.data) || !testCase.commitTypes) continue;
    response.data.forEach((commit, index) => {
      if (!commit.commit) return;
      commit.sha ??= PUSHED;
      commit.commit = { verification: { verified: true }, ...commit.commit, message: fixtureCommitMessage(testCase.commitTypes[index]) };
    });
  }
  const client = routes ? createFixtureClient(routes, { onCall: (call) => calls?.push(call.path) }) : undefined;
  const { eventName, payload, env } = testCase;
  return collect({ eventName, payload, env, repo: REPO, client, config: used, root });
}

for (const entry of cases) {
  const testCase = entry.base ? merge(structuredClone(BASES[entry.base]), { ...entry.overrides, description: entry.description }) : entry;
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
async function pairCollect(kind, mode = 'same', extraRoutes = {}, at = root) {
  const calls = [], rightBase = kind === 'landing' ? 'main' : 'epic/3';
  const baseRef = mode === 'wrong' ? (rightBase === 'main' ? 'epic/3' : 'main') : rightBase;
  const headRef = `${kind === 'landing' ? 'epic' : kind}/3`;
  const routes = {
    'GET /repos/wimdotgg/groundwork/pulls/7': ok({ head: { sha: 'abc' }, base: mode === 'no-base' ? undefined : { ref: baseRef } }),
    'GET /repos/wimdotgg/groundwork/issues/7': ok({ title: 'docs: pair', body: 'Epic: #3', labels: [] }),
    'GET /repos/wimdotgg/groundwork/issues/3': ok({ number: 3, type: { name: 'Epic' }, state: 'open', user: { login: 'wimdotgg-agent[bot]' }, body: epicBody, labels: [{ name: 'accepted' }] }),
    'GET /repos/wimdotgg/groundwork/issues/3/timeline?per_page=100': ok([{ event: 'labeled', label: { name: 'accepted' }, actor: { login: 'wianvdm' }, created_at: '2026-01-01' }]), 'GET /repos/wimdotgg/groundwork/pulls/7/files?per_page=100': ok([{ filename: 'docs/plans/3.md', status: 'added' }]),
    'GET /repos/wimdotgg/groundwork/contents/docs%2Fplans%2F3.md?ref=abc': { status: mode === 'missing' ? 404 : 200, data: { type: 'file' }, headers: {} },
    'GET /repos/wimdotgg/groundwork/issues/7/timeline?per_page=100': ok([]), 'GET /repos/wimdotgg/groundwork/issues/3/parent': { status: 404, data: {}, headers: {} }, 'GET /repos/wimdotgg/groundwork/issues/3/dependencies/blocked_by?per_page=100': ok([]),
    'GET /repos/wimdotgg/groundwork/git/ref/heads/issue/3': { status: 404, data: {}, headers: {} }, 'GET /repos/wimdotgg/groundwork/issues/3/comments?per_page=100': ok([]), 'GET /repos/wimdotgg/groundwork/pulls?head=wimdotgg:issue/3&per_page=100&state=all': ok([]),
  };
  if (kind === 'landing') routes['GET /repos/wimdotgg/groundwork/pulls?base=epic%2F3&per_page=100&state=closed'] = ok([]);
  Object.assign(routes, extraRoutes);
  const client = createFixtureClient(routes, { onCall: (call) => calls.push(call.path) });
  const pull_request = { number: 7, user: { login: 'wimdotgg-agent[bot]' }, head: { ref: headRef, sha: 'abc', repo: { full_name: mode === 'fork' ? 'fork/groundwork' : 'wimdotgg/groundwork' } } };
  return { facts: await collect({ eventName: 'pull_request', payload: { pull_request }, env: {}, repo: REPO, client, config, root: at }), calls };
}
test('landing title ranks feat over fix and other child types', () => {
  for (const [title, children, conclusion, correction] of [
    ['fix: land', [{ number: 10, title: 'feat: child' }], 'fail', 'feat: land'],
    ['feat: land', [{ number: 10, title: 'feat: child' }], 'pass', null],
    ['docs: land', [{ number: 11, title: 'fix: child' }], 'fail', 'fix: land'],
    ['fix: land', [{ number: 11, title: 'not conventional' }], 'fail', 'correct its title'],
  ]) {
    const input = pair('landing'); input.facts.pr.title = title; input.facts.pair.children = children;
    const result = evaluate(input.facts, config); assert.equal(result.conclusion, conclusion);
    if (correction) assert.ok([...result.errors, ...result.warnings].join('\n').includes(correction));
  }
  const breaking = pair('landing'); breaking.facts.pr.title = 'feat: update Epic'; breaking.facts.pair.children = [{ number: 12, title: 'feat!: child' }];
  assert.match(evaluate(breaking.facts, config).warnings[0], /#12.*feat!: update Epic/);
});

test('landing title combines rank and breaking corrections without duplicate advice', () => {
  const both = pair('landing');
  both.facts.pr.title = 'chore: x'; both.facts.pair.children = [{ number: 11, title: 'feat: high' }, { number: 12, title: 'fix!: b' }];
  const result = evaluate(both.facts, config), advice = [...result.errors, ...result.warnings].filter((message) => message.includes('correct'));
  assert.equal(advice.length, 1); assert.ok(advice[0].includes('`feat!: x`')); assert.ok(result.errors.includes(advice[0]));
  assert.match(advice[0], /breaking child PR #12/);
  const breaking = pair('landing');
  breaking.facts.pr.title = 'chore: x'; breaking.facts.pair.children = [{ number: 12, title: 'chore!: b' }, { number: 13, title: 'docs!: c' }];
  const warning = evaluate(breaking.facts, config);
  assert.equal(warning.conclusion, 'pass'); assert.equal(warning.warnings.length, 1);
  assert.match(warning.warnings[0], /#12.*#13.*chore!: x/);
  const rank = pair('landing');
  rank.facts.pr.title = 'chore: x'; rank.facts.pair.children = [{ number: 12, title: 'feat: b' }];
  const ranked = evaluate(rank.facts, config);
  assert.ok(ranked.errors.some((error) => error.includes('`feat: x`'))); assert.deepEqual(ranked.warnings, []);
});

test('every parentless issue base refuses non-main once with retarget advice', () => {
  for (const baseRef of ['dev', 'plan/50', 'sync/50', 'issue/9', 'epic/3']) {
    const input = structuredClone(BASES.hotfix.facts); input.pr.baseRef = baseRef;
    const errors = evaluate(input, config).errors.filter((error) => error.includes('the PR base must be main'));
    assert.equal(errors.length, 1, baseRef); assert.match(errors[0], /has no Epic ancestor/); assert.ok(errors[0].includes(`not \`${baseRef}\``));
  }
  const main = structuredClone(BASES.hotfix.facts); main.pr.baseRef = 'main';
  assert.equal(evaluate(main, config).conclusion, 'pass');
});

test('Dependabot base checks apply only to standalone issues', () => {
  const base = withDefaults(structuredClone(cases.find((entry) => entry.description === 'dependabot issue type: Closes a Chore issue -> pass').facts));
  Object.assign(base, { expectedBase: 'epic/3' }); base.pr.baseRef = 'main';
  assert.equal(evaluate(base, config).conclusion, 'pass');
  Object.assign(base.issue, { ancestors: [], labels: ['size:S'], validLabels: ['size:S'], subIssueCount: 0 });
  base.expectedBase = null; base.pr.baseRef = 'dev';
  const errors = evaluate(base, config).errors.filter((error) => error.includes('the PR base must be main'));
  assert.equal(errors.length, 1);
});

test('landing title collection reads every page and failed page reads throw', async () => {
  const route = 'GET /repos/wimdotgg/groundwork/pulls?base=epic%2F3&per_page=100&state=closed';
  const next = 'https://api.github.com/repos/wimdotgg/groundwork/pulls?base=epic%2F3&state=closed&page=2&per_page=100';
  const first = { status: 200, headers: { link: `<${next}>; rel="next"` }, data: [
    { number: 10, title: 'feat: one', merged_at: 'now' }, { number: 9, title: 'fix: open' },
    { number: 8, title: 'docs: plan', merged_at: 'now', head: { ref: 'plan/3' } },
    { number: 7, title: 'chore: sync', merged_at: 'now', head: { ref: 'sync/3' } },
  ] };
  const second = ok([{ number: 11, title: 'fix: two', merged_at: 'now' }]);
  const routes = { [route]: first, 'GET /repos/wimdotgg/groundwork/pulls?base=epic%2F3&page=2&per_page=100&state=closed': second };
  const { facts, calls } = await pairCollect('landing', 'same', routes);
  assert.deepEqual(facts.pair.children, [{ number: 10, title: 'feat: one' }, { number: 11, title: 'fix: two' }]);
  assert.ok(calls.includes('/repos/wimdotgg/groundwork/pulls?base=epic%2F3&page=2&per_page=100&state=closed'));
  routes['GET /repos/wimdotgg/groundwork/pulls?base=epic%2F3&page=2&per_page=100&state=closed'] = { status: 500, data: { message: 'later page failed' }, headers: {} };
  await assert.rejects(pairCollect('landing', 'same', routes), /merged child PRs of epic\/3 could not be read completely.*later page failed.*rerun the check/);
});

test('collect wiring: plan, sync, landing, branchless child and unrelated branch', async () => {
  for (const kind of ['plan', 'sync', 'landing']) for (const mode of ['same', 'fork', 'wrong']) {
    if (kind === 'sync' && mode === 'same') continue;
    const { facts, calls } = await pairCollect(kind, mode);
    assert.equal(facts.pair?.kind, kind);
    if (mode !== 'same') assert.ok(!calls.some((call) => call.includes('/contents/') || call.includes('/files')));
    if (kind === 'plan' && mode === 'same') assert.equal(facts.files[0].filename, 'docs/plans/3.md');
    if (kind === 'landing' && mode === 'same') assert.equal(facts.pair.planExists, true);
  }
  const missing = await pairCollect('landing', 'missing');
  assert.equal(missing.facts.pair.planExists, false); assert.equal(evaluate(missing.facts, config).conclusion, 'fail');
  assert.ok(missing.calls.includes('/repos/wimdotgg/groundwork/contents/docs%2Fplans%2F3.md?ref=abc'));
  await assert.rejects(pairCollect('plan', 'no-base'), /no string base.ref/);
  for (const [branch, expectedBase] of [['3', 'epic/3'], ['9', 'main']]) {
    const testCase = structuredClone(cases.find((entry) => entry.description.startsWith('end-to-end: ready PR')));
    testCase.routes[`GET /repos/wimdotgg/groundwork/git/ref/heads/epic/${branch}`] = { status: 200, data: { object: { sha: branch } }, headers: {} };
    assert.equal((await factsFor(testCase)).expectedBase, expectedBase);
  }
});

const UPDATE_TYPE_CASES = [
  ['single patch pair', 'Bump a from 1.2.3 to 1.2.4', '', 'patch'],
  ['single minor pair', 'Bump a from 1.2.3 to 1.3.0', '', 'minor'],
  ['single major pair', 'Bump a from 1.2.3 to 2.0.0', '', 'major'],
  ['largest pair wins across title and body', 'Bump a from 1.0.0 to 1.0.1', '| Package | From | To |\n| b | 3.1.0 | 4.0.0 |', 'major'],
  ['v prefix, code spans and a trailing period', 'Bumps a from `v1.2.3` to `v1.4.0`.', '', 'minor'],
  ['two-part versions', 'Bump a from 2.1 to 3.0', '', 'major'],
  ['prerelease suffix', 'Bump a from 1.2.3-beta.1 to 1.2.3', '', 'patch'],
  ['pairs that are not versions are ignored', 'Bump a from 1.0.0 to 1.1.0 and migrate from express to fastify', '', 'minor'],
  ['no version pair is unknown and fails closed', 'Bump a', 'no pairs here', 'major'],
  ['link syntax around versions', 'Updates [a](https://x.test) from [1.0.0](https://y.test) to [1.2.0](https://z.test)', '', 'minor'],
  ['From/To table rows', 'Bump the group', '| Package | From | To |\n| --- | --- | --- |\n| [a](https://x.test) | `1.0.0` | `1.0.1` |\n| b | `2.0.0` | `3.0.0` |', 'major'],
  ['table rows without a From/To header are not read', 'Bump a from 1.0.0 to 1.0.1', '| a | 1.0.0 | 9.0.0 |', 'patch'],
  ['a digit-led pair that does not parse is major', 'Bump a from 1.0.0 to 1.0.1', 'from 2fa to 3ds', 'major'],
  ['HTML tags around versions', 'from <code>1.0.0</code> to <code>1.1.0</code>', '', 'minor'],
];

for (const [description, title, body, expected] of UPDATE_TYPE_CASES) {
  test(`dependabotUpdateType: ${description}`, () => {
    const entry = { 'dependency-name': 'x', ...(description.startsWith('a digit-led') ? {} : { 'update-type': `version-update:semver-${expected}` }) };
    const messages = description.startsWith('no version pair') ? ['no trailer'] : [trailerMessage([entry])];
    assert.equal(dependabotUpdateType(title, body, messages), expected);
    if (description.startsWith('no version pair')) return;
    const pairSeverity = description.startsWith('a digit-led') ? 'patch' : expected;
    for (const severity of ['patch', 'minor', 'major']) assert.equal(dependabotUpdateType(title, body, [trailerMessage([{ 'dependency-name': 'x', 'update-type': `version-update:semver-${severity}` }])]), severity === pairSeverity ? severity : 'major');
  });
}

export function trailerMessage(entries) {
  const lines = entries.flatMap((entry) => Object.entries(entry).map(([key, value], index) => `${index === 0 ? '- ' : '  '}${key}: ${value}`));
  return ['---', 'updated-dependencies:', ...lines, '...', '', 'Signed-off-by: dependabot[bot] <support@github.com>'].join('\n');
}

export function quotedMajorCase() {
  const title = 'build: bump the minor-and-patch group across 1 directory with 5 updates';
  const body = [
    '| Package | From | To |', '| --- | --- | --- |',
    '| actions/setup-node | 7.1.0 | 7.2.0 |', '| actions/checkout | 3.3.0 | 3.4.0 |',
    '| example/patch | 5.0.0 | 5.0.2 |', '| example/minor | 0.8.1 | 0.9.2 |', '| example/other-patch | 5.0.0 | 5.0.1 |',
    '<details>', '<summary>Release notes</summary>', '<p>bump actions/setup-node from 6 to 7</p>', '</details>',
  ].join('\n');
  const entries = [
    { 'dependency-name': 'actions/setup-node', 'dependency-version': '7.2.0', 'dependency-type': 'direct:production', 'update-type': 'version-update:semver-minor', 'dependency-group': 'minor-and-patch' },
    { 'dependency-name': 'actions/checkout', 'dependency-version': '3.4.0', 'dependency-type': 'direct:production', 'update-type': 'version-update:semver-minor', 'dependency-group': 'minor-and-patch' },
    { 'dependency-name': 'example/patch', 'dependency-version': '5.0.2', 'dependency-type': 'direct:production', 'update-type': 'version-update:semver-patch', 'dependency-group': 'minor-and-patch' },
    { 'dependency-name': 'example/minor', 'dependency-version': '0.9.2', 'dependency-type': 'direct:production', 'update-type': 'version-update:semver-minor', 'dependency-group': 'minor-and-patch' },
    { 'dependency-name': 'example/other-patch', 'dependency-version': '5.0.1', 'dependency-type': 'direct:production', 'update-type': 'version-update:semver-patch', 'dependency-group': 'minor-and-patch' },
  ];
  return ['#333 quoted majors', title, body, [`${title}\n\n${body}\n\n${trailerMessage(entries)}`], 'minor'];
}
const checkCase = ([, title, body, messages, expected]) => assert.equal(dependabotUpdateType(title, body, messages), expected);
test('#333-shaped quoted majors do not override minor trailers', () => checkCase(quotedMajorCase()));

export function shaOnlyCase() {
  const title = 'build: bump actions/checkout from 3d3c42e to a1b0c9d', body = '<details><summary>Release notes</summary><p>bump actions/checkout from 1.2.0 to 1.3.0</p></details>';
  const entries = [{ 'dependency-name': 'actions/checkout', 'dependency-version': 'a1b0c9d', 'dependency-type': 'direct:production' }];
  return ['SHA-only update', title, body, [trailerMessage(entries)], 'major'];
}
test('SHA-only update without update-type fails closed', () => checkCase(shaOnlyCase()));

const execute = promisify(execFile);

const validTrailer = (type = 'minor', name = 'x') => trailerMessage([{ 'dependency-name': name, 'update-type': `version-update:semver-${type}` }]);
export const trailerCases = [
  ['#322 group without a table', 'bump the minor-and-patch group', '', [validTrailer()], 'minor'],
  ['mixed entry without update-type', 'bump x', '', [trailerMessage([{ 'dependency-name': 'x', 'update-type': 'version-update:semver-minor' }, { 'dependency-name': 'y' }])], 'major'],
  ['absent trailer', 'bump x', '', ['no trailer'], 'major'],
  ['missing trailer terminator', 'bump x', '', [validTrailer().replace('\n...', '')], 'major'],
  ['unknown severity', 'bump x', '', [validTrailer().replace('semver-minor', 'semver-unknown')], 'major'],
  ['duplicate update-type', 'bump x', '', [validTrailer().replace('  update-type: version-update:semver-minor', '  update-type: version-update:semver-minor\n  update-type: version-update:semver-minor')], 'major'],
  ['two trailers', 'bump x', '', [`${validTrailer()}\n${validTrailer()}`], 'major'],
  ['empty commit set', 'bump x', '', [], 'major'],
  ['second commit without trailer', 'bump x', '', [validTrailer('patch'), 'no trailer'], 'major'],
  ['near-miss major header beside a valid minor trailer', 'bump x', '', [`${validTrailer('minor')}\n---\nupdated-dependencies: \n- dependency-name: y\n  update-type: version-update:semver-major\n...`], 'major'],
  ['major entry after the trailer terminator', 'bump x', '', [`${validTrailer('minor')}\n- dependency-name: y\n  update-type: version-update:semver-major`], 'major'], ['update-type first after the trailer terminator', 'bump x', '', [`${validTrailer('minor')}\n- update-type: version-update:semver-major\n  dependency-name: y`], 'major'],
  ['title higher than trailer', 'bump x from 1.0.0 to 2.0.0', '', [validTrailer()], 'major'],
  ['title lower than trailer', 'bump x from 1.0.0 to 1.0.1', '', [validTrailer()], 'major'],
  ['table disagreement', 'bump x', '| Package | From | To |\n| x | 1.0.0 | 2.0.0 |', [validTrailer()], 'major'],
  ['table in details ignored', 'bump x', '<details>\n| Package | From | To |\n| x | 1.0.0 | 2.0.0 |', [validTrailer()], 'minor'],
  ['group name alone', 'bump the minor-and-patch group', '', ['no trailer'], 'major'],
  ['quoted scoped name and CRLF', 'bump @types/node', '', [validTrailer('patch', '"@types/node"').replaceAll('\n', '\r\n')], 'patch'],
];
for (const [description, title, body, messages, expected] of trailerCases)
  test(`commit trailers: ${description}`, () => assert.equal(dependabotUpdateType(title, body, messages), expected));

test('collect reads commit messages with exactly one commits call', async () => {
  const testCase = structuredClone(cases.find((entry) => entry.description.startsWith('end-to-end: Dependabot minor update with dependencies applied by Dependabot')));
  const calls = [], facts = await factsFor(testCase, calls);
  assert.match(facts.commitMessages[0], /updated-dependencies:/); assert.equal(calls.filter((call) => call.includes('/pulls/7/commits')).length, 1);
});

test('#322 and #333 pass evaluate with minor trailer evidence; 250 commits are refused', () => {
  const base = cases.find((entry) => entry.description === 'dependabot exemption: grouped minor and patch updates -> pass').facts;
  const group = withDefaults(structuredClone(base), ['minor']);
  assert.match(evaluate(group, config).details, /Exempt: minor/);
  const types = ['minor', 'minor', 'patch', 'minor', 'patch'], names = ['actions/setup-node', 'actions/checkout', 'c', 'd', 'e'];
  const entries = types.map((type, index) => ({ 'dependency-name': names[index], 'update-type': `version-update:semver-${type}` }));
  const rows = types.map((type, index) => `| ${names[index]} | 1.0.0 | ${type === 'minor' ? '1.1.0' : '1.0.1'} |`);
  Object.assign(group.pr, { title: 'build: bump the minor-and-patch group across 1 directory with 5 updates',
    body: `| Package | From | To |\n${rows.join('\n')}\n<details>bump actions/setup-node from 6 to 7</details>` });
  group.commitMessages = [trailerMessage(entries)];
  assert.match(evaluate(group, config).details, /Exempt: minor/);
  group.commitAuthors = Array(250).fill('dependabot[bot]'); group.commitMessages = Array(250).fill(validTrailer());
  const refused = evaluate(group, config); assert.equal(refused.conclusion, 'fail');
  assert.match(refused.errors.join('\n'), /250 commits.*split the PR.*Closes #N/);
});
const ORDINARY_BODY = `Closes #8\n\n## Evidence\n| Criterion | Evidence |\n|---|---|\n| AC1 | run 1 |\n| AC2 | run 2 |\n\n## State (checkpoint 1)\n${
  ['Done', 'In progress', 'Next', 'Proven', 'Unproven', 'Rejected', 'Gotchas', 'Open'].map((field) => `${field}: none`).join('\n')}`;
test('foreign commits are named, real majors avoid exemption refusal, and valid Chore issues decide', () => {
  const foreign = cases.find((entry) => entry.description === 'dependabot commits: a human commit among them -> exemption refused, fail'), major = cases.find((entry) => entry.description.startsWith('dependabot rename: a major update is judged'));
  assert.match(evaluate(withDefaults(structuredClone(foreign.facts), foreign.commitTypes), config).errors.join('\n'), /commit 2.*`wimdotgg-agent\[bot\]`/); assert.doesNotMatch(evaluate(withDefaults(structuredClone(major.facts), major.commitTypes), config).errors.join('\n'), /exemption refused/);
  const base = structuredClone(cases.find((entry) => entry.description === 'dependabot issue type: Closes a Chore issue -> pass').facts); Object.assign(base.pr, { title: 'build(deps): bump x from 1.2.3 to 1.3.0', body: ORDINARY_BODY });
  for (const scenario of [{ commitAuthors: ['dependabot[bot]', 'human'], commitMessages: [validTrailer(), validTrailer()] }, { renamedBy: ['human'] }, { commitAuthors: Array(250).fill('dependabot[bot]'), commitMessages: Array(250).fill(validTrailer()) }]) {
    const facts = Object.assign(withDefaults(structuredClone(base)), { commitAuthors: ['dependabot[bot]'], commitMessages: [validTrailer()], renamedBy: [] }, scenario);
    const result = evaluate(facts, config); assert.equal(result.conclusion, 'pass'); assert.doesNotMatch(result.details, /Exempt/);
    facts.pr.body = 'Closes #8';
    assert.deepEqual(evaluate(facts, config).errors, scenario.renamedBy ? [] : ['## Evidence section is missing', '## State section is missing']);
  }
});

test('#570: only a commit that GitHub verified and Dependabot pushed is its own, into main and into epic/334', async () => {
  const minor = cases.find((entry) => entry.description.startsWith('end-to-end: Dependabot minor update with dependencies applied by Dependabot'));
  const factsOf = (base, commit, activity) => {
    const testCase = structuredClone(minor);
    testCase.routes['GET /repos/wimdotgg/groundwork/pulls/7'].data.base = { ref: base };
    Object.assign(testCase.routes[COMMITS].data[0], commit);
    return factsFor(Object.assign(testCase, { routes: { ...testCase.routes, [ACTIVITY]: activity } }));
  };
  const byMail = { author: { email: '49699333+dependabot[bot]@users.noreply.github.com' } };
  for (const base of ['main', 'epic/334']) {
    assert.equal(evaluate(await factsOf(base, {}, ok([pushedBy(BOT)])), config).conclusion, 'pass');
    for (const [commit, login] of [[{ author: null, commit: byMail }, BOT], [{ commit: { ...byMail, verification: { verified: false } } }, BOT],
      [{}, 'wimdotgg-agent[bot]'], [{ sha: 'b'.repeat(40) }, BOT]]) {
      const { errors } = evaluate(await factsOf(base, commit, ok([pushedBy(login)])), config);
      assert.match(errors[0], /commit 1 `(?:a{40}|b{40})` by `unknown` is not proven.*move that change to its own PR with an issue.*`@dependabot rebase`/);
      assert.equal(errors[1], 'No closing reference: the body needs exactly one `Closes #N`');
    }
  }
  for (const activity of [{ status: 403, data: {}, headers: {} }, ok([{ actor: { login: BOT } }])]) await assert.rejects(factsOf('main', {}, activity));
});

test('#570 AC4: the release App is exempt only for a release branch of this repository into main', () => {
  const { facts } = cases.find((entry) => entry.description === 'automated exemption: valid automated by the release bot -> pass');
  assert.equal(evaluate(withDefaults(structuredClone(facts)), config).conclusion, 'pass');
  for (const change of [{ baseRef: 'epic/3' }, { headRef: 'issue/5' }, { headRepo: 'fork/groundwork' }]) {
    const moved = withDefaults(structuredClone(facts));
    Object.assign(moved.pr, change);
    assert.equal(evaluate(moved, config).conclusion, 'fail', JSON.stringify(change));
  }
});

test('major and unclear refusals name the cause and the Chore-issue next step', () => {
  const base = cases.find((entry) => entry.description === 'dependabot exemption: minor update -> pass without an issue').facts;
  for (const [messages, cause] of [[[validTrailer('major')], /dependency `x` has a major update-type/], [['no trailer'], /unclear/]]) {
    const facts = withDefaults(structuredClone(base)); facts.commitMessages = messages; facts.pr.title = 'bump x';
    const errors = evaluate(facts, config).errors.join('\n'); assert.match(errors, cause); assert.match(errors, /edit the PR body to add `Closes #N` for a Chore issue/);
  }
});

test('landingSquashMessage returns only deliberate Release notes and survives a real Git commit', async (t) => {
  for (const [body, notes] of [['', ''], ['Epic: #3\n## Release notes\n- Added the lane.', '- Added the lane.'],
    ['## Release notes\n- Kept.\n## Evidence\nno\n## State\nDone: no\n## Review log\nno\n---\nAgent: a/b · session s1', '- Kept.']]) {
    assert.deepEqual(landingSquashMessage({ number: 7, title: 'feat: land', body }), { subject: 'feat: land (#7)', body: notes });
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'landing-message-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const git = async (...args) => (await execute('git', args, { cwd: dir })).stdout.trim();
  await git('init'); await git('config', 'user.name', 'Test'); await git('config', 'user.email', 'test@example.com');
  await writeFile(path.join(dir, 'file'), 'x'); await git('add', 'file');
  const message = landingSquashMessage({ number: 7, title: 'feat: land', body: '## Release notes\n- One clean note.' });
  await git('commit', '-m', message.subject, '-m', message.body);
  assert.equal(await git('log', '-1', '--format=%B'), `${message.subject}\n\n${message.body}`);
});

test('landing Release notes reject release-please controls and planning residue', () => {
  const lines = ['## Release notes\n- a\n## Release notes\n- b', '## Release notes\n### Evidence', '## Release notes\nDone: x',
    '## Release notes\nCheckpoint 2 · now', '## Release notes\nfeat: split', '## Release notes\nRelease-As: 2.0.0',
    '## Release notes\nfeat(api v2): split', '## Release notes\nfeat(api v2)!: split', '## Release notes\n### Evidence:\nlog',
    '## Release notes\n### Evidence ###\nlog', '## Release notes\ntext\n  ### Evidence\nlog', '## Release notes\n**Evidence**\nlog',
    '## Release notes\nEvidence\n---', '## Release notes\n| **AC1** | log |', '## Release notes\n| AC1, AC2 | log |',
    '## Release notes\n  Checkpoint 2 · now', '## Release notes\nBREAKING-CHANGE: x', '<!-- BEGIN_COMMIT_OVERRIDE -->',
    'Note!: rerun setup.', 'API(v2)!: x', 'Note: x', 'deps: bump', 'Release-As #9.0.0', 'BREAKING CHANGE #x', '**Evidence:**',
    '1. Evidence', '- ### Evidence', '> ### Evidence', 'What changed\n---', 'a | b\n---|---', '- Checkpoint 2 · now',
    '**Checkpoint 2** · now', '- Agent: a/b · session s', 'setup(foo, bar()) now works.', 'a plain prose line',
    '  an indented continuation line', '- Evidence', '- Evidence: log', '- Next: ship it', '- `Evidence`: log', '- AC1 done',
    '- E2 done', '- 1. Evidence', '- 1) Evidence', '- BREAKING CHANGE: x', '- Release-As: 9.9.9',
    '- Missing guard: fixed in 1a2b3c4', '- R1: answered: known limit', '- [ ] `npm test`: pass', '- [x] AC1 done',
    '- [x] Evidence: log', '- Problem: x', '- Change: x', '- Epic plan: x', '- Risk: high', '- Rollback: revert',
    '- ```js\n- const x\n- ```', '- ```text hidden words'];
  for (const body of lines) {
    const input = pair('landing');
    input.facts.pr.body = `Epic: #3\n${body.startsWith('##') || body.startsWith('<!--') ? body : `## Release notes\n${body}`}`;
    assert.equal(evaluate(input.facts, config).conclusion, 'fail', body);
  }
  const repeated = pair('landing'); repeated.facts.pr.body = 'Epic: #3\n## Release notes\n- a\n## Release notes\n- b';
  assert.match(evaluate(repeated.facts, config).errors.join('\n'), /repeats ## Release notes/);
  for (const title of ['docs: land release-as whatever', 'docs: land breaking change whatever', 'docs: land breaking-change whatever',
    'docs: land BEGIN_NESTED_COMMIT feat: y END_NESTED_COMMIT']) {
    const input = pair('landing'); input.facts.pr.title = title;
    assert.equal(evaluate(input.facts, config).conclusion, 'fail', title);
  }
  const control = pair('landing'); control.facts.pr.body = 'Epic: #3\n## Release notes\n- BREAKING CHANGE: x';
  assert.match(evaluate(control.facts, config).errors.join('\n'), /release footer.*`!` in the landing title, not in the notes/);
});

test('landing Release notes allow safe bullets and links', () => {
  for (const notes of ['- State machine added\n- Added: lanes\n- See [the plan](https://example.test/plan) with `inline code`.',
    '- See [the plan](https://example.test/plan).', '- [The plan](https://example.test/plan) changed', '- Note!: x', '- feat: x', '- setup(foo, bar()) now works.', '- ```x``` text']) {
    const input = pair('landing'); input.facts.pr.body = `Epic: #3\n## Release notes\n${notes}`;
    assert.equal(evaluate(input.facts, config).conclusion, 'pass', notes);
  }
});

test('landing Release notes refuse every hidden comment or fence line', () => {
  const cases = [
    ['<!-- Release-As: 2.0.0 -->', '<!-- Release-As: 2.0.0 -->'],
    ['<!-- Closes #3 -->', '<!-- Closes #3 -->'],
    ['```', '```\n- hidden\n```'],
    ['- Added `code`. <!-- hidden -->', '- Added `code`. <!-- hidden -->'],
    ['<!-- hidden', '<!-- hidden'],
  ];
  for (const [line, text] of cases) {
    const input = pair('landing');
    input.facts.pr.body = `Epic: #3\n## Release notes\n- Added the lane board.\n${text}`;
    const errors = evaluate(input.facts, config).errors, quoted = line.replaceAll('`', "'");
    assert.ok(errors.some((error) => error.includes(`Landing Release notes line \`${quoted}\` contains a comment or fence`)
      && error.includes('rewrite it like `- Added the lane board.`')), line);
  }
});

test('landing Release notes keep source offsets after multi-line hidden blocks', () => {
  const prefix = 'Epic: #3\n<!-- outside\ncomment -->\n```\noutside\n```\n## Release notes\n- Added the lane board.\n';
  for (const [suffix, line] of [['', null], ['<!-- hidden\nnote -->', '<!-- hidden'], ['<!-- hidden -->\n## State\nDone: x', '<!-- hidden -->']]) {
    const input = pair('landing'); input.facts.pr.body = `${prefix}${suffix}`;
    const result = evaluate(input.facts, config);
    if (line === null) assert.equal(result.conclusion, 'pass');
    else assert.ok(result.errors.some((error) => error.includes(`Landing Release notes line \`${line}\` contains a comment or fence`)), suffix);
  }
});

test('landing Release notes ignore outside comments and footer groundwork markers', () => {
  for (const body of [
    'Epic: #3\n<!-- Closes #4 -->\n## Release notes\n- Added the lane board.',
    'Epic: #3\n## Release notes\n- Added the lane board.\n\n---\nAgent: a/b · session s1\n<!-- groundwork:released -->',
  ]) {
    const input = pair('landing'); input.facts.pr.body = body;
    assert.equal(evaluate(input.facts, config).conclusion, 'pass', body);
  }
});

test('landing squash rejects closing keywords after backticks are removed', () => {
  for (const [title, note] of [['docs: update `Closes #3`', ''], ['docs: update Epic', '`Closes #3`'], ['docs: update Epic', 'closes GH-3'],
    ['docs: land <!-- closes #3 -->', ''], ['docs: land <!<!---- closes #3 --->->', ''], ['docs: update Epic', 'This closes\n#3'],
    ['docs: update Epic', '~~Closes~~ #3'], ['docs: update Epic', 'Closes --!> #3'], ['docs: update Epic', 'Closes <!----!> #3']]) {
    const input = pair('landing'); Object.assign(input.facts.pr, { title, body: `Epic: #3\n## Release notes\n${note}` });
    assert.match(evaluate(input.facts, config).errors.join('\n'), /closing keyword.*remove.*main.*close/);
  }
});

test('PR missing Evidence and State explain an unclosed comment; draft State stays a warning', () => {
  for (const section of ['Evidence', 'State']) {
    const input = structuredClone(BASES.standalone.facts);
    input.pr.body = input.pr.body.replace(`## ${section}`, `<!-- hidden\n## ${section}`);
    const line = input.pr.body.slice(0, input.pr.body.indexOf('<!-- hidden')).split('\n').length;
    const expected = `## ${section} section is missing: the unclosed comment on line ${line} hides it; close the comment with --> before that heading.`;
    const result = evaluate(input, config);
    assert.ok(result.errors.includes(expected), `${section}: ${result.errors.join(' | ')}`);
    if (section === 'Evidence') continue;
    input.pr.draft = true;
    const draft = evaluate(input, config);
    assert.ok(draft.warnings.includes(expected)); assert.ok(!draft.errors.includes(expected));
  }
});

test('landing without a children array fails closed', () => {
  const input = pair('landing'); delete input.facts.pair.children;
  assert.match(evaluate(input.facts, config).errors.join('\n'), /merged child PRs were not read; rerun the check/);
});

test('landing Release notes reject copied Evidence rows and State footers', () => {
  for (const note of ['| AC1 | done |', 'Agent: a/b · session s1', '  Agent: a/b · session s1']) {
    const input = pair('landing'); input.facts.pr.body = `Epic: #3\n## Release notes\n${note}`;
    assert.match(evaluate(input.facts, config).errors.join('\n'), /bullets only.*rewrite it like `- Added the lane board\.`/);
  }
});

test('landing State-field error names the offending line', () => {
  const input = pair('landing'); input.facts.pr.body = 'Epic: #3\n## Release notes\nNext: ship it';
  assert.ok(evaluate(input.facts, config).errors.some((error) => error.includes('`Next: ship it`')));
});

test('mergeMethod covers every branch pair and details never choose rebase or force', () => {
  for (const [headRef, baseRef, expected] of [['sync/3', 'epic/3', 'merge'], ['plan/3', 'epic/3', 'squash'],
    ['issue/9', 'epic/3', 'squash'], ['epic/3', 'main', 'squash'], ['issue/9', 'main', 'squash'], ['other', 'main', null]]) {
    assert.equal(mergeMethod({ headRef, baseRef }), expected);
    assert.ok(!['rebase', 'force'].includes(expected));
  }
  assert.match(evaluate(BASES.sync.facts, config).details, /Merge method: merge commit/);
  assert.match(evaluate(BASES.child.facts, config).details, /Merge method: squash/);
  assert.ok(!evaluate(BASES.standalone.facts, config).details.includes('Merge method'));
});

async function syncRepository(t, kind) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sync-test-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const git = async (...args) => (await execute('git', args, { cwd: dir })).stdout.trim();
  const commit = async (file, text, message) => {
    await writeFile(path.join(dir, file), text);
    await git('add', '.'); await git('commit', '-m', message);
  };
  await git('init', '-b', 'main'); await git('config', 'user.name', 'Test'); await git('config', 'user.email', 'test@example.com');
  const clash = kind === 'conflict' || kind === 'nul', content = (side) => kind === 'nul' ? Buffer.from(`${side}\0\n`) : `${side}\n`;
  await commit('file.txt', content('base'), 'base');
  await git('checkout', '-b', 'epic/3');
  if (kind !== 'clean') await commit(clash ? 'file.txt' : `${kind}.txt`, content('epic'), 'epic');
  await git('checkout', 'main');
  if (kind !== 'clean') await commit(clash ? 'file.txt' : `${kind}-main.txt`, content('main'), 'main');
  await git('checkout', 'epic/3'); await git('checkout', '-b', 'sync/3');
  if (clash) await assert.rejects(git('merge', 'main'), (error) => error.code === 1);
  else if (kind !== 'clean') await git('merge', 'main');
  if (clash) await commit('file.txt', content('resolved'), 'resolve');
  if (kind === 'extra') await commit('manual.txt', 'extra\n', 'extra');
  if (kind === 'multiple') {
    const tree = await git('rev-parse', 'HEAD^{tree}'), first = await git('rev-parse', 'epic/3'), main = await git('rev-parse', 'main');
    const other = await git('commit-tree', tree, '-p', first, '-p', main, '-m', 'other'); await git('update-ref', 'refs/heads/epic/3', other);
  }
  return { dir, git, headSha: await git('rev-parse', 'HEAD') };
}
for (const kind of ['clean', 'both']) {
  test(`sync real Git: ${kind} merge`, async (t) => {
    const { dir, headSha } = await syncRepository(t, kind), result = await measureSyncMerge({ remoteUrl: dir, epic: 3, headSha });
    assert.deepEqual([result.changed, result.conflicted], [[], []]);
    assert.match(result.gitVersion, /^git version/);
  });
}
test('sync real Git: conflicted merge and extra file', async (t) => {
  const conflict = await syncRepository(t, 'conflict'), result = await measureSyncMerge({ remoteUrl: conflict.dir, epic: 3, headSha: conflict.headSha });
  assert.deepEqual(result.conflicted, ['file.txt']); assert.deepEqual(result.changed, [{ path: 'file.txt', lines: 6 }]);
  const nul = await syncRepository(t, 'nul'), counted = await measureSyncMerge({ remoteUrl: nul.dir, epic: 3, headSha: nul.headSha });
  assert.ok(counted.changed[0].lines > 0);
  const extra = await syncRepository(t, 'extra'), measured = await measureSyncMerge({ remoteUrl: extra.dir, epic: 3, headSha: extra.headSha });
  assert.deepEqual(measured.changed, [{ path: 'manual.txt', lines: 1 }]);
});
test('sync real Git: missing ref throws', async (t) => {
  const { dir, git, headSha } = await syncRepository(t, 'clean'); await git('branch', '-D', 'epic/3');
  await assert.rejects(measureSyncMerge({ remoteUrl: dir, epic: 3, headSha }), /fetch refs failed/);
  const token = 'secret-token', encoded = Buffer.from(`x-access-token:${token}`).toString('base64');
  const error = await measureSyncMerge({ remoteUrl: `${dir}/${token}/${encoded}`, epic: 3, headSha, token }).catch((failure) => failure);
  assert.ok(!error.message.includes(token) && !error.message.includes(encoded));
});
test('sync real Git: multiple merge-bases throw', async (t) => {
  const { dir, headSha } = await syncRepository(t, 'multiple'); await assert.rejects(measureSyncMerge({ remoteUrl: dir, epic: 3, headSha }), /merge-base epic returned 2/);
});

test('#413 AC1: a child of a label-marked Epic is expected on the Epic branch', async () => {
  const testCase = structuredClone(cases.find((entry) => entry.description.startsWith('end-to-end: ready PR')));
  for (const { data } of Object.values(testCase.routes)) {
    if (data?.type) Object.assign(data, { type: null, labels: [...data.labels, { name: `type:${data.type.name.toLowerCase()}` }] });
  }
  testCase.routes['GET /repos/wimdotgg/groundwork/git/ref/heads/epic/3'] = ok({ object: { sha: 'epic-sha' } });
  assert.equal((await factsFor(testCase, undefined, { ...config, issueTypeLabels: { 'type:epic': 'Epic', 'type:feature': 'Feature' } })).expectedBase, 'epic/3');
});

test('#537 AC2, AC5: collect reads the baseline from its own checkout, refuses a listed closing reference and rejects a broken one', async (t) => {
  const at = await mkdtemp(path.join(os.tmpdir(), 'adoption-pr-'));
  t.after(() => rm(at, { recursive: true, force: true }));
  await cp(path.join(root, '.github', 'groundwork'), path.join(at, '.github', 'groundwork'), { recursive: true });
  const manifest = path.join(at, '.github', 'groundwork', 'adoption.json');
  const listing = (number) => writeFile(manifest, `{"schemaVersion":1,"adoptedAt":"2026-02-01T00:00:00Z","issues":[{"number":${number}}]}`);
  await listing(3);
  assert.equal((await pairCollect('plan', 'same', {}, at)).facts.pair.issue.adoption, 'baselined');
  // Two closing references load no issue, so an exempt PR is judged on the listed numbers.
  const repo = '/repos/wimdotgg/groundwork', user = { login: 'dependabot[bot]' };
  const routes = {
    [`GET ${repo}/pulls/7`]: ok({ head: { sha: 'abc' }, base: { ref: 'main' } }),
    [`GET ${repo}/issues/7`]: ok({ title: 'build(deps): bump x from 1.2.3 to 1.3.0', body: 'Closes #5\nCloses #6', labels: [{ name: 'dependencies' }] }),
    [`GET ${repo}/issues/7/timeline?per_page=100`]: ok([{ event: 'labeled', label: { name: 'dependencies' }, actor: user }]), [COMMITS]: ok([{ sha: PUSHED, author: user, commit: { message: validTrailer(), verification: { verified: true } } }]), [ACTIVITY]: ok([pushedBy(BOT)]),
  };
  const pull_request = { number: 7, user, head: { ref: 'dependabot/npm_and_yarn/x-1.3.0', sha: 'abc', repo: { full_name: 'wimdotgg/groundwork' } } };
  const judge = async (number) => {
    await listing(number);
    const facts = await collect({ eventName: 'pull_request', payload: { pull_request }, env: {}, repo: REPO, client: createFixtureClient(routes), config, root: at });
    return evaluateMetadata({ ...facts, gate: { prUrl: 'https://github.com/wimdotgg/groundwork/pull/7' } }, config);
  };
  assert.deepEqual((await judge(6)).failures.map((failure) => failure.what), ['Issue #6 is in the adoption baseline.']);
  assert.equal((await judge(9)).conclusion, 'pass');
  await writeFile(manifest, '{');
  await assert.rejects(pairCollect('plan', 'same', {}, at), /adoption\.json is not valid JSON/);
});

test('#409: a trusted PR from before the adoption keeps its branch name, and every other rule stays', async (t) => {
  const at = await mkdtemp(path.join(os.tmpdir(), 'old-pr-'));
  t.after(() => rm(at, { recursive: true, force: true }));
  await cp(path.join(root, '.github', 'groundwork'), path.join(at, '.github', 'groundwork'), { recursive: true });
  const manifest = path.join(at, '.github', 'groundwork', 'adoption.json');
  const adopt = (adoptedAt) => writeFile(manifest, JSON.stringify({ schemaVersion: 1, adoptedAt, issues: [] }));
  const ready = cases.find((entry) => entry.description.startsWith('end-to-end: ready PR'));
  const calls = [];
  const judge = async ({ created = '2026-01-10T00:00:00Z', author = 'wianvdm', head = {}, base = 'main', action = 'opened', body = (text) => text, subIssues = 0 } = {}) => {
    const { routes, payload } = structuredClone(ready);
    const pull = payload.pull_request;
    Object.assign(pull, { user: { login: author }, head: { ...pull.head, ref: 'old-work', ...head } });
    const route = (name) => routes[`GET /repos/wimdotgg/groundwork/${name}`].data;
    Object.assign(route('pulls/7'), { head: { sha: pull.head.sha }, base: { ref: base }, created_at: created });
    route('issues/7').body = body(route('issues/7').body);
    route('issues/5').sub_issues_summary = { total: subIssues };
    route('issues/5/parent').body = epicBody;
    Object.assign(routes, { 'GET /repos/wimdotgg/groundwork/git/ref/heads/epic/3': { status: 404, data: {}, headers: {} }, 'GET /repos/wimdotgg/groundwork/git/ref/heads/main': ok({ object: { sha: 'main' } }) });
    const client = createFixtureClient(routes, { onCall: (call) => calls.push(call.path) });
    const facts = await collect({ eventName: 'pull_request', payload: { ...payload, action }, env: {}, repo: REPO, client, config, root: at });
    const gate = { prUrl: 'https://github.com/wimdotgg/groundwork/pull/7', epicState: 'open', epicPlan: null, openEpicPrs: [99], epicBranchExists: false, ownerExceptions: [] };
    const { failures } = evaluateMetadata({ ...facts, gate }, config);
    failures.forEach((failure) => assertVoice(failure));
    const kinds = failures.map((failure) => failure.kind);
    assert.equal(evaluate(facts, config).errors.some((error) => error.startsWith('Branch ')), kinds.includes('branch-name'), 'the old check and Gate agree');
    return kinds;
  };
  const ADOPTED = '2026-02-01T00:00:00Z', LATER = '2026-02-01T00:00:01Z', fork = { repo: { full_name: 'stranger/groundwork' } };
  await adopt(ADOPTED);
  for (const [name, options, expected] of [
    ['opened before', {}, []],
    ['opened in the second of the adoption', { created: ADOPTED }, []],
    ['opened a second later', { created: LATER }, ['branch-name']],
    ['reopened after the adoption', { action: 'reopened' }, []],
    ['with new commits', { action: 'synchronize', head: { sha: 'd4e5f6' } }, []],
    ['retargeted', { action: 'edited', base: 'epic/3' }, ['base-branch']],
    ['without a linked issue', { body: (text) => text.replace('Closes #5', 'No issue') }, ['closing-ref']],
    ['without evidence', { body: (text) => text.replace(/## Evidence[\s\S]*?(?=## State)/, '') }, ['evidence', 'state-section']],
    ['closing an issue with sub-issues', { subIssues: 2 }, ['grouping-issue']],
    ['of an outsider with a branch here', { author: 'stranger' }, ['branch-name']],
    ['of an outsider from a fork', { author: 'stranger', head: fork }, ['branch-name', 'fork-head']],
    ['of a trusted author from a fork', { head: fork }, ['fork-head']],
    ['of an unknown bot', { author: 'renovate[bot]' }, ['branch-name']],
    ['with an unreadable creation time', { created: 'soon' }, ['branch-name']],
    ['with a null creation time', { created: null }, ['branch-name']],
  ]) assert.deepEqual(await judge(options), expected, name);
  // The PR's own copy of the file, whatever it says, is never read: the checkout is the base.
  assert.deepEqual(await judge({ created: LATER }), ['branch-name']);
  assert.deepEqual(calls.filter((call) => call.includes('adoption')), []);
  await writeFile(manifest, '{');
  await assert.rejects(judge(), /adoption\.json is not valid JSON/);
  await rm(manifest);
  assert.deepEqual(await judge(), ['branch-name'], 'a project without the file');
});
