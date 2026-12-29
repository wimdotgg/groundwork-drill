import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFixtureClient } from '../lib/github.mjs';
import { loadConfig, repoRoot } from '../lib/config.mjs';
import { collect, evaluate } from './settings-plan.mjs';

const root = repoRoot(import.meta.url);
const configRoot = fileURLToPath(new URL('../lib/fixtures/config-root/', import.meta.url));
const cases = JSON.parse(await readFile(new URL('./fixtures/settings-plan.json', import.meta.url), 'utf8'));
const config = await loadConfig({ root: configRoot });
const REPO = { owner: 'wimdotgg', repo: 'groundwork' };
const TEMP_ROOT_TOKEN = '$TEMP_ROOT';

async function writePrFiles(directory, prFiles) {
  for (const [relativePath, content] of Object.entries(prFiles)) {
    const file = path.join(directory, '.github', 'groundwork', relativePath);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(content));
  }
}

async function factsFor(testCase, tempRoot) {
  if (testCase.facts) return testCase.facts;
  const client = testCase.routes ? createFixtureClient(testCase.routes) : undefined;
  const { eventName, payload } = testCase;
  const env = Object.fromEntries(Object.entries(testCase.env).map(([key, value]) => [key, value === TEMP_ROOT_TOKEN ? tempRoot : value]));
  return collect({ eventName, payload, env, repo: REPO, client, config, root });
}

async function runCase(testCase, tempRoot) {
  if (testCase.expected.throws) {
    await assert.rejects(factsFor(testCase, tempRoot), (error) => error.message.includes(testCase.expected.throws));
    return;
  }
  const result = evaluate(await factsFor(testCase, tempRoot), config);
  assert.equal(result.conclusion, testCase.expected.conclusion);
  for (const text of testCase.expected.errorsInclude) {
    assert.ok(result.errors.some((error) => error.includes(text)), `no error includes ${text}: ${result.errors.join(' | ')}`);
  }
  for (const text of testCase.expected.detailsInclude ?? []) {
    assert.ok(result.details.includes(text), `details lack ${text}:\n${result.details}`);
  }
  for (const text of testCase.expected.detailsExclude ?? []) {
    assert.ok(!result.details.includes(text), `details include ${JSON.stringify(text)}:\n${result.details}`);
  }
  if (testCase.expected.log) assert.deepEqual(result.log, testCase.expected.log);
  if (testCase.expected.conclusion !== 'fail') assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.actions, testCase.expected.actions ?? []);
}

for (const testCase of cases) {
  test(testCase.description, async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'settings-plan-'));
    try {
      await writePrFiles(tempRoot, testCase.prFiles ?? {});
      await runCase(testCase, tempRoot);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
}

const integration = (actorId, overrides) => ({ actor_type: 'Integration', actor_id: actorId, bypass_mode: 'always', ...overrides });
const PLACEHOLDER_ACTOR = integration('{{app-id:release}}');
const ORGANIZATION_ADMIN_ACTOR = { actor_type: 'OrganizationAdmin', actor_id: 1, bypass_mode: 'always' };
const PLAN_ONLY_CELL = '| differ (plan-only: App ID placeholder unresolved) |';

function bypassActorsLine(liveActors, desiredActors = [PLACEHOLDER_ACTOR]) {
  const ruleset = { name: 'tags', target: 'tag', enforcement: 'active', conditions: {}, rules: [] };
  const { details } = evaluate({
    eventName: 'pull_request', touched: true, repoKind: 'control', loadError: null, signals: {}, baseSettings: {},
    desired: { settings: {}, labels: [], rulesets: [{ ...ruleset, bypass_actors: desiredActors }] },
    live: { rulesets: { readable: true, value: [{ ...ruleset, bypass_actors: liveActors }] } },
  }, config);
  return details.split('\n').find((line) => line.startsWith('| rulesets | tags.bypass_actors |'));
}

test('C4 keeps extra Integration actors as ordinary drift', () => {
  const line = bypassActorsLine([integration(5796650), integration(123456)]);
  assert.ok(line.endsWith('| differ |'), line);
});

test('C4 marks plan-only when every live actor pairs with a desired one', () => {
  for (const [live, desired] of [
    [[integration(5796650)]],
    [[integration(1), integration(2)], [PLACEHOLDER_ACTOR, integration('{{app-id:admin}}')]],
    [[integration(2), { ...ORGANIZATION_ADMIN_ACTOR, actor_id: null }, integration(7)], [PLACEHOLDER_ACTOR, integration(7), ORGANIZATION_ADMIN_ACTOR]],
  ]) {
    const line = bypassActorsLine(live, desired);
    assert.ok(line.endsWith(PLAN_ONLY_CELL), line);
  }
});

test('C4 treats any other actor difference as ordinary drift', () => {
  for (const [live, desired] of [
    [[integration(1, { bypass_mode: 'pull_request' })]],
    [[integration(1, { actor_type: 'Team' })]],
    [[]],
    [[integration(1), integration(8)], [PLACEHOLDER_ACTOR, integration(7)]],
    [[integration(1), ORGANIZATION_ADMIN_ACTOR]],
    [[integration(1)], [PLACEHOLDER_ACTOR, ORGANIZATION_ADMIN_ACTOR]],
  ]) {
    const line = bypassActorsLine(live, desired);
    assert.ok(line.endsWith('| differ |'), line);
  }
});

test('#425 AC2, AC6: a name that no file declares is "not ours" without its value, and a twin of a declared name is drift', () => {
  const label = { name: 'bug', color: 'cc0000', description: '' };
  const live = { labels: { readable: true, value: [label, { ...label, name: 'Bug' }, { ...label, name: 'theirs' }] }, variables: { readable: true, value: [{ name: 'THEIRS', value: 'their-value' }] } };
  const { details } = evaluate({ eventName: 'pull_request', touched: true, repoKind: 'control', loadError: null, signals: {}, baseSettings: {}, desired: { settings: {}, labels: [label], rulesets: [] }, live }, config);
  for (const line of ['labels | theirs', 'variables | THEIRS']) assert.ok(details.includes(`\n| ${line} |  |  | not ours |`), details);
  assert.match(details, /^\| labels \| Bug \| "one of each name; the owner decides which one stays" \| "Bug" \| differ \|$/m);
  assert.doesNotMatch(details, /their-value|\| extra \|/);
});
