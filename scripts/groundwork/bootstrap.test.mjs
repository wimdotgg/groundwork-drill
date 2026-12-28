import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GitHubError, createFixtureClient } from '../lib/github.mjs';
import { SettingsError } from '../lib/settings.mjs';
import {
  CONTROL_READ_PERMISSIONS, CREATE_PERMISSIONS, DESCRIPTION_MAX_LENGTH, OP, PERMISSIONS, TOKEN_SCOPE, plan, run, validateArgs,
} from './bootstrap.mjs';
import { adoptTreeEntries, buildBootstrapTree, contentPaths, settingsFiles } from './bootstrap-tree.mjs';

test('bootstrap identity', () => {
  assert.equal(OP, 'bootstrap');
  assert.equal(TOKEN_SCOPE, 'deferred');
});

test('validateArgs accepts a printable description up to the limit', () => {
  assert.deepEqual(validateArgs({ description: 'd' }), []);
  assert.deepEqual(validateArgs({ description: 'x'.repeat(DESCRIPTION_MAX_LENGTH) }), []);
  assert.deepEqual(validateArgs({ description: 'd', adopt: true }), []);
  assert.deepEqual(validateArgs({ description: 'd', adopt: true, replaceRulesets: [] }), []);
  assert.deepEqual(validateArgs({ description: 'd', adopt: true, replaceRulesets: ['main', 'tags'] }), []);
});

for (const [name, args, errors] of [
  ['missing description', {}, ['description is required: a non-empty string']],
  ['empty description', { description: '' }, ['description is required: a non-empty string']],
  ['non-string description', { description: 7 }, ['description is required: a non-empty string']],
  ['over-long description', { description: 'x'.repeat(DESCRIPTION_MAX_LENGTH + 1) }, [`description must be at most ${DESCRIPTION_MAX_LENGTH} characters`]],
  ['newline in description', { description: 'a\nb' }, ['description must be printable ASCII']],
  ['DEL in description', { description: 'a\x7fb' }, ['description must be printable ASCII']],
  ['non-ASCII description', { description: 'café' }, ['description must be printable ASCII']],
  ['unknown key', { description: 'd', extra: 1 }, ['unknown argument "extra"']],
  ['adopt other than true', { description: 'd', adopt: false }, ['adopt must be true when given']],
  ['adopt as a string', { description: 'd', adopt: 'true' }, ['adopt must be true when given']],
  ['replaceRulesets without adopt', { description: 'd', replaceRulesets: [] }, ['replaceRulesets is only allowed with adopt: true']],
  ['replaceRulesets as a string', { description: 'd', adopt: true, replaceRulesets: 'main' }, ['replaceRulesets must be an array of non-empty strings']],
  ['replaceRulesets with an empty name', { description: 'd', adopt: true, replaceRulesets: ['main', ''] }, ['replaceRulesets must be an array of non-empty strings']],
  ['replaceRulesets with a non-string name', { description: 'd', adopt: true, replaceRulesets: [7] }, ['replaceRulesets must be an array of non-empty strings']],
  ['array args', [], ['args must be a JSON object']],
  ['null args', null, ['args must be a JSON object']],
]) {
  test(`validateArgs rejects ${name}`, () => {
    assert.deepEqual(validateArgs(args), errors);
  });
}

test('CONTROL_READ_PERMISSIONS is a contents read grant', () => {
  assert.deepEqual(CONTROL_READ_PERMISSIONS, { contents: 'read' });
});

const ORG = 'wimdotgg';
const CONTROL = 'groundwork';
const REPO = 'widget';
const TAG = 'v0.2.0';
const TAG_SHA = 'd'.repeat(40);
const DESCRIPTION = 'A widget shop';
const TOKEN = 'installation-token';
const ADMIN_BOT = 'wimdotgg-admin[bot]';
const CONFIG = {
  org: ORG, controlRepo: CONTROL, accounts: { owner: 'wianvdm', agent: 'wimdotgg-agent[bot]' }, apps: { admin: 'wimdotgg-admin', release: 'wimdotgg-release' }, deploy: 'scripts',
};
const CONTROL_PATH = `/repos/${ORG}/${CONTROL}`;
const TARGET_PATH = `/repos/${ORG}/${REPO}`;
const KIT_PATH = `${TARGET_PATH}/contents/.github/groundwork/kit-version.txt`;
const SETUP_DIR = 'scripts/groundwork/stubs/setup/';

const LABELS = [
  { name: 'dependencies', color: '0366d6', description: 'Dependabot' },
  { name: 'accepted', color: '0e8a16', description: 'Epic authorized' },
];
const SETTINGS = {
  schemaVersion: 1,
  security: { vulnerability_alerts: true },
  variables: { GROUNDWORK_READY: { value: 'true', assertWhen: 'kitInstalled' } },
};
const MAIN_RULESET = {
  name: 'main', target: 'branch', enforcement: 'active',
  conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, bypass_actors: [], rules: [{ type: 'deletion' }],
};
const RELEASE_FILES = {
  '.github/dependabot.yml': 'version: 2\n',
  '.github/workflows/ci.yml': 'uses: ./.github/workflows/reusable-verify.yml # zizmor: ignore[self-repository] local\n',
  '.github/groundwork/config.json': JSON.stringify({ org: ORG }),
  '.github/groundwork/settings.json': JSON.stringify(SETTINGS),
  '.github/groundwork/labels.json': JSON.stringify({ schemaVersion: 1, labels: LABELS }),
  '.github/groundwork/rulesets/main.json': JSON.stringify(MAIN_RULESET),
  'README.md': 'control readme\n',
  'docs/spec.md': 'spec\n',
  'scripts/verify': 'control verify\n',
  'scripts/verify.cmd': 'control verify\n',
  'scripts/groundwork/admin-run.mjs': 'control only\n',
  'scripts/groundwork/stubs/verify': 'stub verify\n',
  'scripts/groundwork/stubs/verify.cmd': 'stub verify\n',
  'scripts/groundwork/stubs/README.md': '# __REPO__\n\n__DESCRIPTION__\n',
  'scripts/groundwork/stubs/docs/guide.md': 'guide\n',
  ...Object.fromEntries(['deploy', 'smoke', 'rollback'].flatMap((name) => [name, `${name}.cmd`])
    .map((file) => [`scripts/groundwork/stubs/deploy/${file}`, 'stub deploy\n'])),
  [`${SETUP_DIR}epic.md`]: '# Set up __REPO__\n\n## Goal\n\n__DESCRIPTION__\n',
  [`${SETUP_DIR}01-stack.md`]: '# Pick the stack\n<!-- size: M -->\n\n## Outcome\n\nStack.\n',
  [`${SETUP_DIR}02-deploy.md`]: '# Decide deploy\n<!-- size: S -->\n<!-- blocked-by: 01 -->\n\n## Outcome\n\nDeploy.\n',
};

const base64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const reply = (status, data = {}) => ({ status, data, headers: {} });
const urlKey = (path) => path.split('?')[0];

function releaseEntries(files) {
  return Object.keys(files).map((path, index) => ({ path, mode: '100644', sha: `sha-${index}` }));
}

function expectedTree(files) {
  const entries = releaseEntries(files);
  const contents = Object.fromEntries(contentPaths(entries).map((path) => [path, files[path]]));
  const treeEntries = buildBootstrapTree({ entries, contents, org: ORG, controlRepo: CONTROL, repo: REPO, description: DESCRIPTION, tag: TAG, tagSha: TAG_SHA });
  return { entries, contents, treeEntries };
}

/** Status of each kit-version read without a ref, in call order: one per `inspectRepo` (not when absent) and per `applySections` call. */
const KIT_READS = { foreign: [404, 404, 200, 200, 200, 200], absent: [404, 200, 200, 200, 200], fresh: [404, 404, 200, 200, 200, 200], ours: [200, 200, 200, 200, 200, 200] };

