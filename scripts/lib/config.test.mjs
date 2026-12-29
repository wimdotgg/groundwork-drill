import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CONFIG_DIR, ConfigError, loadConfig, loadHotspots, repoRoot, withoutGroundworkOnlyKeys } from './config.mjs';

const realRoot = repoRoot(import.meta.url);

const LEGACY_LIMIT_KEYS = ['activeWorkers', 'reviewRounds', 'sameFailureAttempts', 'ciReruns'];

function fixtureConfig() {
  return {
    schemaVersion: 1,
    org: 'acme',
    controlRepo: 'control',
    accounts: { owner: 'acme-owner', agent: 'acme-agent' },
    apps: { admin: 'acme-admin', release: 'acme-release' },
    trustedAuthors: [
      { actor: 'owner', scope: 'any' },
      { actor: 'agent', scope: 'any' },
      { actor: 'app:admin', scope: 'issues' },
      { actor: 'app:release', scope: 'pull-requests' },
      { actor: 'dependabot[bot]', scope: 'pull-requests' },
    ],
    labelActors: {
      accepted: 'owner',
      'priority:*': 'owner',
      dependencies: 'dependabot[bot]',
      automated: 'app:release',
    },
    deploy: 'scripts',
    limits: Object.fromEntries([
      'hierarchyDepth', 'hierarchyDepthWithIntermediate', 'subIssuesPerParent', 'prChangedLines',
      'prFiles', 'tasksPerWorker', 'draftLeaseMinutes', 'claimWithoutPrMinutes',
      'stateLines', 'journalLines', 'resumeLines',
    ].map((key) => [key, 1])),
    sizeExcludeGlobs: ['**/*.lock'],
    generatedGlobs: [],
    testIntegrity: {
      testGlobs: ['**/*.test.*'],
      testDeclarationPatterns: ['\\bit\\s*\\('],
      suppressionPatterns: ['eslint-disable'],
      thresholdGlobs: [],
    },
  };
}

const realConfigJson = async () => fixtureConfig();