function targetRoutes(state, files) {
  const { treeEntries } = expectedTree(files);
  const onMain = state === 'ours' ? reply(200, { content: base64(`${TAG}\n`) }) : reply(404);
  return {
    [`GET ${TARGET_PATH}`]: state === 'absent' ? reply(404) : reply(200, { default_branch: 'main' }),
    [`GET ${KIT_PATH}`]: KIT_READS[state].map((status) => reply(status)),
    [`GET ${KIT_PATH}?ref=main`]: onMain,
    [`GET ${TARGET_PATH}/commits?per_page=2`]: reply(200, [{ sha: 'c0', author: { login: ADMIN_BOT } }]),
    [`GET ${TARGET_PATH}/contents/`]: reply(200, [{ name: 'README.md', type: 'file' }]),
    [`GET ${TARGET_PATH}/git/ref/heads/main`]: reply(200, { object: { sha: 'head-0' } }),
    [`POST ${TARGET_PATH}/git/blobs`]: treeEntries.filter((entry) => entry.sha).map((entry) => reply(201, { sha: entry.sha })),
    [`POST ${TARGET_PATH}/git/trees`]: reply(201, { sha: 'tree-1' }),
    [`POST ${TARGET_PATH}/git/commits`]: reply(201, { sha: 'commit-1' }),
    [`PATCH ${TARGET_PATH}/git/refs/heads/main`]: reply(200),
    [`GET ${TARGET_PATH}/code-scanning/default-setup`]: reply(200, { state: 'not-configured' }),
    [`GET ${TARGET_PATH}/labels?per_page=100`]: [reply(200, []), reply(200, LABELS)],
    [`POST ${TARGET_PATH}/labels`]: reply(201),
    [`PUT ${TARGET_PATH}/vulnerability-alerts`]: reply(204),
    [`GET ${TARGET_PATH}/rulesets?includes_parents=false&per_page=100`]: reply(200, []),
    [`POST ${TARGET_PATH}/rulesets`]: reply(201),
    [`GET ${TARGET_PATH}/actions/variables?per_page=100`]: reply(200, { variables: [] }),
    [`POST ${TARGET_PATH}/actions/variables`]: reply(201),
    [`GET ${TARGET_PATH}/issues?per_page=100&state=all`]: reply(200, []),
    [`POST ${TARGET_PATH}/issues`]: [reply(201, { number: 10, id: 100 }), reply(201, { number: 11, id: 101 }), reply(201, { number: 12, id: 102 })],
    [`POST ${TARGET_PATH}/issues/10/sub_issues`]: reply(201),
    [`POST ${TARGET_PATH}/issues/12/dependencies/blocked_by`]: reply(201),
    [`POST /orgs/${ORG}/repos`]: reply(201),
  };
}

function controlRoutes(files) {
  const routes = {
    [`GET ${CONTROL_PATH}/git/ref/tags/${TAG}`]: reply(200, { object: { type: 'commit', sha: TAG_SHA } }),
    [`GET ${CONTROL_PATH}/git/matching-refs/tags/v?per_page=100`]: reply(200, [{ ref: 'refs/tags/v0.1.0' }, { ref: `refs/tags/${TAG}` }]),
    [`GET ${CONTROL_PATH}/git/trees/${TAG_SHA}?recursive=1`]: reply(200, {
      truncated: false, tree: releaseEntries(files).map((entry) => ({ ...entry, type: 'blob' })),
    }),
  };
  for (const entry of releaseEntries(files)) {
    routes[`GET ${CONTROL_PATH}/git/blobs/${entry.sha}`] = reply(200, { content: base64(files[entry.path]), encoding: 'base64' });
  }
  return routes;
}

/** One run's world: a fixture client that logs every call with the grant it ran under, and the ctx `admin-run` would build. */
function createWorld({ state = 'absent', files = RELEASE_FILES, overrides = {}, repo = REPO, config = CONFIG, args = { description: DESCRIPTION } } = {}) {
  const calls = [];
  const bodies = [];
  const grants = [];
  const written = [];
  const sleeps = [];
  let grant = null;
  const fixture = createFixtureClient(
    { ...targetRoutes(state, files), ...controlRoutes(files), ...overrides },
    { onCall: ({ method, path, status }) => calls.push({ grant, method, path: urlKey(path), status }) },
  );
  const client = {
    ...fixture,
    request(method, path, options) {
      if (method !== 'GET') bodies.push({ method, path: urlKey(path), body: options?.body });
      return fixture.request(method, path, options);
    },
  };
  const withToken = async (request, callback) => {
    grant = request;
    grants.push(request);
    try {
      return await callback({ client, token: TOKEN });
    } finally {
      grant = null;
    }
  };
  const writeSettings = async (settings) => {
    written.push(settings);
    const root = await mkdtemp(path.join(os.tmpdir(), 'bootstrap-'));
    temporaryRoots.push(root);
    for (const [file, text] of Object.entries(settings)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), text);
    }
    return { settingsRoot: root, config };
  };
  const logs = [];
  const env = { INPUT_ARGS: JSON.stringify(args), RELEASE_APP_KEY: 'key', RELEASE_APP_CLIENT_ID: 'id', PATH: '/bin' };
  const ctx = { client: null, token: null, org: ORG, repo, settingsRoot: '/control', config, env, log: (line) => logs.push(line), withToken, writeSettings };
  const spawnGh = async ({ args: ghArgs }) => {
    calls.push({ grant, method: 'gh', path: ghArgs.join(' '), status: 0 });
    return { code: 0, stderr: '' };
  };
  const seams = { sleep: async (ms) => { sleeps.push(ms); }, settingsDependencies: { spawnGh } };
  return { ctx, seams, calls, bodies, grants, written, sleeps, logs };
}

const temporaryRoots = [];
test.after(async () => {
  await Promise.all(temporaryRoots.map((root) => rm(root, { recursive: true, force: true })));
});

const writesOf = (world) => world.calls.filter((call) => call.method !== 'GET');
const lineOf = (call) => `${call.method} ${call.path}`;
const indexOfLine = (world, line) => world.calls.findIndex((call) => lineOf(call) === line);

test('AC1 a fresh run reads the control repo under the read grant, creates under the create grant, then writes in 14.2 order', async () => {
  const world = createWorld({ state: 'absent' });
  const result = await run(world.ctx, world.seams);
  assert.equal(result.ok, true);

  const controlCalls = world.calls.filter((call) => call.path.startsWith(CONTROL_PATH));
  assert.ok(controlCalls.length > 0);
  for (const call of controlCalls) assert.deepEqual(call.grant, { repositories: [CONTROL], permissions: CONTROL_READ_PERMISSIONS });
  const create = world.calls.find((call) => call.path === `/orgs/${ORG}/repos`);
  assert.deepEqual(create.grant, { repositories: [CONTROL], permissions: CREATE_PERMISSIONS });
  const createIndex = world.calls.findIndex((call) => call.path === `/orgs/${ORG}/repos`);
  const targetCalls = world.calls.map((call, index) => ({ ...call, index })).filter((call) => call.path.startsWith(TARGET_PATH));
  const inspection = targetCalls.filter((call) => call.index < createIndex);
  assert.deepEqual(inspection.map(lineOf), [`GET ${TARGET_PATH}`]);
  for (const call of inspection) assert.deepEqual(call.grant, { repositories: [CONTROL], permissions: CONTROL_READ_PERMISSIONS });
  for (const call of targetCalls.filter((candidate) => candidate.index > createIndex)) {
    assert.deepEqual(call.grant, { repositories: [REPO], permissions: PERMISSIONS }, lineOf(call));
  }

  const labels = indexOfLine(world, `POST ${TARGET_PATH}/labels`);
  assert.ok(indexOfLine(world, `POST /orgs/${ORG}/repos`) < labels);
  assert.ok(labels < indexOfLine(world, `PATCH ${TARGET_PATH}/git/refs/heads/main`));
  const rulesets = indexOfLine(world, `POST ${TARGET_PATH}/rulesets`);
  const ready = indexOfLine(world, `POST ${TARGET_PATH}/actions/variables`);
  const otherSettingsWrites = [`PUT ${TARGET_PATH}/vulnerability-alerts`, 'gh secret set RELEASE_APP_KEY --env release --repo wimdotgg/widget'];
  for (const line of otherSettingsWrites) assert.ok(indexOfLine(world, line) < rulesets, line);
  assert.ok(rulesets < ready);
  assert.ok(ready < indexOfLine(world, `POST ${TARGET_PATH}/issues`));
  assert.deepEqual(world.grants.map((grant) => Object.keys(grant.permissions).length), [1, 1, 8]);
});

test('AC1 each token grant is minted once and ctx carries no client of its own', async () => {
  const world = createWorld({ state: 'absent' });
  await run(world.ctx, world.seams);
  assert.deepEqual(world.grants.map((grant) => grant.repositories), [[CONTROL], [CONTROL], [REPO]]);
  assert.equal(world.ctx.client, null);
});

test('AC2 a foreign target fails with zero writes and no grant beyond the control read', async () => {
  const world = createWorld({ state: 'fresh', overrides: { [`GET ${TARGET_PATH}/commits?per_page=2`]: reply(200, [{ sha: 'c0', author: { login: 'someone' } }]) } });
  await assert.rejects(run(world.ctx, world.seams), (error) => error instanceof SettingsError && /neither a groundwork project/.test(error.message));
  assert.deepEqual(writesOf(world), []);
  assert.deepEqual(world.grants.map((grant) => grant.permissions), [CONTROL_READ_PERMISSIONS]);
});

test('AC2 a fresh target skips creation and still commits', async () => {
  const world = createWorld({ state: 'fresh' });
  const result = await run(world.ctx, world.seams);
  assert.equal(world.calls.some((call) => call.path === `/orgs/${ORG}/repos`), false);
  assert.equal(world.calls.some((call) => call.path === `${TARGET_PATH}/git/commits`), true);
  assert.match(result.summary, /- inspect: fresh/);
  assert.match(result.summary, /- create repository: skipped/);
});

test('AC2 an ours target takes the tag from kit-version.txt and makes no commit', async () => {
  const world = createWorld({ state: 'ours' });
  const result = await run(world.ctx, world.seams);
  assert.equal(world.calls.some((call) => call.path.includes('matching-refs')), false);
  const controlBlobReads = world.calls.filter((call) => call.path.startsWith(`${CONTROL_PATH}/git/blobs/`));
  assert.equal(controlBlobReads.length, contentPaths(releaseEntries(RELEASE_FILES)).length);
  assert.equal(world.calls.some((call) => call.path.includes('/git/blobs') && call.method === 'POST'), false);
  assert.equal(world.calls.some((call) => call.path.includes('/git/commits') || call.path.includes('/git/refs/')), false);
  assert.match(result.summary, new RegExp(`- release tag: ${TAG}`));
  assert.match(result.summary, /- bootstrap commit: already on main/);
});

test('AC2 a run that fails at the settings step and reruns creates no second repository, commit or epic', async () => {
  const failing = createWorld({ state: 'absent', overrides: { [`PUT ${TARGET_PATH}/vulnerability-alerts`]: reply(403, { message: 'Forbidden' }) } });
  await assert.rejects(run(failing.ctx, failing.seams), GitHubError);
  const rerun = createWorld({ state: 'ours' });
  const result = await run(rerun.ctx, rerun.seams);
  assert.equal(result.ok, true);

  const both = [...failing.bodies, ...rerun.bodies];
  const count = (line) => both.filter((write) => lineOf(write) === line).length;
  assert.equal(count(`POST /orgs/${ORG}/repos`), 1);
  assert.equal(count(`POST ${TARGET_PATH}/git/commits`), 1);
  assert.equal(count(`POST ${TARGET_PATH}/issues`), 3);
  assert.equal(failing.bodies.some((write) => write.path.includes('/issues')), false);
});

test('AC2 the control repository is refused inside run before any token is minted', async () => {
  const world = createWorld({ repo: CONTROL });
  await assert.rejects(run(world.ctx, world.seams), (error) => error instanceof SettingsError && /control repository/.test(error.message));
  world.ctx.repo = 'GroundWork';
  await assert.rejects(run(world.ctx, world.seams), /control repository/);
  assert.deepEqual(world.grants, []);
  assert.deepEqual(world.calls, []);
});

test('AC4 settings are read from the built tree written through writeSettings, and no label is written but the size labels', async () => {
  const world = createWorld({ state: 'absent' });
  await run(world.ctx, world.seams);
  const { contents, treeEntries } = expectedTree(RELEASE_FILES);
  assert.equal(world.written.length, 1);
  assert.deepEqual(world.written[0], settingsFiles(treeEntries, contents));
  assert.deepEqual(world.bodies.filter((write) => write.path === `${TARGET_PATH}/labels`).map((write) => write.body.name), LABELS.map((label) => label.name));
  const issueBodies = world.bodies.filter((write) => write.path === `${TARGET_PATH}/issues`).map((write) => write.body);
  assert.deepEqual(issueBodies.map((body) => body.labels), [undefined, ['size:M'], ['size:S']]);
  assert.equal(world.bodies.some((write) => /\/issues\/\d+\/labels/.test(write.path)), false);
});

test('AC4 the bootstrap commit holds the same settings files the run applies', async () => {
  const world = createWorld({ state: 'absent' });
  await run(world.ctx, world.seams);
  const { treeEntries } = expectedTree(RELEASE_FILES);
  const posted = world.bodies.find((write) => write.path === `${TARGET_PATH}/git/trees`).body.tree;
  assert.deepEqual(posted.filter((entry) => entry.path.startsWith('.github/groundwork/')).map((entry) => entry.path),
    treeEntries.filter((entry) => entry.path.startsWith('.github/groundwork/')).map((entry) => entry.path));
});

test('AC5 the summary lists every pass 1 step with its result and the tag', async () => {
  const world = createWorld({ state: 'absent' });
  const { summary } = await run(world.ctx, world.seams);
  const steps = ['inspect: absent', `release tag: ${TAG}`, 'create repository: created', 'labels: 2 created', 'bootstrap commit: pushed commit-1',
    'security: 1 switch(es) applied', 'variables: 1 created', 'rulesets: 1 created', 'setup epic: #10, 3 issue(s) created'];
  const lines = summary.split('\n');
  for (const step of steps) assert.ok(lines.includes(`- ${step}`), step);
  assert.deepEqual(lines.slice(0, 2), [`### bootstrap ${ORG}/${REPO}`, '']);
});

test('#564 AC1 a new project gets the old required checks, and the summary says why', async () => {
  const requiring = (checks) => ({ ...MAIN_RULESET, rules: [{ type: 'required_status_checks', parameters: { required_status_checks: checks } }] });
  const files = { ...RELEASE_FILES, '.github/groundwork/rulesets/main.json': JSON.stringify(requiring([{ context: 'Gate', integration_id: 9911 }])) };
  const pulls = `GET ${TARGET_PATH}/pulls?direction=desc&per_page=30&sort=updated&state=all`;
  const overrides = { [`GET /apps/${CONFIG.apps.release}`]: reply(200, { id: 9911 }), [pulls]: reply(200, []) };
  const world = createWorld({ state: 'absent', files, overrides });
  const { summary } = await run(world.ctx, world.seams);
  const [written] = world.bodies.filter((write) => write.path === `${TARGET_PATH}/rulesets`);
  assert.deepEqual(written.body, requiring(['Check', 'PR metadata', 'pr-size'].map((context) => ({ context, integration_id: 15368 }))));
  assert.match(summary, /^- rulesets: 1 created; .*wimdotgg\/widget.*Gate sweep: owner only/m);
});

test('AC8 the last step lists labels again and deletes the defaults GitHub seeded meanwhile', async () => {
  const defaults = ['bug', 'documentation', 'duplicate', 'enhancement', 'good first issue', 'help wanted', 'invalid', 'question', 'wontfix', 'accessibility']
    .map((name) => ({ name, color: 'ededed', description: '' }));
  const world = createWorld({
    state: 'absent',
    overrides: {
      [`GET ${TARGET_PATH}/labels?per_page=100`]: [reply(200, []), reply(200, [...LABELS, ...defaults])],
      ...Object.fromEntries(defaults.map(({ name }) => [`DELETE ${TARGET_PATH}/labels/${encodeURIComponent(name)}`, reply(204)])),
    },
  });
  const { summary } = await run(world.ctx, world.seams);
  const deletes = world.calls.filter((call) => call.method === 'DELETE' && call.path.startsWith(`${TARGET_PATH}/labels/`));
  assert.equal(deletes.length, defaults.length);
  const lastLabelsStep = world.calls.findLastIndex((call) => call.path === `${TARGET_PATH}/labels` && call.method === 'GET');
  const lastEpicWrite = world.calls.findLastIndex((call) => call.method === 'POST' && /\/(sub_issues|dependencies\/blocked_by)$/.test(call.path));
  assert.ok(lastEpicWrite > -1 && lastLabelsStep > lastEpicWrite, 'the cleanup runs after the last setup epic write');
  assert.ok(summary.split('\n').includes('- labels (final pass): 10 deleted'));
});

test('issue and blob creations are paced through the injected sleep', async () => {
  const world = createWorld({ state: 'absent' });
  await run(world.ctx, world.seams);
  assert.ok(world.sleeps.length >= 2);
});

test('a bad description in INPUT_ARGS fails before any token is minted', async () => {
  for (const args of [{}, { description: 'bad\nline' }]) {
    const world = createWorld({ args });
    await assert.rejects(run(world.ctx, world.seams), SettingsError);
    assert.deepEqual(world.grants, []);
  }
  const unparsable = createWorld();
  unparsable.ctx.env.INPUT_ARGS = 'not json';
  await assert.rejects(run(unparsable.ctx, unparsable.seams), /not valid JSON/);
});

test('a missing release value fails before any token is minted', async () => {
  for (const missing of ['RELEASE_APP_KEY', 'RELEASE_APP_CLIENT_ID']) {
    const world = createWorld({ state: 'absent' });
    delete world.ctx.env[missing];
    await assert.rejects(run(world.ctx, world.seams), new RegExp(`${missing} is not set`));
    assert.deepEqual(world.grants, []);
    assert.deepEqual(world.calls, []);
  }
});