async function withTempRoot(files, run) {
  const root = await mkdtemp(path.join(tmpdir(), 'groundwork-config-'));
  try {
    await mkdir(path.join(root, CONFIG_DIR), { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      await writeFile(path.join(root, CONFIG_DIR, name), typeof content === 'string' ? content : JSON.stringify(content));
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function assertRejectsConfig(mutate, pattern) {
  const config = await realConfigJson();
  mutate(config);
  await withTempRoot({ 'config.json': config }, async (root) => {
    await assert.rejects(loadConfig({ root }), (error) => {
      assert.ok(error instanceof ConfigError);
      assert.match(error.message, pattern);
      assert.ok(error.file.endsWith('config.json'));
      assert.ok(!error.message.includes('\n'));
      return true;
    });
  });
}

test('CONFIG_DIR is the groundwork config directory', () => {
  assert.equal(CONFIG_DIR, '.github/groundwork');
});

test('loadConfig loads the real repository config with lower-cased logins', async () => {
  const config = await loadConfig({ root: realRoot });
  assert.equal(config.schemaVersion, 1);
  for (const login of [config.accounts.owner, config.accounts.agent, ...Object.values(config.apps)]) {
    assert.equal(login, login.toLowerCase());
  }
});

test('loadConfig loads a fixture config', async () => {
  await withTempRoot({ 'config.json': fixtureConfig() }, async (root) => {
    const config = await loadConfig({ root });
    assert.deepEqual(config.accounts, { owner: 'acme-owner', agent: 'acme-agent' });
    assert.equal(config.labelActors['priority:*'], 'owner');
  });
});

test('loadConfig lower-cases mixed-case logins, slugs and literal actors', async () => {
  const config = await realConfigJson();
  config.accounts = { owner: 'WianVDM', agent: 'Wimdotgg-Agent[bot]' };
  config.apps = { admin: 'Wimdotgg-Admin', release: 'wimdotgg-release' };
  config.trustedAuthors.push({ actor: 'Dependabot[bot]', scope: 'any' });
  await withTempRoot({ 'config.json': config }, async (root) => {
    const loaded = await loadConfig({ root });
    assert.deepEqual(loaded.accounts, { owner: 'wianvdm', agent: 'wimdotgg-agent[bot]' });
    assert.equal(loaded.apps.admin, 'wimdotgg-admin');
    assert.equal(loaded.trustedAuthors.at(-1).actor, 'dependabot[bot]');
  });
});

test('loadConfig rejects an unknown top-level key', async () => {
  await assertRejectsConfig((config) => { config.extra = 1; }, /unknown top-level key "extra"/);
});

test('loadConfig rejects a missing top-level key', async () => {
  await assertRejectsConfig((config) => { delete config.limits; }, /missing top-level key "limits"/);
});

test('loadConfig rejects a schemaVersion other than 1', async () => {
  await assertRejectsConfig((config) => { config.schemaVersion = 2; }, /schemaVersion must be 1/);
});

test('loadConfig rejects a pattern that does not compile', async () => {
  await assertRejectsConfig(
    (config) => { config.testIntegrity.suppressionPatterns.push('(unclosed'); },
    /does not compile: \(unclosed/,
  );
});

test('loadConfig rejects an unknown app ref in trustedAuthors', async () => {
  await assertRejectsConfig(
    (config) => { config.trustedAuthors.push({ actor: 'app:nope', scope: 'any' }); },
    /unknown app "nope"/,
  );
});

test('loadConfig rejects an unknown app ref in labelActors', async () => {
  await assertRejectsConfig((config) => { config.labelActors.x = 'app:nope'; }, /unknown app "nope"/);
});

test('loadConfig rejects a labelActors key with * not at the end', async () => {
  await assertRejectsConfig((config) => { config.labelActors['pri*ority'] = 'owner'; }, /only use "\*" at the end/);
});

test('loadConfig rejects invalid JSON and a missing file with a one-line ConfigError', async () => {
  await withTempRoot({ 'config.json': '{\n"a": 1,\n not json' }, async (root) => {
    await assert.rejects(loadConfig({ root }), (error) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(!/\s{2}|\n/.test(error.message));
      return true;
    });
  });
  await withTempRoot({}, async (root) => {
    await assert.rejects(loadConfig({ root }), ConfigError);
  });
});

test('loadHotspots returns [] when hotspots.json is absent', async () => {
  await withTempRoot({}, async (root) => {
    assert.deepEqual(await loadHotspots({ root }), []);
  });
});

test('loadHotspots reads the running repository whatever hotspots it lists', async () => {
  const hotspots = await loadHotspots({ root: realRoot });
  assert.ok(Array.isArray(hotspots));
});

test('loadHotspots reads a valid file and rejects a malformed one', async () => {
  const hotspots = [{ name: 'core', paths: ['src/core'] }];
  await withTempRoot({ 'hotspots.json': { schemaVersion: 1, hotspots } }, async (root) => {
    assert.deepEqual(await loadHotspots({ root }), hotspots);
  });
  await withTempRoot({ 'hotspots.json': { schemaVersion: 2, hotspots: [] } }, async (root) => {
    await assert.rejects(loadHotspots({ root }), ConfigError);
  });
  await withTempRoot({ 'hotspots.json': { schemaVersion: 1, hotspots: [{ name: 'x' }] } }, async (root) => {
    await assert.rejects(loadHotspots({ root }), ConfigError);
  });
});

test('loadHotspots rejects glob and empty paths', async () => {
  const patterns = [
    { entry: 'src/core/**', character: '*', suggestion: 'write "src/core" or list exact paths' },
    { entry: 'src/core/?', character: '?', suggestion: 'write "src/core" or list exact paths' },
    { entry: 'src/core/{a,b}', character: '{', suggestion: 'write "src/core" or list exact paths' },
    { entry: 'src/core/}', character: '}', suggestion: 'write "src/core" or list exact paths' },
    { entry: 'src*', character: '*', suggestion: 'list exact paths or directory prefixes' },
    { entry: 'package*.json', character: '*', suggestion: 'list exact paths or directory prefixes' },
    { entry: 'scripts{,/lib}', character: '{', suggestion: 'list exact paths or directory prefixes' },
    { entry: '../src/**', character: '*', suggestion: 'list exact paths or directory prefixes' },
    { entry: './src/**', character: '*', suggestion: 'write "src" or list exact paths' },
    { entry: '././src/**', character: '*', suggestion: 'write "src" or list exact paths' },
    { entry: '/src/**', character: '*', suggestion: 'write "src" or list exact paths' },
    { entry: '//src/**', character: '*', suggestion: 'write "src" or list exact paths' },
    { entry: 'src//core/**', character: '*', suggestion: 'write "src/core" or list exact paths' },
    { entry: 'src/core-*/x', character: '*', suggestion: 'write "src" or list exact paths' },
    { entry: '**/*.ts', character: '*', suggestion: 'list exact paths or directory prefixes' },
    { entry: './**', character: '*', suggestion: 'list exact paths or directory prefixes' },
    { entry: '/**', character: '*', suggestion: 'list exact paths or directory prefixes' },
    { entry: '!src/**', character: '*', suggestion: 'list exact paths or directory prefixes' },
  ];
  for (const { entry, character, suggestion } of patterns) {
    const hotspots = [{ name: 'core', paths: [entry] }];
    await withTempRoot({ 'hotspots.json': { schemaVersion: 1, hotspots } }, async (root) => {
      await assert.rejects(loadHotspots({ root }), (error) => {
        assert.ok(error instanceof ConfigError);
        assert.ok(error.file.endsWith('hotspots.json'));
        assert.match(error.message, /hotspots\.json/);
        assert.match(error.message, /hotspot "core"/);
        assert.match(error.message, /paths\[0\]/);
        assert.ok(error.message.includes(entry));
        assert.equal(
          error.message,
          `hotspots.json: hotspot "core" hotspots[0].paths[0] "${entry}" contains "${character}"; `
            + `hotspot paths match literally, not as globs; ${suggestion}`,
        );
        return true;
      });
    });
  }
  const hotspots = [{ name: 'core', paths: ['src', 'docs/**'] }];
  await withTempRoot({ 'hotspots.json': { schemaVersion: 1, hotspots } }, async (root) => {
    await assert.rejects(loadHotspots({ root }), (error) => {
      assert.ok(error instanceof ConfigError);
      assert.equal(
        error.message,
        'hotspots.json: hotspot "core" hotspots[0].paths[1] "docs/**" contains "*"; '
          + 'hotspot paths match literally, not as globs; write "docs" or list exact paths',
      );
      return true;
    });
  });
  for (const entry of ['', '   ']) {
    const hotspots = [{ name: 'core', paths: [entry] }];
    await withTempRoot({ 'hotspots.json': { schemaVersion: 1, hotspots } }, async (root) => {
      await assert.rejects(loadHotspots({ root }), (error) => {
        assert.ok(error instanceof ConfigError);
        assert.ok(error.file.endsWith('hotspots.json'));
        assert.match(error.message, /hotspot "core"/);
        assert.match(error.message, /paths\[0\]/);
        assert.match(error.message, /empty or whitespace-only/);
        assert.match(error.message, /exact path or directory prefix/);
        return true;
      });
    });
  }
});

test('loadHotspots accepts exact paths, directory prefixes and literal brackets', async () => {
  const hotspots = [{ name: 'valid', paths: ['src/core', 'src/core/', 'app/[id]/page.tsx'] }];
  await withTempRoot({ 'hotspots.json': { schemaVersion: 1, hotspots } }, async (root) => {
    assert.deepEqual(await loadHotspots({ root }), hotspots);
  });
});

test('repoRoot resolves from scripts/lib and scripts file URLs', () => {
  const base = path.resolve(path.sep, 'work', 'repo');
  const libUrl = pathToFileURL(path.join(base, 'scripts', 'lib', 'x.mjs')).href;
  const topUrl = pathToFileURL(path.join(base, 'scripts', 'kit-update.mjs')).href;
  assert.equal(repoRoot(libUrl), base);
  assert.equal(repoRoot(topUrl), base);
});

test('repoRoot uses the nearest scripts ancestor', () => {
  const base = path.resolve(path.sep, 'work', 'scripts', 'repo');
  const url = pathToFileURL(path.join(base, 'scripts', 'ci', 'y.mjs')).href;
  assert.equal(repoRoot(url), base);
});

test('repoRoot throws ConfigError without a scripts ancestor', () => {
  const url = pathToFileURL(path.resolve(path.sep, 'work', 'repo', 'x.mjs')).href;
  assert.throws(() => repoRoot(url), ConfigError);
});

test('loadConfig classifies actor refs case-insensitively after trimming', async () => {
  const config = fixtureConfig();
  config.trustedAuthors = [{ actor: ' Owner ', scope: 'any' }, { actor: ' APP:release ', scope: 'any' }];
  config.labelActors.automated = 'Agent';
  await withTempRoot({ 'config.json': config }, async (root) => {
    const loaded = await loadConfig({ root });
    assert.deepEqual(loaded.trustedAuthors.map((entry) => entry.actor), ['owner', 'app:release']);
    assert.equal(loaded.labelActors.automated, 'agent');
  });
});

test('loadConfig rejects an unknown app ref written with odd case or spacing', async () => {
  await assertRejectsConfig(
    (config) => { config.trustedAuthors.push({ actor: ' App:nope', scope: 'any' }); },
    /unknown app "nope"/,
  );
});

test('loadConfig rejects unknown keys in accounts and trustedAuthors entries', async () => {
  await assertRejectsConfig((config) => { config.accounts.extra = 'x'; }, /unknown accounts key "extra"/);
  await assertRejectsConfig(
    (config) => { config.trustedAuthors[0].extra = 'x'; },
    /trustedAuthors\[0\] has unknown key "extra"/,
  );
});

test('loadConfig requires limits to be non-negative integers', async () => {
  await assertRejectsConfig((config) => { config.limits.prFiles = 1.5; }, /limits.prFiles must be a non-negative integer/);
  await assertRejectsConfig((config) => { config.limits.prFiles = -1; }, /limits.prFiles must be a non-negative integer/);
});

test('loadConfig rejects labelActors keys that differ only by case', async () => {
  await assertRejectsConfig((config) => { config.labelActors.Accepted = 'agent'; }, /differs from another key only by case/);
});

test('repoRoot throws ConfigError for a non-file URL', () => {
  assert.throws(() => repoRoot('https://example.com/scripts/x.mjs'), ConfigError);
});

const GATE_DEFAULTS = { legacyEpics: [], checks: { required: [] }, protected: [], dependency: { majorApproval: 'on' } };
const STATUS_DEFAULTS = { staleHours: 4, failureAttempts: 3 };
// Gate replaces these, so naming one as a project check would block what Gate accepts.
const REPLACED_CHECKS = ['Check', 'test-integrity', 'PR metadata', 'pr-size'];
const REQUIRED_CHECKS = [
  'verify / verify', 'scripts', 'settings-plan', 'security / actionlint', 'security / dependency-review',
  'security / gitleaks', 'security / osv-scanner', 'security / zizmor',
];
// Projects run these tests on their own config, and only the control repo has scripts/groundwork/.
const isControlRepo = existsSync(path.join(realRoot, 'scripts', 'groundwork'));

async function loadFixture(extra) {
  let loaded;
  await withTempRoot({ 'config.json': { ...fixtureConfig(), ...extra } }, async (root) => {
    loaded = await loadConfig({ root });
  });
  return loaded;
}

async function assertRejectsValues(key, values, pattern) {
  for (const value of values) {
    await assertRejectsConfig((config) => { config[key] = value; }, pattern);
  }
}

test('#382 AC4: an old config loads with the Gate defaults and its existing values unchanged', async () => {
  assert.deepEqual(await loadFixture({}), { ...fixtureConfig(), ...GATE_DEFAULTS, ...STATUS_DEFAULTS });
});

test('#382 AC4: a new config keeps every Gate value and the agent account', async () => {
  const gate = {
    legacyEpics: [334, 7],
    checks: { required: ['verify / verify', 'scripts'] },
    protected: ['migrations/'],
    dependency: { majorApproval: 'off' },
  };
  const loaded = await loadFixture(gate);
  assert.deepEqual(loaded, { ...fixtureConfig(), ...STATUS_DEFAULTS, ...gate });
  assert.equal(loaded.accounts.agent, 'acme-agent');
});

test('#382 AC4: an empty dependency section keeps major approval on', async () => {
  assert.deepEqual((await loadFixture({ dependency: {} })).dependency, { majorApproval: 'on' });
});

test('#382 AC4: unknown Gate keys are refused, nested ones too', async () => {
  await assertRejectsConfig((config) => { config.legacyEpic = [334]; }, /unknown top-level key "legacyEpic"/);
  await assertRejectsConfig(
    (config) => { config.checks = { required: ['scripts'], optional: [] }; },
    /unknown checks key "optional"/,
  );
  await assertRejectsConfig(
    (config) => { config.dependency = { minorApproval: 'on' }; },
    /unknown dependency key "minorApproval"/,
  );
});

test('#382 AC4: malformed legacyEpics is refused', async () => {
  const values = [null, 334, ['334'], [0], [-1], [1.5], [334, 334], [2 ** 53]];
  await assertRejectsValues('legacyEpics', values, /legacyEpics must be an array of unique positive integers/);
});

test('#382 AC4: a present checks key needs a non-empty list of unique, non-blank names', async () => {
  await assertRejectsValues('checks', [null, []], /checks must be an object/);
  const lists = [undefined, [], 'scripts', [''], ['  '], [1], ['scripts', 'scripts']];
  await assertRejectsValues('checks', lists.map((required) => ({ required })), /checks\.required must be a non-empty array/);
});

test('#382 AC4: malformed protected and dependency values are refused', async () => {
  await assertRejectsValues('protected', [null, 'src/', [''], [1]], /protected must be an array of non-blank paths/);
  await assertRejectsValues('dependency', [null, 'on', []], /dependency must be an object/);
  const approvals = [null, true, 'maybe'].map((majorApproval) => ({ majorApproval }));
  await assertRejectsValues('dependency', approvals, /dependency\.majorApproval must be one of on, off/);
});

test('#382: a refused Gate setting says WHAT, WHY and NEXT', async () => {
  await assertRejectsConfig(
    (config) => { config.legacyEpics = 'all'; },
    /WHAT: .+ WHY: .+ NEXT: fix legacyEpics in \.github\/groundwork\/config\.json/,
  );
});

test('#382: checks.required refuses padded names and the checks Gate replaces', async () => {
  const padded = [' scripts', 'scripts '].map((name) => ({ required: [name] }));
  await assertRejectsValues('checks', padded, /WHAT: .+ has spaces at an end\. WHY: .+ NEXT: fix checks\.required/);
  const replaced = REPLACED_CHECKS.map((name) => ({ required: ['scripts', name] }));
  await assertRejectsValues('checks', replaced, /WHAT: .+, which Gate replaces\. WHY: .+ NEXT: fix checks\.required/);
});

test('#382 AC3, AC8: the control repo config holds groundwork\'s own Gate settings', async () => {
  if (!isControlRepo) return;
  const raw = JSON.parse(await readFile(path.join(realRoot, '.github', 'groundwork', 'config.json'), 'utf8'));
  const { checks, dependency } = await loadConfig({ root: realRoot });
  assert.deepEqual(checks.required, REQUIRED_CHECKS);
  // #440 removes the key once no Epic needs it.
  if (Object.hasOwn(raw, 'legacyEpics')) assert.deepEqual(raw.legacyEpics, [334]);
  assert.equal(dependency.majorApproval, 'on');
});

test('#382: spec 7.2 names both Gate checks and the owner exception lines', async () => {
  if (!isControlRepo) return;
  const spec = await readFile(path.join(realRoot, 'docs', 'spec.md'), 'utf8');
  assert.ok(spec.includes('the check `Gate` for a pull request to `main` and for a merge group, `Gate (epic)` for a pull request to `epic/*`'));
  assert.ok(spec.includes('`size-exception: LINES/FILES` and `integrity-exception: PATH`'));
  assert.ok(spec.includes('a keeper `Gate (epic)` on `epic/*`'));
});

test('#382 AC2: CODEOWNERS gives scripts/gate/ to the repository owner', async () => {
  // kit-update never copies CODEOWNERS to a project.
  if (!isControlRepo) return;
  const text = await readFile(path.join(realRoot, '.github', 'CODEOWNERS'), 'utf8');
  const { accounts } = await loadConfig({ root: realRoot });
  const rule = text.split('\n').map((line) => line.trim().split(/\s+/)).find(([pattern]) => pattern === '/scripts/gate/');
  assert.deepEqual(rule?.slice(1).map((owner) => owner.toLowerCase()), [`@${accounts.owner}`]);
});

const DEAD_WORK_KINDS = ['stale-draft', 'branch-without-pr', 'stalled-pr', 'stalled-green-child', 'approved-landing'];
const readRepoFile = (...segments) => readFile(path.join(realRoot, ...segments), 'utf8');

async function statusSection() {
  const [, section] = (await readRepoFile('AGENTS.md')).split(/^## Status and stale work \(6\.9\)\r?$/m);
  assert.ok(section, 'AGENTS.md has no "Status and stale work (6.9)" section');
  return section.split(/^## /m)[0];
}

test('#402 AC1: AGENTS.md orders answered items, dead work and owner waits, with both notices', async () => {
  if (!isControlRepo) return;
  const section = await statusSection();
  assert.match(section, /prints notices, then answered items, dead work and owner waits, in that order/);
  assert.match(section, /An answered question is not waiting/);
  assert.match(section, /`github-unreachable`/);
  assert.match(section, /`sweep-down`/);
});

test('#402 AC2: an old config loads with the stale-work and failure defaults', async () => {
  const { staleHours, failureAttempts } = await loadFixture({});
  assert.deepEqual({ staleHours, failureAttempts }, STATUS_DEFAULTS);
});

test('#402 AC2: a new config loads at both bounds of each key', async () => {
  for (const bounds of [{ staleHours: 1, failureAttempts: 2 }, { staleHours: 168, failureAttempts: 5 }]) {
    const { staleHours, failureAttempts } = await loadFixture(bounds);
    assert.deepEqual({ staleHours, failureAttempts }, bounds);
  }
});

test('#402 AC2: out-of-range and non-integer values are refused', async () => {
  await assertRejectsValues('staleHours', [0, 169, 1.5, '4', null], /staleHours must be an integer from 1 to 168/);
  await assertRejectsValues('failureAttempts', [1, 6, 2.5, '4', null], /failureAttempts must be an integer from 2 to 5/);
});

test('#402 AC2: a misspelled key is refused', async () => {
  await assertRejectsConfig((config) => { config.staleHour = 4; }, /unknown top-level key "staleHour"/);
});

test('#402 AC2: a refused value says WHAT, WHY and NEXT without claiming it decides merges', async () => {
  await assertRejectsConfig(
    (config) => { config.staleHours = 0; },
    /WHAT: .+ WHY: (?!.*decides merges).+ NEXT: fix staleHours in \.github\/groundwork\/config\.json through a PR the owner reviews\./,
  );
});

test('#402 AC3: locked tasks, unanswered questions and owner-only work are never stale', async () => {
  if (!isControlRepo) return;
  const section = await statusSection();
  const rule = section.split('\n').find((line) => line.startsWith('- Never stale'));
  assert.match(rule ?? '', /locked future tasks/);
  assert.match(rule, /unanswered `needs-decision`/);
  assert.match(rule, /only missing item is the owner/);
  assert.match(section, /has no result while no check on the head is queued or running/);
  assert.match(section, /A PR with a queued or running check is not dead work/);
  assert.match(section, /issue N is closed while its PR is open.+`issue closed`.+owner action: reopen #N, or close the PR/);
  assert.match(section, /`claim` refuses a closed issue/);
  assert.match(
    section,
    /^- Sync: .+`git switch -c sync\/E origin\/epic\/E`, `W git merge origin\/main`, `W git push origin sync\/E`.+`W gh pr merge <PR> --merge`/m,
  );
});

test('#402 AC4: the size:S and size:M labels keep their names and the one-of rule', async () => {
  if (!isControlRepo) return;
  const { labels } = JSON.parse(await readRepoFile('.github', 'groundwork', 'labels.json'));
  const sizes = labels.map((label) => label.name).filter((name) => name === 'size:S' || name === 'size:M');
  assert.deepEqual(sizes, ['size:S', 'size:M']);
  assert.match(await readRepoFile('AGENTS.md'), /exactly one of `size:S` or `size:M`/);
});

test('#402 AC5: the control repo config loads every limit, the agent account and the Gate keys', async () => {
  if (!isControlRepo) return;
  const raw = JSON.parse(await readRepoFile('.github', 'groundwork', 'config.json'));
  const config = await loadConfig({ root: realRoot });
  assert.deepEqual(Object.keys(config.limits).sort(), Object.keys(fixtureConfig().limits).sort());
  assert.equal(config.accounts.agent, raw.accounts.agent.toLowerCase());
  for (const key of Object.keys(GATE_DEFAULTS).filter((name) => Object.hasOwn(raw, name))) {
    assert.deepEqual(config[key], raw[key]);
  }
  for (const key of Object.keys(STATUS_DEFAULTS)) {
    assert.ok(Object.hasOwn(raw, key), `config.json does not set ${key}`);
    assert.equal(config[key], raw[key]);
  }
});

const withLimits = (limits) => ({ limits: { ...fixtureConfig().limits, ...limits } });
const legacyLimits = (value) => Object.fromEntries(LEGACY_LIMIT_KEYS.map((key) => [key, value]));

test('#423 AC1: the control repo config holds only the retained limits and both active settings', async () => {
  if (!isControlRepo) return;
  const raw = JSON.parse(await readRepoFile('.github', 'groundwork', 'config.json'));
  assert.deepEqual(Object.keys(raw.limits).sort(), Object.keys(fixtureConfig().limits).sort());
  assert.ok(Object.hasOwn(raw, 'staleHours'));
  assert.ok(Object.hasOwn(raw, 'failureAttempts'));
});

test('#423 AC2: old, mixed and migrated limits load alike', async () => {
  const migrated = await loadFixture({});
  assert.deepEqual(migrated.limits, fixtureConfig().limits);
  assert.deepEqual(await loadFixture(withLimits(legacyLimits(3))), migrated);
  for (const key of LEGACY_LIMIT_KEYS) {
    assert.deepEqual(await loadFixture(withLimits({ [key]: 3 })), migrated);
  }
});

test('#423 AC2: a malformed legacy limit is still refused', async () => {
  for (const key of LEGACY_LIMIT_KEYS) {
    for (const value of [-1, 1.5, '3', null]) {
      await assertRejectsConfig((config) => { config.limits[key] = value; }, new RegExp(`limits\\.${key} must be a non-negative integer`));
    }
  }
});

test('#423 AC2: a missing retained limit and an unknown limits key are refused', async () => {
  for (const key of Object.keys(fixtureConfig().limits)) {
    await assertRejectsConfig((config) => { delete config.limits[key]; }, new RegExp(`limits\\.${key} must be`));
  }
  await assertRejectsConfig((config) => { config.limits.newLimit = 1; }, /unknown limits key "newLimit"/);
});

test('#423 AC6: legacy values change nothing in the loaded config', async () => {
  const migrated = await loadFixture({});
  for (const value of [0, 5, 99]) {
    assert.deepEqual(await loadFixture(withLimits(legacyLimits(value))), migrated);
  }
});

test('#423 AC6: a valid sameFailureAttempts does not rescue an invalid failureAttempts', async () => {
  await assertRejectsConfig((config) => {
    config.limits.sameFailureAttempts = 3;
    config.failureAttempts = 6;
  }, /failureAttempts must be an integer from 2 to 5/);
});

test('#402 AC6: every dead-work kind has a row with all five cells and a next step', async () => {
  if (!isControlRepo) return;
  const section = await statusSection();
  assert.match(section, /Each row shows kind, age in hours, link, holder or evidence, and next step/);
  const rows = section.split('\n')
    .filter((line) => line.startsWith('| `'))
    .map((line) => line.trim().split('|').slice(1, -1).map((cell) => cell.trim()));
  assert.deepEqual(rows.map(([kind]) => kind), DEAD_WORK_KINDS.map((kind) => `\`${kind}\``));
  for (const cells of rows) {
    assert.equal(cells.length, 5);
    assert.ok(cells.every(Boolean), `empty cell in ${cells[0]}`);
    assert.match(cells[4], /`[^`]+`|chained merge and handover/);
  }
  const nextSteps = Object.fromEntries(rows.map((cells) => [cells[0], cells[4]]));
  assert.match(nextSteps['`branch-without-pr`'], /gh pr create --draft .+--body-file <file>`, then `claim N`/);
  assert.match(nextSteps['`stalled-pr`'], /gh pr ready <PR> --undo/);
  assert.match(nextSteps['`approved-landing`'], /gh pr merge <PR> --auto --squash --subject "<title> \(#<PR>\)" --body/);
});

const TYPE_LABELS = { 'type:epic': 'Epic', 'type:feature': 'Feature', 'type:bug': 'Bug', 'type:chore': 'Chore', 'type:spike': 'Spike' };

const withRawMapping = (mapping, extra = {}) => JSON.stringify({ ...fixtureConfig(), ...extra })
  .replace(/}$/, `,"issueTypeLabels":${mapping}}`);

test('#412 AC2: an old config stays without the key, and a valid or empty mapping is kept', async () => {
  const old = await loadFixture({});
  assert.equal(Object.hasOwn(old, 'issueTypeLabels'), false);
  assert.equal(old.accounts.agent, 'acme-agent');
  for (const issueTypeLabels of [TYPE_LABELS, {}]) {
    assert.deepEqual(await loadFixture({ issueTypeLabels }), { ...fixtureConfig(), ...GATE_DEFAULTS, ...STATUS_DEFAULTS, issueTypeLabels });
  }
});

test('#412 AC2: a non-object mapping, a wrong type and a blank or padded label are refused', async () => {
  const problem = (text) => new RegExp(`WHAT: ${text}.+ NEXT: fix issueTypeLabels `);
  await assertRejectsValues('issueTypeLabels', [null, [], 'Epic', 1, true], problem('issueTypeLabels must be an object'));
  const types = ['epic', 'Task', null, 1, ['Epic']].map((type) => ({ 'type:x': type }));
  await assertRejectsValues('issueTypeLabels', types, problem('.+"type:x" must map to one of Epic, Feature, Bug, Chore, Spike'));
  const labels = ['', '  ', ' type:epic', 'type:epic '].map((label) => ({ [label]: 'Epic' }));
  await assertRejectsValues('issueTypeLabels', labels, problem('.+non-blank, without spaces at an end'));
});

test('#412 AC2: two labels that differ only by case are refused', async () => {
  await assertRejectsValues('issueTypeLabels', [{ 'type:epic': 'Epic', 'Type:Epic': 'Epic' }], /"Type:Epic" differs from another label only by case/);
});

test('#412 AC2: a label written twice in the file is refused, also with a JSON escape', async () => {
  const mappings = ['{"type:epic":"Epic","type:epic":"Bug"}', '{"a}\\"{":"Bug", "type:epic" : "Epic",\n"type\\u003aepic":"Epic"}'];
  for (const mapping of mappings) {
    await withTempRoot({ 'config.json': withRawMapping(mapping) }, async (root) => {
      await assert.rejects(loadConfig({ root }), /label "type:epic" is written twice.+NEXT: fix issueTypeLabels /);
    });
  }
  const elsewhere = { labelActors: { 'type:epic': 'owner', issueTypeLabels: 'owner' } };
  await withTempRoot({ 'config.json': withRawMapping('{"a}\\"{":"Bug","type:epic":"Epic"}', elsewhere) }, async (root) => {
    assert.equal((await loadConfig({ root })).issueTypeLabels['type:epic'], 'Epic');
  });
});

test('#412 AC3: the control repo config demonstrates the type:* mapping', async () => {
  if (!isControlRepo) return;
  assert.deepEqual((await loadConfig({ root: realRoot })).issueTypeLabels, TYPE_LABELS);
});

test('#412 AC2: a new project does not inherit the mapping', () => {
  assert.deepEqual(withoutGroundworkOnlyKeys({ org: 'acme', issueTypeLabels: TYPE_LABELS }), { org: 'acme' });
});