test('a broken setup template fails before the repository or any other write', async () => {
  const withoutEpic = { ...RELEASE_FILES };
  delete withoutEpic[`${SETUP_DIR}epic.md`];
  const world = createWorld({ state: 'absent', files: withoutEpic });
  await assert.rejects(run(world.ctx, world.seams), SettingsError);
  assert.deepEqual(writesOf(world), []);
  assert.equal(world.grants.length, 1);
});

const ISSUES_ROUTE = `GET ${TARGET_PATH}/issues?per_page=100&state=all`;
const setupEpicIssue = (fields) => ({ number: 10, id: 100, state: 'open', labels: [], body: '# Project setup\n\n<!-- groundwork:setup-epic -->', user: { login: ADMIN_BOT }, ...fields });

/** Routes for a run that finds the epic already open: its sub-issue list is read live and only the two tasks are created. */
const existingEpicRoutes = (fields) => ({
  [ISSUES_ROUTE]: reply(200, [setupEpicIssue(fields)]),
  [`GET ${TARGET_PATH}/issues/10/sub_issues?per_page=100`]: reply(200, []),
  [`POST ${TARGET_PATH}/issues`]: [reply(201, { number: 11, id: 101 }), reply(201, { number: 12, id: 102 })],
});

async function refusedWorld(fields) {
  const world = createWorld({ state: 'ours', overrides: { [ISSUES_ROUTE]: reply(200, [setupEpicIssue(fields)]) } });
  await assert.rejects(run(world.ctx, world.seams), (error) => error instanceof SettingsError && /apply-settings/.test(error.message));
  return world;
}

test('AC1 an ours run refuses on an accepted setup epic before any write and names apply-settings', async () => {
  const world = await refusedWorld({ labels: [{ name: 'accepted' }] });
  assert.deepEqual(writesOf(world), []);
  assert.equal(world.grants.length, 1);
  assert.equal(world.calls.some((call) => call.method === 'gh'), false);
});

test('AC2 an ours run refuses on a closed setup epic before any write and names apply-settings', async () => {
  const world = await refusedWorld({ state: 'closed' });
  assert.deepEqual(writesOf(world), []);
  assert.equal(world.grants.length, 1);
  assert.equal(world.calls.some((call) => call.method === 'gh'), false);
});

test('AC3 an ours run resumes on an open unaccepted setup epic and on none', async () => {
  const open = createWorld({ state: 'ours', overrides: existingEpicRoutes({ labels: [{ name: 'size:M' }] }) });
  assert.equal((await run(open.ctx, open.seams)).ok, true);
  const none = createWorld({ state: 'ours' });
  assert.equal((await run(none.ctx, none.seams)).ok, true);
});

test('a fresh run is not refused by an accepted setup epic', async () => {
  const world = createWorld({ state: 'fresh', overrides: existingEpicRoutes({ labels: [{ name: 'accepted' }] }) });
  assert.equal((await run(world.ctx, world.seams)).ok, true);
});

test('an ours run whose setup-epic marker was planted by another login fails the author check before any write', async () => {
  const world = createWorld({ state: 'ours', overrides: { [ISSUES_ROUTE]: reply(200, [setupEpicIssue({ user: { login: 'stranger' } })]) } });
  await assert.rejects(run(world.ctx, world.seams), /was not written by/);
  assert.deepEqual(writesOf(world), []);
});

// --- adopt (spec 14.4) ------------------------------------------------------------------------------------------

const ADOPT_ARGS = { description: DESCRIPTION, adopt: true };
// #285 fills the kit CODEOWNERS from the release config's accounts.owner.
const ADOPT_FILES = {
  ...RELEASE_FILES, '.github/groundwork/config.json': JSON.stringify({ org: ORG, accounts: { owner: 'wianvdm' } }), '.github/CODEOWNERS': '* @wianvdm\n', LICENSE: 'MIT\n',
  '.github/pull_request_template.md': 'pr template\n', 'scripts/groundwork/stubs/docs/README.md': 'docs readme\n', '.github/ISSUE_TEMPLATE/bug.md': 'bug form\n',
};
const gitBlobSha = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
const releaseSha = (filePath) => releaseEntries(ADOPT_FILES).find((entry) => entry.path === filePath).sha;
const blob = (filePath, sha) => ({ path: filePath, type: 'blob', sha });
/** Kept project paths and kit paths with the kit's own content: none of them collides. */
const PROJECT_TREE = [
  blob('src/app.js', 'p1'), blob('README.md', 'p2'), blob('LICENSE', 'p3'), blob('.github/CODEOWNERS', 'p4'),
  blob('.github/dependabot.yml', releaseSha('.github/dependabot.yml')), blob('version.txt', gitBlobSha('0.0.0\n')),
];

/** A readable foreign target with no gap unless a field says otherwise. */
function foreignRoutes({ repository = {}, empty = false, branch = { protected: false }, tree = { truncated: false, sha: 'tree-main', tree: PROJECT_TREE }, commit } = {}) {
  const defaultBranch = repository.default_branch ?? 'main';
  const head = `head-${defaultBranch}`;
  const headCommit = commit ?? { sha: head, tree: { sha: 'tree-main' } };
  const commits = empty ? reply(409, { message: 'Git Repository is empty.' }) : reply(200, [{ sha: 'c0', author: { login: 'someone' } }]);
  return {
    [`GET ${TARGET_PATH}`]: reply(200, { default_branch: 'main', archived: false, ...repository }),
    [`GET ${TARGET_PATH}/commits?per_page=2`]: commits,
    [`GET ${TARGET_PATH}/commits?per_page=1`]: commits,
    [`GET ${TARGET_PATH}/branches/main`]: reply(200, branch),
    [`GET ${TARGET_PATH}/git/ref/heads/${defaultBranch}`]: reply(200, { object: { sha: head } }),
    [`GET ${TARGET_PATH}/git/commits/${head}`]: reply(200, headCommit),
    [`GET ${TARGET_PATH}/git/trees/${headCommit.tree?.sha}?recursive=1`]: reply(200, tree),
    [`GET ${TARGET_PATH}/labels?per_page=100`]: reply(200, [{ name: 'bug' }, { name: 'Accepted' }]),
    [`GET ${TARGET_PATH}/git/matching-refs/tags/v?per_page=100`]: reply(200, [{ ref: 'refs/tags/v1.0.0' }]),
    [`GET ${TARGET_PATH}/environments?per_page=100`]: reply(200, { total_count: 1, environments: [{ name: 'production' }] }),
    [`GET ${TARGET_PATH}/issues?per_page=100&state=open`]: reply(200, [{ number: 1, type: { name: 'Feature' }, body: 'no headings' }, { number: 2, pull_request: {} }]),
  };
}

const adoptWorld = (gaps, state = 'foreign') => createWorld({ state, files: ADOPT_FILES, args: ADOPT_ARGS, overrides: state === 'foreign' ? foreignRoutes(gaps) : {} });

function planCall({ state = 'foreign', gaps, args = ADOPT_ARGS, files = ADOPT_FILES, overrides = {}, repo = REPO } = {}) {
  const calls = [];
  const fixed = { ...targetRoutes(state, files), ...controlRoutes(files), ...(state === 'foreign' ? foreignRoutes(gaps) : {}), ...overrides };
  // The fixtures name REPO; another target name moves every target route to its path.
  const routes = Object.fromEntries(Object.entries(fixed).map(([key, route]) => [key.replace(TARGET_PATH, `/repos/${ORG}/${repo}`), route]));
  const client = createFixtureClient(routes, { onCall: ({ method, path: callPath }) => calls.push(`${method} ${urlKey(callPath)}`) });
  const request = { op: OP, targetRepo: repo, args };
  return { calls, result: plan({ client, org: ORG, controlRepo: CONTROL, request, config: CONFIG }) };
}

const COLLIDING_TREE = { truncated: false, sha: 'tree-main', tree: [blob('.github/dependabot.yml', 'project-dependabot'), blob('version.txt', 'project-version')] };
const projectTree = (...entries) => ({ truncated: false, sha: 'tree-main', tree: entries });
/** [case, gaps, row name, row detail]: every case is one failing row. */
const GAPS = [
  ['default branch', { repository: { default_branch: 'master' } }, 'default branch', /default branch: master/],
  ['empty repository', { empty: true }, 'empty repository', /empty repository: yes/],
  ['archived', { repository: { archived: true } }, 'archived', /archived: yes/],
  ['protected main', { branch: { protected: true } }, 'protected main', /protected main: set/],
  ['collision', { tree: COLLIDING_TREE }, 'collisions', /collisions: \.github\/dependabot\.yml, version\.txt/],
  ['directory at a kit file', { tree: projectTree({ path: 'scripts/verify', type: 'tree', sha: 't1' }, blob('scripts/verify/run.sh', 'p1')) }, 'collisions', /collisions: scripts\/verify is a tree/],
  ['file at a kit directory', { tree: projectTree(blob('docs', 'p1')) }, 'collisions', /collisions: docs is a blob/],
  ['submodule at a kit path', { tree: projectTree({ path: 'scripts/verify', type: 'commit', sha: 'c9' }) }, 'collisions', /collisions: scripts\/verify is a commit/],
  ['truncated target tree', { tree: { truncated: true, tree: [] } }, 'collisions', /collisions: target tree is truncated/],
  ['tree response without a tree list', { tree: { truncated: false } }, 'collisions', /collisions: target tree response has no tree list/],
  ['head commit without a tree SHA', { commit: { sha: 'head-main', tree: {} } }, 'collisions', /collisions: head commit head-main has no tree SHA/],
  ['root CODEOWNERS the kit file would shadow', { tree: projectTree(blob('CODEOWNERS', 'p1')) }, 'collisions', /collisions: CODEOWNERS would be shadowed by \.github\/CODEOWNERS, move it there/],
  ['docs CODEOWNERS the kit file would shadow', { tree: projectTree(blob('docs/CODEOWNERS', 'p1')) }, 'collisions', /collisions: docs\/CODEOWNERS would be shadowed by \.github\/CODEOWNERS, move it there/],
  ['PULL_REQUEST_TEMPLATE.md in another case than the kit file (#306 AC1)', { tree: projectTree(blob('.github/PULL_REQUEST_TEMPLATE.md', 'p1')) }, 'collisions', /collisions: \.github\/PULL_REQUEST_TEMPLATE\.md/],
  ['docs/readme.md in another case than the kit file (#306 AC1)', { tree: projectTree(blob('docs/readme.md', 'p1')) }, 'collisions', /collisions: docs\/readme\.md/],
  ['issue_template directory in another case than the kit directory (#306 AC1)', { tree: projectTree(blob('.github/issue_template/bug.md', 'p1')) }, 'collisions', /collisions: \.github\/issue_template/],
  ['symlink at a kit file (#306 AC3)', { tree: projectTree({ ...blob('scripts/verify', 'p1'), mode: '120000' }) }, 'collisions', /collisions: scripts\/verify is a symlink/],
  ['symlink at the kit CODEOWNERS (#306 AC3)', { tree: projectTree({ ...blob('.github/CODEOWNERS', 'p4'), mode: '120000' }) }, 'collisions', /collisions: \.github\/CODEOWNERS is a symlink/],
];

test('AC2 plan without the opt-in makes no call and adds nothing', async () => {
  const { calls, result } = planCall({ args: { description: DESCRIPTION } });
  assert.deepEqual(await result, {});
  assert.deepEqual(calls, []);
});

test('AC2 plan lists every failing and reported row of a foreign target from GET calls only', async () => {
  const { calls, result } = planCall();
  const { facts, problem } = await result;
  assert.equal(problem, undefined);
  assert.deepEqual(facts.slice(0, 2), [`Adoption preflight against ${TAG}: 0 failing row(s)`, 'If the target is still foreign when apply runs, apply merges the kit into main at the target head']);
  const rows = ['target head: head-main', 'ok default branch: main', 'ok empty repository: no', 'ok archived: no', 'ok protected main: not set', 'ok collisions: none',
    'report rulesets the sync deletes: none', 'report labels the sync deletes: bug', 'report v* tags: v1.0.0', 'report environments: production', 'report open issues failing issue-format: 1', 'report license: LICENSE',
    'report secrets: not read; check them in the browser', 'report merge settings: not read; pass 1 sets squash-only'];
  assert.deepEqual(facts.slice(2), rows);
  assert.ok(calls.length > 0);
  assert.deepEqual(calls.filter((call) => !call.startsWith('GET ')), []);
});

for (const [name, gaps, rowName, row] of GAPS) {
  test(`AC2 plan marks a ${name} as a failing row and still lists the reported rows`, async () => {
    const { facts } = await planCall({ gaps }).result;
    assert.match(facts[0], /[1-9] failing row\(s\)$/);
    assert.equal(facts[1], 'Apply stops before any write');
    assert.ok(facts.some((fact) => fact.startsWith('FAIL ') && row.test(fact)), facts.join('\n'));
    assert.ok(facts.some((fact) => fact.startsWith('report secrets')));
  });

  test(`AC3 apply with a ${name} names the row and stops before any write call or target grant`, async () => {
    const world = adoptWorld(gaps);
    await assert.rejects(run(world.ctx, world.seams), (error) => error instanceof SettingsError && error.message.startsWith(`adopt preflight failed: ${rowName}`));
    assert.ok(world.logs.some((line) => line.startsWith('FAIL ') && row.test(line)), world.logs.join('\n'));
    assert.deepEqual(writesOf(world), []);
    assert.deepEqual(world.grants.map((grant) => grant.permissions), [CONTROL_READ_PERMISSIONS]);
  });
}

const NO_COLLISION_TREES = [
  ['a root readme in another case or extension', [blob('readme.rst', 'p1')]],
  ['License in another case', [blob('License', 'p1')]],
  ['a symlink at README.md', [{ ...blob('README.md', 'p1'), mode: '120000' }]],
  ['a symlink at LICENSE', [{ ...blob('LICENSE', 'p1'), mode: '120000' }]],
  ['a README.md that is a tree', [{ path: 'README.md', type: 'tree', sha: 't1' }, blob('README.md/intro.md', 'p2')]],
  ['a LICENSE that is a tree', [{ path: 'LICENSE', type: 'tree', sha: 't2' }, blob('LICENSE/mit.txt', 'p3')]],
  ['a submodule at README.md', [{ path: 'README.md', mode: '160000', type: 'commit', sha: 'c9' }]],
];

for (const [name, entries] of NO_COLLISION_TREES) {
  test(`#306 AC2 AC3 AC4 ${name} is no collision, in plan and in apply`, async () => {
    const tree = projectTree(...entries);
    const { facts } = await planCall({ gaps: { tree } }).result;
    assert.ok(facts.includes('ok collisions: none'), facts.join('\n'));
    const merged = adoptTreeEntries({ ...expectedTree(ADOPT_FILES), target: { tree: tree.tree } });
    const blobReplies = merged.filter((entry) => entry.sha).map((entry) => reply(201, { sha: entry.sha }));
    const { [`GET ${TARGET_PATH}/labels?per_page=100`]: _labels, ...treeRoutes } = foreignRoutes({ tree });
    const world = adoptApplyWorld({ ...treeRoutes, [`POST ${TARGET_PATH}/git/blobs`]: blobReplies });
    const result = await run(world.ctx, world.seams);
    assert.equal(result.ok, true, result.summary);
    const treeBody = bodyOf(world, `POST ${TARGET_PATH}/git/trees`);
    assert.equal(treeBody.base_tree, 'tree-main', 'the merge keeps the project tree, the README.md directory included');
    const posted = treeBody.tree.map((entry) => entry.path);
    assert.equal(posted.includes('README.md'), !entries.some((entry) => /^readme/i.test(entry.path)), 'the kit README.md is written only when the root holds no readme');
  });
}

const PROJECT_CODEOWNERS = '/src/ @project-team\n';
const KIT_CODEOWNERS = ADOPT_FILES['.github/CODEOWNERS'];

/** An apply world on a clean foreign target: the kit blobs the merge posts come back with their release SHAs. */
/** A project label the kit does not ship: the full sync deletes it, so only after the ref update. */
const PROJECT_LABEL = { name: 'bug', color: 'd73a4a', description: 'Something is wrong' };
const LABEL_EDITS = new Set(['PATCH', 'DELETE']);
const labelEditsOf = (world) => writesOf(world).filter((call) => LABEL_EDITS.has(call.method) && call.path.startsWith(`${TARGET_PATH}/labels/`));

function adoptApplyWorld(overrides = {}, files = ADOPT_FILES) {
  const { treeEntries, contents } = expectedTree(files);
  const merged = adoptTreeEntries({ treeEntries, contents, target: { tree: PROJECT_TREE, codeowners: PROJECT_CODEOWNERS } });
  return createWorld({
    state: 'foreign',
    files,
    args: ADOPT_ARGS,
    overrides: {
      ...foreignRoutes(),
      [`GET ${TARGET_PATH}/labels?per_page=100`]: [reply(200, [PROJECT_LABEL]), reply(200, [PROJECT_LABEL, ...LABELS]), reply(200, LABELS)],
      [`DELETE ${TARGET_PATH}/labels/bug`]: reply(204),
      [`GET ${TARGET_PATH}/git/blobs/p4`]: reply(200, { content: base64(PROJECT_CODEOWNERS), encoding: 'base64' }),
      [`POST ${TARGET_PATH}/git/blobs`]: merged.filter((entry) => entry.sha).map((entry) => reply(201, { sha: entry.sha })),
      ...overrides,
    },
  });
}

const bodyOf = (world, line) => world.bodies.find((call) => `${call.method} ${call.path}` === line)?.body;

test('#274 AC1 AC2 AC4 apply merges the kit over the target tree at the pinned head, keeping project files', async () => {
  const world = adoptApplyWorld();
  const result = await run(world.ctx, world.seams);
  assert.equal(result.ok, true, result.summary);
  const lines = result.summary.split('\n');
  for (const line of ['- inspect: foreign', '- target head: head-main', '- ok collisions: none', '- adopt commit: pushed commit-1']) assert.ok(lines.includes(line), line);
  assert.ok(world.calls.some((call) => call.path === `${TARGET_PATH}/git/commits/head-main`), 'the tree SHA comes from the head commit');
  assert.ok(world.calls.some((call) => call.path === `${TARGET_PATH}/git/trees/tree-main`), 'the tree is read by its own SHA');
  const tree = bodyOf(world, `POST ${TARGET_PATH}/git/trees`);
  assert.equal(tree.base_tree, 'tree-main', 'the kit is written over the existing tree');
  const written = new Map(tree.tree.map((entry) => [entry.path, entry]));
  for (const kept of ['src/app.js', 'README.md', 'LICENSE']) assert.equal(written.has(kept), false, `${kept} stays the project's`);
  assert.equal(written.get('.github/CODEOWNERS').content, `${PROJECT_CODEOWNERS}${KIT_CODEOWNERS}`);
  assert.deepEqual(bodyOf(world, `POST ${TARGET_PATH}/git/commits`).parents, ['head-main']);
  assert.deepEqual(bodyOf(world, `PATCH ${TARGET_PATH}/git/refs/heads/main`), { sha: 'commit-1', force: false });
  assert.deepEqual(world.grants.map((grant) => grant.permissions), [CONTROL_READ_PERMISSIONS, PERMISSIONS]);
  assert.equal(world.calls.some((call) => call.path === `/orgs/${ORG}/repos`), false);
});

test('#274 adopt creates the missing kit labels before the commit and updates or deletes project labels only after the ref update', async () => {
  const world = adoptApplyWorld();
  const result = await run(world.ctx, world.seams);
  assert.equal(result.ok, true, result.summary);
  assert.ok(result.summary.split('\n').includes('- labels (missing kit labels): 2 created'), result.summary);
  const order = [`POST ${TARGET_PATH}/labels`, `POST ${TARGET_PATH}/git/commits`, `PATCH ${TARGET_PATH}/git/refs/heads/main`, `DELETE ${TARGET_PATH}/labels/bug`].map((line) => indexOfLine(world, line));
  assert.ok(order.every((index) => index >= 0), order.join(','));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  const commit = order[1];
  assert.deepEqual(world.calls.filter((call, index) => index < commit && call.method === 'POST' && call.path === `${TARGET_PATH}/labels`).length, 2);
  assert.deepEqual(labelEditsOf(world).map(lineOf), [`DELETE ${TARGET_PATH}/labels/bug`]);
});

test('#274 adopt creates only the kit labels the target lacks and changes a held one only after the ref update', async () => {
  const heldKitLabel = { name: 'Dependencies', color: '000000', description: 'old' };
  const live = [PROJECT_LABEL, heldKitLabel];
  const world = adoptApplyWorld({
    [`GET ${TARGET_PATH}/labels?per_page=100`]: [reply(200, live), reply(200, [...live, LABELS[1]]), reply(200, LABELS)],
    [`PATCH ${TARGET_PATH}/labels/Dependencies`]: reply(200),
  });
  const result = await run(world.ctx, world.seams);
  assert.equal(result.ok, true, result.summary);
  assert.ok(result.summary.split('\n').includes('- labels (missing kit labels): 1 created'), result.summary);
  const created = world.bodies.filter((call) => call.method === 'POST' && call.path === `${TARGET_PATH}/labels`).map((call) => call.body.name);
  assert.deepEqual(created, ['accepted']);
  const refUpdate = indexOfLine(world, `PATCH ${TARGET_PATH}/git/refs/heads/main`);
  const edits = world.calls.map((call, index) => ({ ...call, index })).filter((call) => lineOf(call) === `PATCH ${TARGET_PATH}/labels/Dependencies`);
  assert.equal(edits.length, 1);
  assert.ok(edits[0].index > refUpdate, 'the held kit label changes only after the ref update');
});

test('#274 adopt with a release tree whose settings fail validation refuses before any write', async () => {
  const brokenLabels = JSON.stringify({ schemaVersion: 1, labels: [{ name: 'dependencies', description: 'no color' }] });
  const world = adoptApplyWorld({}, { ...ADOPT_FILES, '.github/groundwork/labels.json': brokenLabels });
  await assert.rejects(run(world.ctx, world.seams), (error) => error instanceof SettingsError && /needs string color and description/.test(error.message));
  assert.deepEqual(writesOf(world), []);
});

test('#274 a main that moves after the label create refuses the commit and leaves every project label unchanged', async () => {
  const head = (sha) => reply(200, { object: { sha } });
  const world = adoptApplyWorld({ [`GET ${TARGET_PATH}/git/ref/heads/main`]: [head('head-main'), head('head-main'), head('head-moved')] });
  await assert.rejects(run(world.ctx, world.seams), (error) => error instanceof SettingsError && /main moved from head-main to head-moved after the adopt preflight; no commit was made/.test(error.message));
  assert.ok(indexOfLine(world, `POST ${TARGET_PATH}/labels`) >= 0, 'the missing kit labels were created');
  assert.deepEqual(labelEditsOf(world), []);
  assert.deepEqual(writesOf(world).filter((call) => call.path.includes('/git/')), []);
});

test('#274 AC4 apply refuses before any write, label sync included, when main moved after the preflight read', async () => {
  const moved = [reply(200, { object: { sha: 'head-main' } }), reply(200, { object: { sha: 'head-moved' } })];
  const world = adoptApplyWorld({ [`GET ${TARGET_PATH}/git/ref/heads/main`]: moved });
  await assert.rejects(run(world.ctx, world.seams), (error) => error instanceof SettingsError && /main moved from head-main to head-moved/.test(error.message));
  assert.deepEqual(writesOf(world), []);
});

test('#274 a main that moves during the blob posts refuses the ref update with the same rerun advice', async () => {
  const world = adoptApplyWorld({ [`PATCH ${TARGET_PATH}/git/refs/heads/main`]: reply(422, { message: 'Update is not a fast forward' }) });
  await assert.rejects(run(world.ctx, world.seams), (error) => error instanceof SettingsError && /main moved during the commit; no ref update was made, rerun bootstrap/.test(error.message));
  assert.deepEqual(labelEditsOf(world), []);
});

test('#274 the plan reports a license-like file as kept and a missing one as left to the repository owner', async () => {
  const withLicenseMd = projectTree(blob('src/app.js', 'p1'), blob('LICENSE.md', 'p2'));
  const { facts } = await planCall({ gaps: { tree: withLicenseMd } }).result;
  assert.ok(facts.includes('report license: LICENSE.md'), facts.join('\n'));
  const { facts: none } = await planCall({ gaps: { tree: projectTree(blob('src/app.js', 'p1')) } }).result;
  assert.ok(none.includes('report license: none; adopt adds none, the repository owner picks one'), none.join('\n'));
});

test('#274 AC3 a colliding workflow path makes apply refuse before any write, naming the path', async () => {
  const tree = projectTree(blob('.github/workflows/ci.yml', 'project-ci'), blob('src/app.js', 'p1'));
  const world = adoptApplyWorld(foreignRoutes({ tree }));
  await assert.rejects(run(world.ctx, world.seams), (error) => error instanceof SettingsError && error.message.includes('.github/workflows/ci.yml'));
  assert.deepEqual(writesOf(world), []);
  assert.deepEqual(world.grants.map((grant) => grant.permissions), [CONTROL_READ_PERMISSIONS]);
});

test('adopt on an absent or fresh target is refused in plan and in apply before any write', async () => {
  for (const state of ['absent', 'fresh']) {
    const message = new RegExp(`is ${state === 'absent' ? 'absent or private \\(these tokens read public data only\\)' : state}, nothing to adopt`);
    assert.match((await planCall({ state }).result).problem, message);
    const world = adoptWorld(undefined, state);
    await assert.rejects(run(world.ctx, world.seams), message);
    assert.deepEqual(writesOf(world), []);
    assert.deepEqual(world.grants.map((grant) => grant.permissions), [CONTROL_READ_PERMISSIONS]);
  }
});

test('adopt on an ours target resumes as usual', async () => {
  const { result } = planCall({ state: 'ours' });
  assert.deepEqual((await result).facts, ['Adopt: the target is a groundwork project, so bootstrap resumes as usual', 'report repository rulesets: none']);
  const world = adoptWorld(undefined, 'ours');
  assert.equal((await run(world.ctx, world.seams)).ok, true);
});

test('AC2 a long row keeps its count within the rendered fact length', async () => {
  const labels = Array.from({ length: 30 }, (_, index) => ({ name: `project-label-number-${index}` }));
  const { facts } = await planCall({ overrides: { [`GET ${TARGET_PATH}/labels?per_page=100`]: reply(200, labels) } }).result;
  const row = facts.find((fact) => fact.startsWith('report labels the sync deletes: '));
  assert.ok(row.length <= 200, row);
  assert.match(row, / and \d+ more$/);
});

test('plan turns a missing or malformed labels.json into a problem instead of a crash', async () => {
  const missing = { ...ADOPT_FILES };
  delete missing['.github/groundwork/labels.json'];
  for (const files of [missing, ...['{not json', '{"labels":[null]}', 'null', '{"labels":["x"]}', '{"labels":[{}]}', '{"labels":[{"name":5}]}'].map((text) => ({ ...ADOPT_FILES, '.github/groundwork/labels.json': text }))]) {
    const { problem } = await planCall({ files }).result;
    assert.match(problem, /labels\.json in the release tree is missing or not a label list/);
  }
});

test('AC2 every plan fact fits the 200-character render limit for a 100-character repository name', async () => {
  const repo = 'r'.repeat(100);
  const { facts, problem } = await planCall({ repo, gaps: { tree: COLLIDING_TREE } }).result;
  assert.equal(problem, undefined);
  for (const fact of facts) assert.ok(fact.length <= 200, fact);
  assert.equal(facts[1], 'Apply stops before any write');
  const { facts: clean } = await planCall({ repo }).result;
  for (const fact of clean) assert.ok(fact.length <= 200, fact);
  assert.equal(clean[1], 'If the target is still foreign when apply runs, apply merges the kit into main at the target head');
});

test('#274 a long default branch name is capped so its fact keeps ", must be main"', async () => {
  const branch = 'b'.repeat(240);
  const overrides = { [`GET ${TARGET_PATH}/git/ref/heads/${branch}`]: reply(200, { object: { sha: 'head-long' } }), [`GET ${TARGET_PATH}/git/commits/head-long`]: reply(200, { sha: 'head-long', tree: { sha: 'tree-long' } }), [`GET ${TARGET_PATH}/git/trees/tree-long?recursive=1`]: reply(200, { truncated: false, sha: 'tree-long', tree: [] }) };
  const { facts } = await planCall({ gaps: { repository: { default_branch: branch } }, overrides }).result;
  const row = facts.find((fact) => fact.startsWith('FAIL default branch: '));
  assert.ok(row.length <= 200, row);
  assert.match(row, /, must be main$/);
});

// --- #300 repository rulesets ------------------------------------------------------------------------------------

const RULESETS_KEY = `GET ${TARGET_PATH}/rulesets?includes_parents=false&per_page=100`;
const LONG_RULESET_NAME = `legacy ${'n'.repeat(93)}`;
const TARGET_RULESETS = [
  { id: 1, name: LONG_RULESET_NAME, enforcement: 'active', target: 'branch', source_type: 'Repository' },
  { id: 2, name: 'release tags', enforcement: 'evaluate', target: 'tag', source_type: 'Repository' },
  { id: 3, name: 'push guard', enforcement: 'disabled', target: 'push', source_type: 'Repository' },
];
const RULESET_NAMES = TARGET_RULESETS.map((ruleset) => ruleset.name);
const withRulesets = { [RULESETS_KEY]: reply(200, TARGET_RULESETS) };
const deleteRoutes = Object.fromEntries(TARGET_RULESETS.map(({ id }) => [`DELETE ${TARGET_PATH}/rulesets/${id}`, reply(204)]));

test('#300 AC1 plan lists every repository ruleset with enforcement and target, uncut, from GET calls only', async () => {
  const { calls, result } = planCall({ overrides: withRulesets });
  const { facts } = await result;
  const rows = facts.filter((fact) => fact.startsWith('report rulesets the sync deletes: '));
  assert.deepEqual(rows, [
    `report rulesets the sync deletes: enforcement active, target branch, name "${LONG_RULESET_NAME}"`,
    'report rulesets the sync deletes: enforcement evaluate, target tag, name "release tags"',
    'report rulesets the sync deletes: enforcement disabled, target push, name "push guard"',
  ]);
  for (const row of rows) assert.ok(row.length <= 200, row);
  assert.deepEqual(calls.filter((call) => !call.startsWith('GET ')), []);
});

test('#300 AC2 the protected main row names a classic branch protection rule', async () => {
  const { facts } = await planCall({ gaps: { branch: { protected: true, protection: { enabled: true } } }, overrides: withRulesets }).result;
  assert.ok(facts.includes('FAIL protected main: set by a classic branch protection rule: delete it in settings/branches'), facts.join('\n'));
});

test('#300 AC2 the protected main row names the branch rulesets when no classic rule is set', async () => {
  const { facts } = await planCall({ gaps: { branch: { protected: true, protection: { enabled: false } } }, overrides: withRulesets }).result;
  const row = facts.find((fact) => fact.startsWith('FAIL protected main: '));
  assert.equal(row, `FAIL protected main: set by a ruleset: "${LONG_RULESET_NAME}"; disable it and name it in replaceRulesets`);
});

const replaceWorld = (replaceRulesets) => {
  const world = adoptApplyWorld({ ...withRulesets, ...deleteRoutes });
  const args = replaceRulesets === undefined ? ADOPT_ARGS : { ...ADOPT_ARGS, replaceRulesets };
  world.ctx.env.INPUT_ARGS = JSON.stringify(args);
  return world;
};

test('#300 AC3 apply with replaceRulesets equal to the live names proceeds and deletes those rulesets', async () => {
  const world = replaceWorld([...RULESET_NAMES].reverse());
  const result = await run(world.ctx, world.seams);
  assert.equal(result.ok, true, result.summary);
  assert.ok(result.summary.split('\n').includes(`- rulesets named for replacement: \`${RULESET_NAMES.map((name) => JSON.stringify(name)).join(', ')}\``), result.summary);
  for (const { id } of TARGET_RULESETS) assert.ok(indexOfLine(world, `DELETE ${TARGET_PATH}/rulesets/${id}`) >= 0, String(id));
});

for (const [name, replaceRulesets, message] of [
  ['a missing name', RULESET_NAMES.slice(0, 2), /not named: "push guard"/],
  ['an extra name', [...RULESET_NAMES, 'gone'], /named but absent: "gone"/],
  ['no name list', undefined, /replaceRulesets is missing/],
]) {
  test(`#300 AC3 apply with ${name} refuses before any write call, naming the difference`, async () => {
    const world = replaceWorld(replaceRulesets);
    await assert.rejects(run(world.ctx, world.seams), (error) => error instanceof SettingsError && message.test(error.message));
    assert.deepEqual(writesOf(world), []);
  });
}

test('#300 AC3 apply without replaceRulesets proceeds on a target with no repository ruleset', async () => {
  const world = adoptApplyWorld({ [RULESETS_KEY]: reply(200, [{ id: 9, name: 'org rule', enforcement: 'active', target: 'branch', source_type: 'Organization' }]) });
  const result = await run(world.ctx, world.seams);
  assert.equal(result.ok, true, result.summary);
  assert.ok(result.summary.split('\n').includes('- rulesets named for replacement: none'), result.summary);
});

// --- #301 review round 1 ---------------------------------------------------------------------------------------

const ruleset = (id, name, extra = {}) => ({ id, name, enforcement: 'active', target: 'branch', source_type: 'Repository', ...extra });
const rulesetWrites = (world) => writesOf(world).filter((call) => call.path.startsWith(`${TARGET_PATH}/rulesets`));
/** admin-run's safeText, so a test sees what the run page shows. */
const rendered = (fact) => fact.replace(/[^\x20-\x7e]+/g, ' ').replace(/[`<>|]/g, "'").trim().slice(0, 200);

/** Joins the `ruleset name part` facts back into names, the way the owner copies them. */
function namesFromParts(facts) {
  const names = [];
  let literal = '';
  for (const fact of facts) {
    const part = /^report ruleset name part (\d+)\/(\d+): \[(.*)\]$/.exec(fact);
    if (part === null) continue;
    literal += part[3];
    if (part[1] !== part[2]) continue;
    names.push(JSON.parse(literal));
    literal = '';
  }
  return names;
}

const GUARD_REFUSAL = /step \d+\/\d+ rulesets: undeclared repository rulesets not named in replaceRulesets, no ruleset was changed; rerun with adopt: true and replaceRulesets, or delete them in settings\/rules: "added later"$/;

test('#301 an ours rerun refuses before any ruleset write when an undeclared ruleset is not named', async () => {
  const world = createWorld({ state: 'ours', files: ADOPT_FILES, args: ADOPT_ARGS, overrides: { [RULESETS_KEY]: reply(200, [ruleset(5, 'added later')]) } });
  await assert.rejects(run(world.ctx, world.seams), (error) => error instanceof SettingsError && GUARD_REFUSAL.test(error.message));
  assert.deepEqual(rulesetWrites(world), []);
});

test('#301 an ours rerun without adopt refuses the same way', async () => {
  const world = createWorld({ state: 'ours', files: ADOPT_FILES, overrides: { [RULESETS_KEY]: reply(200, [ruleset(5, 'added later')]) } });
  await assert.rejects(run(world.ctx, world.seams), GUARD_REFUSAL);
  assert.deepEqual(rulesetWrites(world), []);
});

test('#301 an ours rerun deletes an undeclared ruleset the owner named', async () => {
  const world = createWorld({
    state: 'ours', files: ADOPT_FILES, args: { ...ADOPT_ARGS, replaceRulesets: ['legacy', 'added later'] },
    overrides: { [RULESETS_KEY]: reply(200, [ruleset(5, 'added later')]), [`DELETE ${TARGET_PATH}/rulesets/5`]: reply(204) },
  });
  assert.equal((await run(world.ctx, world.seams)).ok, true);
  assert.ok(indexOfLine(world, `DELETE ${TARGET_PATH}/rulesets/5`) >= 0);
});

test('#301 a ruleset added after the adopt check in the same run stops the rulesets step and is not deleted', async () => {
  const legacy = ruleset(1, 'legacy');
  const late = ruleset(6, 'added later');
  const world = adoptApplyWorld({ [RULESETS_KEY]: [reply(200, [legacy]), reply(200, [legacy]), ...Array.from({ length: 6 }, () => reply(200, [legacy, late]))], [`DELETE ${TARGET_PATH}/rulesets/1`]: reply(204) });
  world.ctx.env.INPUT_ARGS = JSON.stringify({ ...ADOPT_ARGS, replaceRulesets: ['legacy'] });
  await assert.rejects(run(world.ctx, world.seams), GUARD_REFUSAL);
  assert.deepEqual(rulesetWrites(world), []);
});

test('#301 plan on an ours target with adopt lists the repository rulesets again', async () => {
  const { facts } = await planCall({ state: 'ours', overrides: { [RULESETS_KEY]: reply(200, [ruleset(5, 'added later')]) } }).result;
  assert.equal(facts[0], 'Adopt: the target is a groundwork project, so bootstrap resumes as usual');
  assert.ok(facts.includes('report repository rulesets: enforcement active, target branch, name "added later"'), facts.join('\n'));
  const { facts: withKit } = await planCall({ state: 'ours', overrides: { [RULESETS_KEY]: reply(200, [ruleset(4, 'main'), ruleset(5, 'added later')]) } }).result;
  assert.ok(withKit.includes('report repository rulesets: kit ruleset, kept, enforcement active, target branch, name "main"'), withKit.join('\n'));
  assert.ok(withKit.includes('report repository rulesets: enforcement active, target branch, name "added later"'), withKit.join('\n'));
});

test('#301 replaceRulesets [] proceeds on a target with none and refuses against live rulesets', async () => {
  const none = adoptApplyWorld();
  none.ctx.env.INPUT_ARGS = JSON.stringify({ ...ADOPT_ARGS, replaceRulesets: [] });
  assert.equal((await run(none.ctx, none.seams)).ok, true);
  const live = replaceWorld([]);
  await assert.rejects(run(live.ctx, live.seams), /not named: /);
  assert.deepEqual(writesOf(live), []);
});

test('#301 long and non-ASCII ruleset names render uncut and copyable within the fact limit', async () => {
  const name = `règles → main \`x\` <a|b> ${'é'.repeat(200)}`.slice(0, 200);
  const plain = 'n'.repeat(170);
  const { facts } = await planCall({ overrides: { [RULESETS_KEY]: reply(200, [ruleset(7, name), ruleset(8, plain)]) } }).result;
  for (const fact of facts) assert.equal(rendered(fact), fact, fact);
  assert.ok(facts.includes('report rulesets the sync deletes: enforcement active, target branch, name in parts below'), facts.join('\n'));
  assert.deepEqual(namesFromParts(facts), [name, plain]);
});

test('#301 the protected main row names a lone long ruleset and skips disabled ones', async () => {
  const long = 'r'.repeat(130);
  const branch = { protected: true, protection: { enabled: false } };
  const { facts } = await planCall({ gaps: { branch }, overrides: { [RULESETS_KEY]: reply(200, [ruleset(1, long)]) } }).result;
  const row = facts.find((fact) => fact.startsWith('FAIL protected main: '));
  assert.doesNotMatch(row, /and 1 more/);
  assert.equal(row, 'FAIL protected main: set by 1 repository ruleset(s), see the rulesets the sync deletes rows; disable and name each in replaceRulesets');
  const { facts: two } = await planCall({ gaps: { branch }, overrides: { [RULESETS_KEY]: reply(200, [ruleset(1, long), ruleset(2, 's'.repeat(130))]) } }).result;
  assert.ok(two.includes('FAIL protected main: set by 2 repository ruleset(s), see the rulesets the sync deletes rows; disable and name each in replaceRulesets'), two.join('\n'));
  const { facts: accented } = await planCall({ gaps: { branch }, overrides: { [RULESETS_KEY]: reply(200, [ruleset(2, 'règles')]) } }).result;
  assert.ok(accented.includes('FAIL protected main: set by a ruleset: "r\\u00e8gles"; disable it and name it in replaceRulesets'), accented.join('\n'));
  const { facts: disabled } = await planCall({ gaps: { branch }, overrides: { [RULESETS_KEY]: reply(200, [ruleset(1, 'off', { enforcement: 'disabled' })]) } }).result;
  assert.ok(disabled.includes('FAIL protected main: set by a ruleset outside this repository: exclude the repository from it'), disabled.join('\n'));
});

// --- #301 review round 2 ---------------------------------------------------------------------------------------

/** admin-run cuts a refusal at 200 characters, so the reason and the advice must come before the first name. */
function assertReasonFirst(message, reason) {
  const firstName = message.indexOf(': "');
  assert.ok(firstName > 0 && firstName < 200, message);
  assert.ok(message.slice(0, firstName).includes(reason), message);
}

test('#301 refusals with a 200-character name keep the reason and advice within the first 200 characters', async () => {
  const name = 'x'.repeat(200);
  const missing = adoptApplyWorld({ [RULESETS_KEY]: reply(200, [ruleset(1, name)]) });
  await assert.rejects(run(missing.ctx, missing.seams), (error) => {
    assertReasonFirst(error.message, 'replaceRulesets is missing; no write was made, copy the names from the plan rows rulesets the sync deletes');
    return error.message.endsWith(`"${name}"`);
  });
  const differ = adoptApplyWorld({ [RULESETS_KEY]: reply(200, [ruleset(1, name)]) });
  differ.ctx.env.INPUT_ARGS = JSON.stringify({ ...ADOPT_ARGS, replaceRulesets: [] });
  await assert.rejects(run(differ.ctx, differ.seams), (error) => {
    assertReasonFirst(error.message, 'differ from replaceRulesets; no write was made, copy the names from the plan rows rulesets the sync deletes');
    return error.message.endsWith(`not named: "${name}"`);
  });
  const guard = createWorld({ state: 'ours', files: ADOPT_FILES, overrides: { [RULESETS_KEY]: reply(200, [ruleset(5, name)]) } });
  await assert.rejects(run(guard.ctx, guard.seams), (error) => {
    assertReasonFirst(error.message, 'no ruleset was changed; rerun with adopt: true and replaceRulesets, or delete them in settings/rules');
    return error.message.endsWith(`"${name}"`);
  });
});

test('#301 the apply summary prints ruleset names as escaped literals in one code span', async () => {
  const name = '[Rerun required](https://example.invalid) `x`';
  const world = adoptApplyWorld({ [RULESETS_KEY]: reply(200, [ruleset(1, name)]), [`DELETE ${TARGET_PATH}/rulesets/1`]: reply(204) });
  world.ctx.env.INPUT_ARGS = JSON.stringify({ ...ADOPT_ARGS, replaceRulesets: [name] });
  const result = await run(world.ctx, world.seams);
  const line = result.summary.split('\n').find((entry) => entry.startsWith('- rulesets named for replacement: '));
  assert.equal(line, '- rulesets named for replacement: `"[Rerun required](https://example.invalid) \\u0060x\\u0060"`');
});
