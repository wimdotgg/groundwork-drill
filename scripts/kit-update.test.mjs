import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fsPromises, { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createFixtureClient } from './lib/github.mjs';
import { GROUNDWORK_ONLY_KEYS, loadConfig, repoRoot, withoutGroundworkOnlyKeys } from './lib/config.mjs';
import { KIT_PATHS, UNMODIFIED_ONLY_PATHS, auditPlan, commitPlan, isKitPath, main, mergeConfig, rewritePins, run } from './kit-update.mjs';

const execFileAsync = promisify(execFile);
const controlConfig = JSON.parse(await readFile(path.join(repoRoot(import.meta.url), '.github/groundwork/config.json'), 'utf8'));
// A project starts without groundwork's own keys, and so do the releases before them.
const realConfigText = `${JSON.stringify(withoutGroundworkOnlyKeys(controlConfig), null, 2)}\n`;
const realConfig = JSON.parse(realConfigText);
const CONTROL_API = `/repos/${realConfig.org}/${realConfig.controlRepo}`;
const OLD_TAG = 'v1.0.0';
const NEW_TAG = 'v1.1.0';
const COMMITS = { [OLD_TAG]: 'c'.repeat(40), [NEW_TAG]: 'd'.repeat(40) };
const projectRepository = async () => ({ owner: 'acme', repo: 'shop' });
const KEPT_PATH = '.github/groundwork/kept-files.json';
// Without a ref GitHub answers from the default branch.
const KEPT_ROUTE = `GET /repos/acme/shop/contents/${KEPT_PATH}`;
const REPOSITORY_ROUTE = 'GET /repos/acme/shop';
const CUTOVER_PATH = '.github/groundwork/gate-cutover.json';
const CUTOVER_ROUTE = `GET /repos/acme/shop/contents/${CUTOVER_PATH}`;
const CHORE_ROUTE = 'GET /repos/acme/shop/issues/12';
const DONE_CHORE = { number: 12, state: 'closed', state_reason: 'completed', type: { name: 'Chore' } };
const NO_NETWORK_CLIENT = createFixtureClient({});
// main builds its client from env; createClient refuses outside Actions without the GH_TOKEN that token.mjs exec sets.
const AGENT_ENV = { GH_TOKEN: 'test-token' };

function blobSha(text) {
  const content = Buffer.from(text);
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

function reply(status, data = {}) {
  return { status, data, headers: {} };
}

/** @param {Record<string, string | { text: string, mode: string }>} files */
function tagRoutes(tag, files) {
  const entries = Object.entries(files).map(([filePath, file]) => [filePath, typeof file === 'string' ? { text: file, mode: '100644' } : file]);
  const routes = {
    [KEPT_ROUTE]: reply(404, { message: 'Not Found' }),
    [REPOSITORY_ROUTE]: reply(200, { full_name: 'acme/shop' }),
    ...cutover('{"schemaVersion":1,"issue":12}'),
    [CHORE_ROUTE]: reply(200, DONE_CHORE),
    [`GET ${CONTROL_API}/git/ref/tags/${tag}`]: reply(200, { object: { type: 'commit', sha: COMMITS[tag] } }),
    [`GET ${CONTROL_API}/git/trees/${COMMITS[tag]}?recursive=1`]: reply(200, {
      truncated: false,
      tree: entries.map(([filePath, { text, mode }]) => ({ path: filePath, mode, type: 'blob', sha: blobSha(text) })),
    }),
  };
  for (const [, { text }] of entries) {
    routes[`GET ${CONTROL_API}/git/blobs/${blobSha(text)}`] = reply(200, { content: Buffer.from(text).toString('base64') });
  }
  return routes;
}

function releasesClient(oldFiles, newFiles, extraRoutes = {}) {
  return createFixtureClient({ ...tagRoutes(OLD_TAG, oldFiles), ...tagRoutes(NEW_TAG, newFiles), ...extraRoutes });
}

const fileReply = (bytes) => reply(200, { type: 'file', encoding: 'base64', content: Buffer.from(bytes).toString('base64') });
const keptFile = (bytes) => ({ [KEPT_ROUTE]: fileReply(bytes) });
const cutover = (bytes) => ({ [CUTOVER_ROUTE]: fileReply(bytes) });
const keptList = (kept) => keptFile(JSON.stringify({ schemaVersion: 1, kept }));

async function createProject(files, { branch = 'issue/5', kitVersion = OLD_TAG } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kit-update-'));
  const all = { '.github/groundwork/config.json': realConfigText, '.github/groundwork/kit-version.txt': `${kitVersion}\n`, ...files };
  for (const [filePath, text] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(root, filePath)), { recursive: true });
    await writeFile(path.join(root, filePath), text);
  }
  const git = async (args) => (await execFileAsync('git', args, { cwd: root })).stdout;
  await git(['init', '-q', '-b', branch]);
  await git(['add', '-A']);
  await git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'project']);
  const remote = `${root}-remote`;
  await execFileAsync('git', ['init', '-q', '--bare', remote]);
  await git(['remote', 'add', 'origin', remote]);
  await git(['push', '-q', 'origin', branch]);
  const project = {
    root,
    remote,
    git,
    published: [],
    failPublishWhen: () => false,
    async publish(args) {
      if (this.failPublishWhen(args)) throw new Error(`${args[1]} failed`);
      this.published.push(args);
      if (args[1] === 'commit') await git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args.slice(1)]);
      return '';
    },
  };
  return project;
}

async function withProject(files, options, body) {
  const project = await createProject(files, options);
  try {
    await body(project);
  } finally {
    await rm(project.root, { recursive: true, force: true });
    await rm(project.remote, { recursive: true, force: true });
  }
}

const readProject = (project, filePath) => readFile(path.join(project.root, filePath), 'utf8');
// Most fixtures drop a kit file, which only a project after its Gate cutover may do.
const execute = (project, client, tag = NEW_TAG, allowDeletions = true) => run({
  root: project.root,
  tag,
  client,
  git: project.git,
  publish: (args) => project.publish(args),
  repository: projectRepository,
  allowDeletions,
});

const OLD_TREE = {
  'scripts/lib/a.mjs': 'a-old\n',
  'scripts/lib/gone.mjs': 'gone\n',
  'scripts/gw.mjs': 'gw old\n',
  'scripts/verify': 'old verify\n',
  'AGENTS.md': 'agents old\n',
  'CLAUDE.md': 'claude old\n',
  '.claude/settings.json': 'settings old\n',
  '.github/groundwork/config.json': realConfigText,
};

function configWith(edit) {
  const copy = structuredClone(realConfig);
  edit(copy);
  return `${JSON.stringify(copy, null, 2)}\n`;
}

const NEW_TREE = {
  'scripts/lib/a.mjs': 'a-new\n',
  'scripts/agent/fresh.mjs': { text: 'fresh\n', mode: '100755' },
  'scripts/gw.mjs': 'gw new\n',
  'scripts/gw.test.mjs': 'gw test new\n',
  'scripts/verify': 'new verify\n',
  'AGENTS.md': 'agents new\n',
  'CLAUDE.md': 'claude new\n',
  '.claude/settings.json': 'settings new\n',
  '.github/groundwork/config.json': configWith((config) => {
    config.limits.stateLines += 10;
    config.limits.journalLines += 1;
    config.limits.newLimit = 7;
  }),
};

const PROJECT_FILES = {
  'scripts/lib/a.mjs': 'a-old\n',
  'scripts/lib/gone.mjs': 'gone\n',
  'scripts/gw.mjs': 'gw old\n',
  'scripts/lib/project-only.mjs': 'mine\n',
  'scripts/verify': 'project verify\n',
  'AGENTS.md': 'agents old\n',
  'CLAUDE.md': 'claude edited by the project\n',
  '.claude/settings.json': 'settings old\n',
  '.github/groundwork/config.json': configWith((config) => {
    config.limits.stateLines += 2;
  }),
};

test('AC1 run updates kit files, keeps project files and merges config.json by key', async () => {
  await withProject(PROJECT_FILES, {}, async (project) => {
    const result = await execute(project, releasesClient(OLD_TREE, NEW_TREE));
    const config = JSON.parse(await readProject(project, '.github/groundwork/config.json'));

    assert.deepEqual(result.changed, [
      '.claude/settings.json',
      '.github/groundwork/config.json',
      '.github/groundwork/kit-version.txt',
      'AGENTS.md',
      'scripts/agent/fresh.mjs',
      'scripts/gw.mjs',
      'scripts/gw.test.mjs',
      'scripts/lib/a.mjs',
      'scripts/lib/gone.mjs',
    ]);
    assert.deepEqual(result.skipped, ['CLAUDE.md']);
    assert.equal(await readProject(project, 'scripts/lib/a.mjs'), 'a-new\n');
    assert.equal(await readProject(project, 'scripts/agent/fresh.mjs'), 'fresh\n');
    assert.equal(await readProject(project, 'scripts/gw.mjs'), 'gw new\n');
    assert.equal(await readProject(project, 'scripts/gw.test.mjs'), 'gw test new\n');
    await assert.rejects(readProject(project, 'scripts/lib/gone.mjs'), { code: 'ENOENT' });
    assert.equal(await readProject(project, 'scripts/lib/project-only.mjs'), 'mine\n');
    assert.equal(await readProject(project, 'scripts/verify'), 'project verify\n');
    assert.equal(await readProject(project, 'AGENTS.md'), 'agents new\n');
    assert.equal(await readProject(project, 'CLAUDE.md'), 'claude edited by the project\n');
    assert.equal(await readProject(project, '.github/groundwork/kit-version.txt'), `${NEW_TAG}\n`);
    assert.equal(config.limits.stateLines, realConfig.limits.stateLines + 2);
    assert.equal(config.limits.journalLines, realConfig.limits.journalLines + 1);
    assert.equal(config.limits.newLimit, 7);
    assert.deepEqual(project.published, [
      ['git', 'commit', '-m', `chore(kit): update to ${NEW_TAG}`],
      ['git', 'push', 'origin', 'issue/5'],
    ]);
    assert.equal(await project.git(['diff', '--name-only']), '', 'every change is staged');
  });
});

const LEGACY_LIMITS = { activeWorkers: 4, reviewRounds: 3, sameFailureAttempts: 3, ciReruns: 1 };
const legacyConfigText = (changed) => configWith((config) => Object.assign(config.limits, LEGACY_LIMITS, changed));
const retiredConfigText = configWith((config) => {
  for (const key of Object.keys(LEGACY_LIMITS)) delete config.limits[key];
});

test('#423 AC2: an update drops untouched legacy limits and keeps a changed one, which still loads', async () => {
  const files = { '.github/groundwork/config.json': legacyConfigText({ reviewRounds: 5 }) };
  const client = releasesClient(
    { '.github/groundwork/config.json': legacyConfigText({}) },
    { '.github/groundwork/config.json': retiredConfigText },
  );
  await withProject(files, {}, async (project) => {
    await execute(project, client);
    const { limits } = JSON.parse(await readProject(project, '.github/groundwork/config.json'));
    const legacy = Object.entries(limits).filter(([key]) => Object.hasOwn(LEGACY_LIMITS, key));
    assert.deepEqual(legacy, [['reviewRounds', 5]]);
    const loaded = await loadConfig({ root: project.root });
    assert.deepEqual(Object.keys(loaded.limits).filter((key) => Object.hasOwn(LEGACY_LIMITS, key)), []);
  });
});

test('run on the tag in kit-version.txt changes nothing and reads no release', async () => {
  await withProject(PROJECT_FILES, { kitVersion: NEW_TAG }, async (project) => {
    assert.deepEqual(await execute(project, NO_NETWORK_CLIENT), { ok: true, tag: NEW_TAG, changed: [], skipped: [] });
    assert.deepEqual(project.published, []);
  });
});

async function assertRefusedWithoutWrites({ project, client, tag, reason }) {
  const before = await readProject(project, '.github/groundwork/kit-version.txt');
  await assert.rejects(execute(project, client, tag), reason);
  assert.equal(await readProject(project, '.github/groundwork/kit-version.txt'), before);
  assert.equal(await readProject(project, 'scripts/lib/a.mjs'), 'a-old\n');
  assert.deepEqual(project.published, []);
}

test('AC2 run refuses a malformed tag before any write', async () => {
  await withProject(PROJECT_FILES, {}, async (project) => {
    for (const tag of ['1.1.0', 'v1.1', 'v1.1.0-rc1', null]) {
      await assertRefusedWithoutWrites({ project, client: NO_NETWORK_CLIENT, tag, reason: /not a vX\.Y\.Z tag/ });
    }
  });
});

test('AC2 run refuses a tag that does not exist in the control repository before any write', async () => {
  await withProject(PROJECT_FILES, {}, async (project) => {
    const client = createFixtureClient({
      ...tagRoutes(OLD_TAG, OLD_TREE),
      [`GET ${CONTROL_API}/git/ref/tags/${NEW_TAG}`]: reply(404, { message: 'Not Found' }),
    });
    await assertRefusedWithoutWrites({ project, client, tag: NEW_TAG, reason: /v1\.1\.0 does not exist/ });
  });
});

test('AC2 run refuses a dirty working tree before any write', async () => {
  await withProject(PROJECT_FILES, {}, async (project) => {
    await writeFile(path.join(project.root, 'notes.txt'), 'uncommitted\n');
    await assertRefusedWithoutWrites({ project, client: NO_NETWORK_CLIENT, tag: NEW_TAG, reason: /uncommitted changes/ });
  });
});

test('run refuses a tag lower than kit-version.txt and a branch other than issue/N', async () => {
  await withProject(PROJECT_FILES, { kitVersion: 'v1.2.0' }, async (project) => {
    await assertRefusedWithoutWrites({ project, client: NO_NETWORK_CLIENT, tag: NEW_TAG, reason: /lower than v1\.2\.0/ });
  });
  await withProject(PROJECT_FILES, { branch: 'main' }, async (project) => {
    await assertRefusedWithoutWrites({ project, client: NO_NETWORK_CLIENT, tag: NEW_TAG, reason: /issue\/N branch/ });
  });
});

test('AC3 main --json prints one object with ok on failure and on success', async () => {
  await withProject(PROJECT_FILES, {}, async (project) => {
    const scriptUrl = pathToFileURL(path.join(project.root, 'scripts', 'kit-update.mjs')).href;
    const lines = [];
    const log = console.log;
    console.log = (line) => lines.push(line);
    try {
      assert.equal(await main({ argv: ['nonsense', '--json'], env: AGENT_ENV, scriptUrl }), 1);
      assert.equal(await main({ argv: [OLD_TAG, '--json'], env: AGENT_ENV, scriptUrl }), 0);
    } finally {
      console.log = log;
    }
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).ok, false);
    assert.match(JSON.parse(lines[0]).reason, /not a vX\.Y\.Z tag/);
    assert.deepEqual(JSON.parse(lines[1]), { ok: true, tag: OLD_TAG, changed: [], skipped: [] });
  });
});

test('mergeConfig takes theirs for unchanged keys, keeps ours for changed or deleted keys and adds new keys', () => {
  const base = { a: 1, b: 2, c: 3, d: [1], nested: { x: 1, y: 2 }, gone: 'g' };
  const ours = { a: 1, b: 20, d: [1], nested: { x: 1, y: 22 }, mine: true, gone: 'g' };
  const theirs = { a: 10, b: 200, c: 30, d: [2], nested: { x: 10, y: 2 }, added: 'new' };
  assert.deepEqual(mergeConfig({ base, ours, theirs }), { a: 10, b: 20, d: [2], nested: { x: 10, y: 22 }, mine: true, added: 'new' });
});

test('mergeConfig keeps a project change to an array and a project deletion', () => {
  const base = { list: [1], dropped: 1 };
  assert.deepEqual(mergeConfig({ base, ours: { list: [1, 2] }, theirs: { list: [3], dropped: 2 } }), { list: [1, 2] });
});

const GATE_WORKFLOWS = ['gate', 'gate-signal', 'gate-sweep', 'gate-sweep-pr'].map((name) => `.github/workflows/${name}.yml`);

test('KIT_PATHS match the kit and never the project, stub or deploy paths', () => {
  const kitFiles = [
    'scripts/agent/next.mjs',
    '.claude/skills/groundwork-worker/SKILL.md',
    '.github/workflows/plan-lint.yml',
    ...GATE_WORKFLOWS,
    '.github/workflows/release-sweep.yml',
    '.github/groundwork/rulesets/epic-branches.json',
    'scripts/kit-update.mjs',
  ];
  for (const kitPath of kitFiles) {
    assert.ok(isKitPath(kitPath), kitPath);
  }
  const otherFiles = [
    'scripts/verify',
    'scripts/stubs/deploy/deploy',
    '.github/workflows/deploy.yml',
    '.github/workflows/ci.yml',
    '.github/workflows/admin-run.yml',
    '.github/workflows/reusable-verify.yml',
    '.claude/skills/mine/SKILL.md',
    '.github/groundwork/rulesets/main.json',
    '.github/groundwork/settings.json',
    'scripts/groundwork/check.mjs',
  ];
  for (const other of otherFiles) {
    assert.ok(!isKitPath(other), other);
  }
  assert.ok(KIT_PATHS.length > 0 && UNMODIFIED_ONLY_PATHS.every((file) => !isKitPath(file)));
});

test('#366 run delivers the epic ruleset and preserves project-owned settings files', async () => {
  const projectFiles = {
    ...PROJECT_FILES,
    '.github/groundwork/rulesets/main.json': 'project main\n',
    '.github/groundwork/rulesets/project.json': 'project rules\n',
    '.github/groundwork/settings.json': 'project settings\n',
  };
  const newTree = { ...NEW_TREE, '.github/groundwork/rulesets/epic-branches.json': 'epic rules\n' };
  await withProject(projectFiles, {}, async (project) => {
    const result = await execute(project, releasesClient(OLD_TREE, newTree));
    assert.equal(await readProject(project, '.github/groundwork/rulesets/epic-branches.json'), 'epic rules\n');
    assert.equal(await readProject(project, '.github/groundwork/rulesets/main.json'), 'project main\n');
    assert.equal(await readProject(project, '.github/groundwork/rulesets/project.json'), 'project rules\n');
    assert.equal(await readProject(project, '.github/groundwork/settings.json'), 'project settings\n');
    assert.ok(result.changed.includes('.github/groundwork/rulesets/epic-branches.json'));
  });
});

const MAIN_RULESET = '.github/groundwork/rulesets/main.json';
const EPIC_RULESET = '.github/groundwork/rulesets/epic-branches.json';
const rulesetRequiring = (...names) => `${JSON.stringify({
  rules: [{ type: 'deletion' }, { type: 'required_status_checks', parameters: { required_status_checks: names.map((context) => ({ context })) } }],
})}\n`;
const OLD_CHECKS_RULESET = rulesetRequiring('Check', 'PR metadata', 'pr-size');
const GATE_EPIC_RULESET = rulesetRequiring('Gate (epic)');

for (const [state, projectRulesets] of Object.entries({
  'has no main ruleset file': {},
  'has an unreadable main ruleset': { [MAIN_RULESET]: '{ "rules": [' },
  'has a main ruleset of another shape': { [MAIN_RULESET]: '{ "rules": {} }' },
  'requires the old checks and has an epic ruleset': { [MAIN_RULESET]: OLD_CHECKS_RULESET, [EPIC_RULESET]: OLD_CHECKS_RULESET },
})) {
  test(`#578 AC1 run holds back an epic ruleset that requires Gate when the project ${state}`, async () => {
    await withProject({ ...PROJECT_FILES, ...projectRulesets }, {}, async (project) => {
      const result = await execute(project, releasesClient(OLD_TREE, { ...NEW_TREE, [EPIC_RULESET]: GATE_EPIC_RULESET }));
      assert.deepEqual(result.skipped, [EPIC_RULESET, 'CLAUDE.md']);
      assert.ok(!result.changed.includes(EPIC_RULESET));
      const notice = result.notices.find((line) => line.startsWith(`${EPIC_RULESET}: `));
      assert.match(notice, /rulesets\/main\.json does not require Gate.*When Gate has passed a pull request here.*newer release/);
      const kept = await readProject(project, EPIC_RULESET).catch((error) => error.code);
      assert.equal(kept, projectRulesets[EPIC_RULESET] ?? 'ENOENT');
    });
  });
}

test('#578 AC1 a project that keeps its own epic ruleset is not told that a later update writes it', async () => {
  await withProject({ ...PROJECT_FILES, [EPIC_RULESET]: 'own rules\n' }, {}, async (project) => {
    const newTree = { ...NEW_TREE, [EPIC_RULESET]: GATE_EPIC_RULESET };
    const result = await execute(project, releasesClient(OLD_TREE, newTree, keptList([EPIC_RULESET])));
    assert.deepEqual([result.kept, result.notices], [[EPIC_RULESET], []]);
  });
});

for (const [state, { mainRuleset, incoming }] of Object.entries({
  'the project requires Gate on main': { mainRuleset: rulesetRequiring('Gate'), incoming: GATE_EPIC_RULESET },
  'the incoming file does not require Gate': { mainRuleset: OLD_CHECKS_RULESET, incoming: rulesetRequiring('Check') },
})) {
  test(`#578 AC1 run writes the epic ruleset when ${state}`, async () => {
    await withProject({ ...PROJECT_FILES, [MAIN_RULESET]: mainRuleset }, {}, async (project) => {
      const result = await execute(project, releasesClient(OLD_TREE, { ...NEW_TREE, [EPIC_RULESET]: incoming }));
      assert.deepEqual([result.skipped, result.notices], [['CLAUDE.md'], []]);
      assert.equal(await readProject(project, EPIC_RULESET), incoming);
    });
  });
}

test('#290 AC1 run writes the worker skill and no path under the control-only groundwork-setup skill', async () => {
  const skills = {
    '.claude/skills/groundwork-setup/SKILL.md': 'setup\n',
    '.claude/skills/groundwork-worker/SKILL.md': 'worker\n',
  };
  await withProject(PROJECT_FILES, {}, async (project) => {
    const result = await execute(project, releasesClient(OLD_TREE, { ...NEW_TREE, ...skills }));
    assert.equal(await readProject(project, '.claude/skills/groundwork-worker/SKILL.md'), 'worker\n');
    await assert.rejects(readProject(project, '.claude/skills/groundwork-setup/SKILL.md'), { code: 'ENOENT' });
    assert.ok(result.changed.includes('.claude/skills/groundwork-worker/SKILL.md'));
    assert.ok(!result.changed.some((file) => file.startsWith('.claude/skills/groundwork-setup/')));
  });
});

test('#290 isKitPath is false for the control-only groundwork-setup skill', () => {
  assert.ok(!isKitPath('.claude/skills/groundwork-setup/SKILL.md'));
  assert.ok(isKitPath('.claude/skills/groundwork-worker/SKILL.md'));
});

test('#290 run removes a groundwork-setup copy a project already holds, whether or not the tags carry it', async () => {
  const setup = { '.claude/skills/groundwork-setup/SKILL.md': 'setup\n', '.claude/skills/groundwork-setup/notes.md': 'notes\n' };
  const projectFiles = { ...PROJECT_FILES, ...setup, '.claude/skills/mine/SKILL.md': 'mine\n' };
  await withProject(projectFiles, {}, async (project) => {
    // A project's .gitignore re-includes groundwork-* skills; force-add them so a global ignore of .claude/skills/ cannot hide them.
    await project.git(['add', '-f', '--', '.claude/skills']);
    await project.git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'skills']);
    const result = await execute(project, releasesClient({ ...OLD_TREE, ...setup }, { ...NEW_TREE, ...setup }));
    for (const filePath of Object.keys(setup)) {
      await assert.rejects(readProject(project, filePath), { code: 'ENOENT' });
      assert.ok(result.changed.includes(filePath));
    }
    assert.equal(await readProject(project, '.claude/skills/mine/SKILL.md'), 'mine\n');
  });
});

test('mergeConfig recurses into an object key that both sides added', () => {
  assert.deepEqual(mergeConfig({ base: {}, ours: { x: { a: 1 } }, theirs: { x: { b: 2 } } }), { x: { a: 1, b: 2 } });
});

test('R1 a failed commit restores the tree so the run can be repeated', async () => {
  await withProject(PROJECT_FILES, {}, async (project) => {
    const client = releasesClient(OLD_TREE, NEW_TREE);
    project.failPublishWhen = ([, subcommand]) => subcommand === 'commit';
    await assert.rejects(execute(project, client), /commit failed/);
    assert.equal(await project.git(['status', '--porcelain']), '');
    assert.equal((await readProject(project, '.github/groundwork/kit-version.txt')).trim(), OLD_TAG);
    project.failPublishWhen = () => false;
    assert.equal((await execute(project, client)).tag, NEW_TAG);
  });
});

test('R1 a rerun after a failed push pushes the local commit', async () => {
  await withProject(PROJECT_FILES, {}, async (project) => {
    const client = releasesClient(OLD_TREE, { ...NEW_TREE, '.github/groundwork/config.json': realConfigText });
    project.failPublishWhen = ([, subcommand]) => subcommand === 'push';
    await assert.rejects(execute(project, client), /push failed/);
    project.failPublishWhen = () => false;
    project.published.splice(0);
    assert.deepEqual(await execute(project, NO_NETWORK_CLIENT), { ok: true, tag: NEW_TAG, changed: [], skipped: [] });
    assert.deepEqual(project.published, [['git', 'push', 'origin', 'issue/5']]);
  });
});

test('R4 symlink entries are dropped and a path that leaves the project is refused', async () => {
  const newFiles = { ...NEW_TREE, 'scripts/lib/link.mjs': { text: 'a-new\n', mode: '120000' } };
  await withProject(PROJECT_FILES, {}, async (project) => {
    const result = await execute(project, releasesClient(OLD_TREE, newFiles));
    assert.ok(!result.changed.includes('scripts/lib/link.mjs'));
  });
  await withProject(PROJECT_FILES, {}, async (project) => {
    const escaping = { ...NEW_TREE, 'scripts/lib/../../../outside.mjs': 'x\n' };
    await assertRefusedWithoutWrites({ project, client: releasesClient(OLD_TREE, escaping), tag: NEW_TAG, reason: /leaves the project/ });
  });
});

test('R8 untracked files are seen when status.showUntrackedFiles is no and survive the refusal', async () => {
  await withProject(PROJECT_FILES, {}, async (project) => {
    await project.git(['config', 'status.showUntrackedFiles', 'no']);
    await writeFile(path.join(project.root, 'notes.txt'), 'mine\n');
    await assertRefusedWithoutWrites({ project, client: NO_NETWORK_CLIENT, tag: NEW_TAG, reason: /uncommitted changes/ });
    assert.equal(await readProject(project, 'notes.txt'), 'mine\n');
  });
});

test('R9 the equal-tag path succeeds and pushes when the remote-tracking ref is missing', async () => {
  await withProject(PROJECT_FILES, { kitVersion: NEW_TAG }, async (project) => {
    await project.git(['update-ref', '-d', 'refs/remotes/origin/issue/5']);
    assert.deepEqual(await execute(project, NO_NETWORK_CLIENT), { ok: true, tag: NEW_TAG, changed: [], skipped: [] });
    assert.deepEqual(project.published, [['git', 'push', 'origin', 'issue/5']]);
  });
});

test('R10 a failed restore keeps the original failure in the message', async () => {
  await withProject(PROJECT_FILES, {}, async (project) => {
    project.failPublishWhen = ([, subcommand]) => subcommand === 'commit';
    const git = (args) => (args[0] === 'reset' ? Promise.reject(new Error('reset broke')) : project.git(args));
    const client = releasesClient(OLD_TREE, NEW_TREE);
    const publish = (args) => project.publish(args);
    await assert.rejects(run({ root: project.root, tag: NEW_TAG, client, git, publish, repository: projectRepository, allowDeletions: true }), /commit failed.*reset broke/);
  });
});

const REUSABLE = `${realConfig.org}/${realConfig.controlRepo}/.github/workflows`;
const OLD_SHA = 'a'.repeat(40);
const CI_BEFORE = [
  'jobs:',
  '  verify:',
  `    uses: ${REUSABLE}/reusable-verify.yml@${OLD_SHA} # ${OLD_TAG}`,
  '  security:',
  `    uses: ${REUSABLE}/reusable-security.yml@${OLD_SHA} # ${OLD_TAG}`,
  '  steps:',
  '    - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
  '',
].join('\n');
const CI_AFTER = CI_BEFORE.replaceAll(OLD_SHA, COMMITS[NEW_TAG]).replaceAll(`# ${OLD_TAG}`, `# ${NEW_TAG}`);

test('AC1 rewritePins moves the reusable-workflow pins and leaves other uses lines unchanged', () => {
  const options = { org: realConfig.org, controlRepo: realConfig.controlRepo, tag: NEW_TAG, tagSha: COMMITS[NEW_TAG] };
  assert.equal(rewritePins({ text: CI_BEFORE, ...options }), CI_AFTER);
  const bare = `uses: ${REUSABLE}/reusable-verify.yml@${OLD_SHA}\n`;
  assert.equal(rewritePins({ text: bare, ...options }), `uses: ${REUSABLE}/reusable-verify.yml@${COMMITS[NEW_TAG]} # ${NEW_TAG}\n`);
  const foreign = `uses: other/groundwork/.github/workflows/reusable-verify.yml@${OLD_SHA} # v0.1.0\n`;
  assert.equal(rewritePins({ text: foreign, ...options }), foreign);
});

test('AC1 AC3 run rewrites the pins in the project workflows to the tag in kit-version.txt', async () => {
  const files = { ...PROJECT_FILES, '.github/workflows/ci.yml': CI_BEFORE };
  await withProject(files, {}, async (project) => {
    const result = await execute(project, releasesClient(OLD_TREE, NEW_TREE));
    assert.equal(await readProject(project, '.github/workflows/ci.yml'), CI_AFTER);
    assert.ok(result.changed.includes('.github/workflows/ci.yml'));
    assert.match(await project.git(['show', '--name-only', '--format=', 'HEAD']), /\.github\/workflows\/ci\.yml/);
  });
});

test('AC2 an annotated tag resolves to its commit, not the tag object', async () => {
  const tagObjectSha = 'e'.repeat(40);
  const client = createFixtureClient({
    ...tagRoutes(OLD_TAG, OLD_TREE),
    ...tagRoutes(NEW_TAG, NEW_TREE),
    [`GET ${CONTROL_API}/git/ref/tags/${NEW_TAG}`]: reply(200, { object: { type: 'tag', sha: tagObjectSha } }),
    [`GET ${CONTROL_API}/git/tags/${tagObjectSha}`]: reply(200, { object: { type: 'commit', sha: COMMITS[NEW_TAG] } }),
  });
  await withProject({ ...PROJECT_FILES, '.github/workflows/ci.yml': CI_BEFORE }, {}, async (project) => {
    await execute(project, client);
    const pinned = await readProject(project, '.github/workflows/ci.yml');
    assert.ok(pinned.includes(`@${COMMITS[NEW_TAG]} # ${NEW_TAG}`));
    assert.ok(!pinned.includes(tagObjectSha));
  });
});

test('a plan path the project gitignores is still committed', async () => {
  const files = { ...PROJECT_FILES, '.gitignore': 'scripts/agent/\n' };
  await withProject(files, {}, async (project) => {
    await execute(project, releasesClient(OLD_TREE, NEW_TREE));
    assert.match(await project.git(['show', '--name-only', '--format=', 'HEAD']), /scripts\/agent\/fresh\.mjs/);
  });
});

test('a failed commit removes an ignored file the plan created and keeps other ignored files', async () => {
  const files = { ...PROJECT_FILES, '.gitignore': 'scripts/agent/\nscratch/\n' };
  await withProject(files, {}, async (project) => {
    await mkdir(path.join(project.root, 'scratch'));
    await writeFile(path.join(project.root, 'scratch/keep.txt'), 'mine\n');
    project.failPublishWhen = ([, subcommand]) => subcommand === 'commit';
    await assert.rejects(execute(project, releasesClient(OLD_TREE, NEW_TREE)), /commit failed/);
    await assert.rejects(readProject(project, 'scripts/agent/fresh.mjs'), { code: 'ENOENT' });
    assert.equal(await readProject(project, 'scratch/keep.txt'), 'mine\n');
  });
});

test('rewritePins keeps the quotes around a quoted pin', () => {
  const options = { org: realConfig.org, controlRepo: realConfig.controlRepo, tag: NEW_TAG, tagSha: COMMITS[NEW_TAG] };
  const pinned = `${REUSABLE}/reusable-verify.yml@${COMMITS[NEW_TAG]}`;
  assert.equal(rewritePins({ text: `uses: "${REUSABLE}/reusable-verify.yml@${OLD_SHA}" # ${OLD_TAG}\n`, ...options }), `uses: "${pinned}" # ${NEW_TAG}\n`);
  assert.equal(rewritePins({ text: `uses: '${REUSABLE}/reusable-verify.yml@${OLD_SHA}'\n`, ...options }), `uses: '${pinned}' # ${NEW_TAG}\n`);
});

test('R6 run leaves a project workflow that calls its own local reusable workflow unchanged', async () => {
  const own = 'jobs:\n  build:\n    uses: ./.github/workflows/reusable-build.yml\n';
  await withProject({ ...PROJECT_FILES, '.github/workflows/build.yml': own }, {}, async (project) => {
    const result = await execute(project, releasesClient(OLD_TREE, NEW_TREE));
    assert.equal(await readProject(project, '.github/workflows/build.yml'), own);
    assert.ok(!result.changed.includes('.github/workflows/build.yml'));
  });
});

test('R1 run copies the new tag ci.yml with its local reusable-workflow references pinned', async () => {
  const localReference = './.github/workflows/reusable-verify.yml # zizmor: ignore[self-repository] bootstrap rewrites it';
  const tagCi = `jobs:\n  verify:\n    uses: ${localReference}\n  extra:\n    runs-on: ubuntu-latest\n`;
  const expected = `jobs:\n  verify:\n    uses: ${REUSABLE}/reusable-verify.yml@${COMMITS[NEW_TAG]} # ${NEW_TAG}\n  extra:\n    runs-on: ubuntu-latest\n`;
  await withProject({ ...PROJECT_FILES, '.github/workflows/ci.yml': CI_BEFORE }, {}, async (project) => {
    const result = await execute(project, releasesClient(OLD_TREE, { ...NEW_TREE, '.github/workflows/ci.yml': tagCi }));
    assert.equal(await readProject(project, '.github/workflows/ci.yml'), expected);
    assert.ok(result.changed.includes('.github/workflows/ci.yml'));
  });
});

test('AC6 run copies deploy.yml into a project that has none', async () => {
  const tagDeploy = 'name: deploy\non: release\n';
  await withProject(PROJECT_FILES, {}, async (project) => {
    const result = await execute(project, releasesClient(OLD_TREE, { ...NEW_TREE, '.github/workflows/deploy.yml': tagDeploy }));
    assert.equal(await readProject(project, '.github/workflows/deploy.yml'), tagDeploy);
    assert.ok(result.changed.includes('.github/workflows/deploy.yml'));
  });
});

test('AC6 run leaves an existing deploy.yml untouched', async () => {
  const projectDeploy = 'name: deploy\non: release\n# project edit\n';
  const files = { ...PROJECT_FILES, '.github/workflows/deploy.yml': projectDeploy };
  await withProject(files, {}, async (project) => {
    const result = await execute(project, releasesClient(OLD_TREE, { ...NEW_TREE, '.github/workflows/deploy.yml': 'name: deploy\n' }));
    assert.equal(await readProject(project, '.github/workflows/deploy.yml'), projectDeploy);
    assert.ok(!result.changed.includes('.github/workflows/deploy.yml'));
  });
});

const SETUP = '.claude/skills/groundwork-setup';
// The negations keep a global ignore of .claude/skills/ from deciding which of these files are tracked.
const SKILLS_TRACKED = '!.claude/skills/\n!.claude/skills/**\n';

async function writeAll(project, files) {
  for (const [filePath, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(project.root, filePath)), { recursive: true });
    await writeFile(path.join(project.root, filePath), text);
  }
}

/** Every file below the project except Git's own, with its bytes. */
async function snapshot(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
  const own = files.filter((file) => !path.relative(root, file).startsWith('.git' + path.sep)).sort();
  return Promise.all(own.map(async (file) => [path.relative(root, file), await readFile(file, 'base64')]));
}

const committedFiles = async (project) => (await project.git(['show', '--name-only', '--format=', 'HEAD'])).trim().split('\n');

test('SS-7 removes an ignored excluded file without staging its absent path', async () => {
  const names = ['SKILL.md', 'tracked.md', 'absent.md', 'foreign.md'];
  const tag = Object.fromEntries(names.map((name) => [SETUP + '/' + name, name + '\n']));
  const pinned = { '.github/workflows/plan-lint.yml': 'uses: ' + REUSABLE + '/reusable-verify.yml@' + OLD_SHA + '\n' };
  const files = { ...PROJECT_FILES, ...pinned, [SETUP + '/tracked.md']: 'tracked.md\n', '.gitignore': SKILLS_TRACKED + 'SKILL.md\nforeign.md\n' };
  await withProject(files, {}, async (project) => {
    await writeAll(project, { [SETUP + '/SKILL.md']: 'SKILL.md\n', [SETUP + '/foreign.md']: 'mine\n' });
    const real = project.git;
    const added = [];
    project.git = (args) => (args.includes('add') && added.push(...args), real(args));
    const newTree = { ...NEW_TREE, ...tag, '.github/groundwork/config.json': realConfigText };
    const client = releasesClient({ ...OLD_TREE, ...tag, ...pinned }, newTree);
    const result = await execute(project, client);
    for (const gone of [SETUP + '/SKILL.md', SETUP + '/tracked.md', '.github/workflows/plan-lint.yml']) {
      await assert.rejects(readProject(project, gone), { code: 'ENOENT' });
      assert.ok(result.changed.includes(gone), gone);
    }
    assert.ok(!added.includes(SETUP + '/SKILL.md'));
    assert.equal(await readProject(project, SETUP + '/foreign.md'), 'mine\n');
    assert.deepEqual(result.notices.map((notice) => notice.split(':')[0]), [SETUP + '/foreign.md']);
    const committed = await committedFiles(project);
    for (const filePath of [SETUP + '/tracked.md', 'scripts/lib/a.mjs']) assert.ok(committed.includes(filePath), filePath);
    const head = await project.git(['rev-parse', 'HEAD']);
    assert.deepEqual(await execute(project, client), { ok: true, tag: NEW_TAG, changed: [], skipped: [] });
    assert.equal(await project.git(['rev-parse', 'HEAD']), head);
  });
});

// Each entry breaks one step of the run after the audit, so the rollback has an untracked kit file to put back.
const BROKEN_STEPS = {
  write: (project, git) => {
    project.git = async (args) => {
      if (args.includes('ls-files')) await mkdir(path.join(project.root, 'scripts/agent/fresh.mjs'), { recursive: true });
      return git(args);
    };
  },
  add: (project, git) => {
    project.git = async (args) => {
      const output = await git(args);
      if (args.includes('add')) throw new Error('add failed');
      return output;
    };
  },
  commit: (project) => {
    project.failPublishWhen = ([, subcommand]) => subcommand === 'commit';
  },
  'publish after its commit landed': (project) => {
    const publish = project.publish.bind(project);
    project.publish = async (args) => {
      await publish(args);
      throw new Error('publish failed');
    };
  },
};

for (const [step, breakStep] of Object.entries(BROKEN_STEPS)) {
  test('a failed ' + step + ' puts an untracked kit file back byte for byte', async () => {
    await withProject({ ...PROJECT_FILES, '.gitignore': 'a.mjs\n' }, {}, async (project) => {
      await writeAll(project, { 'scripts/lib/a.mjs': 'a-old\r\n' });
      const head = await project.git(['rev-parse', 'HEAD']);
      breakStep(project, project.git);
      await assert.rejects(execute(project, releasesClient(OLD_TREE, NEW_TREE)), /the tree was restored/);
      assert.equal(await readProject(project, 'scripts/lib/a.mjs'), 'a-old\r\n');
      assert.equal(await project.git(['status', '--porcelain']), '');
      assert.equal(await project.git(['rev-parse', 'HEAD']), head);
      assert.equal((await readProject(project, '.github/groundwork/kit-version.txt')).trim(), OLD_TAG);
    });
  });
}

test('an ignored excluded file is kept when git add fails', async () => {
  await withProject({ ...PROJECT_FILES, '.gitignore': SKILLS_TRACKED + 'SKILL.md\n' }, {}, async (project) => {
    await writeAll(project, { [SETUP + '/SKILL.md']: 'setup\r\n' });
    const client = releasesClient({ ...OLD_TREE, [SETUP + '/SKILL.md']: 'setup\n' }, NEW_TREE);
    BROKEN_STEPS.add(project, project.git);
    await assert.rejects(execute(project, client), /add failed; the tree was restored/);
    assert.equal(await readProject(project, SETUP + '/SKILL.md'), 'setup\r\n');
    assert.equal(await project.git(['status', '--porcelain']), '');
  });
});

for (const [outcome, endTag] of [['succeeds', NEW_TAG], ['fails', OLD_TAG]]) {
  test('a bracket in a kit path never names an ignored project file when the run ' + outcome, async () => {
    await withProject({ ...PROJECT_FILES, '.gitignore': 'mine.mjs\n' }, {}, async (project) => {
      await writeAll(project, { 'scripts/lib/mine.mjs': 'mine\r\n' });
      project.failPublishWhen = ([, subcommand]) => outcome === 'fails' && subcommand === 'commit';
      const client = releasesClient(OLD_TREE, { ...NEW_TREE, 'scripts/lib/[m]ine.mjs': 'kit\n' });
      await execute(project, client).catch((error) => assert.match(error.message, /commit failed/));
      assert.equal((await readProject(project, '.github/groundwork/kit-version.txt')).trim(), endTag);
      assert.equal(await readProject(project, 'scripts/lib/mine.mjs'), 'mine\r\n');
      assert.equal(await project.git(['ls-files', 'scripts/lib/mine.mjs']), '');
    });
  });
}

test('a file that cannot be put back is reported with the original failure', async () => {
  await withProject({ ...PROJECT_FILES, '.gitignore': 'a.mjs\n' }, {}, async (project) => {
    project.publish = async () => {
      await rm(path.join(project.root, 'scripts/lib/a.mjs'));
      await writeAll(project, { 'scripts/lib/a.mjs/in-the-way': 'x' });
      throw new Error('commit failed\nsecond line');
    };
    await assert.rejects(execute(project, releasesClient(OLD_TREE, NEW_TREE)), /^AggregateError: commit failed second line; restoring the tree also failed: .*a\.mjs/);
    assert.equal((await readProject(project, '.github/groundwork/kit-version.txt')).trim(), OLD_TAG);
  });
});

test('rollback never deletes a file or directory that turned up at a planned new path', async () => {
  for (const turnedUp of ['scripts/agent/fresh.mjs', 'scripts/agent/fresh.mjs/keep.txt']) {
    await withProject({ ...PROJECT_FILES, '.gitignore': 'scripts/agent/\n' }, {}, async (project) => {
      const git = project.git;
      const calls = [];
      project.git = async (args) => {
        calls.push(args);
        // The last Git call between the audit and the first write.
        if (args.join(' ') === 'rev-parse HEAD') await writeAll(project, { [turnedUp]: 'mine\r\n' });
        return git(args);
      };
      const error = await execute(project, releasesClient(OLD_TREE, NEW_TREE)).catch((thrown) => thrown);
      assert.equal(await readProject(project, turnedUp), 'mine\r\n');
      assert.match(error.message, /^(EEXIST|EISDIR|EPERM): .*scripts.agent.fresh\.mjs.*; the tree was restored/);
      assert.equal(await git(['status', '--porcelain']), '');
      assert.equal((await readProject(project, '.github/groundwork/kit-version.txt')).trim(), OLD_TAG);
      assert.ok(!calls.some((args) => args.includes('clean')));
    });
  }
});

test('every conflict is listed in one refusal and nothing changes', async () => {
  const added = ['scripts/lib/dir.mjs', 'scripts/lib/named.mjs', '.github/workflows/plan-lint.yml'];
  const newTree = { ...NEW_TREE, ...Object.fromEntries(added.map((filePath) => [filePath, 'kit\n'])) };
  const files = { ...PROJECT_FILES, 'scripts/lib/named.mjs': 'mine\n', '.github/workflows': 'mine\n', '.gitignore': 'fresh.mjs\ndir.mjs/\n' };
  await withProject(files, {}, async (project) => {
    await project.git(['update-index', '--skip-worktree', 'scripts/gw.mjs']);
    await project.git(['update-index', '--assume-unchanged', 'scripts/lib/gone.mjs']);
    await writeAll(project, { 'scripts/gw.mjs': 'hidden\n', 'scripts/agent/fresh.mjs': 'mine\n', 'scripts/lib/dir.mjs/x': 'mine\n' });
    const before = await snapshot(project.root);
    const error = await execute(project, releasesClient(OLD_TREE, newTree)).catch((thrown) => thrown);
    assert.match(error.message, /^Nothing was changed/);
    assert.match(error.message, /scripts\/agent\/fresh\.mjs: untracked/);
    assert.match(error.message, /scripts\/gw\.mjs: .*--no-skip-worktree/);
    assert.match(error.message, /scripts\/lib\/gone\.mjs: .*--no-assume-unchanged/);
    assert.match(error.message, /scripts\/lib\/dir\.mjs: .*move it away/);
    assert.match(error.message, /scripts\/lib\/named\.mjs: .*rename it/);
    assert.match(error.message, /plan-lint\.yml: .*move it away/);
    assert.deepEqual(await snapshot(project.root), before);
    assert.deepEqual(project.published, []);
  });
});

test('a directory in place of config.json or kit-version.txt is refused like any other conflict', async () => {
  for (const name of ['config.json', 'kit-version.txt']) {
    await withProject(PROJECT_FILES, {}, async (project) => {
      await rm(path.join(project.root, '.github/groundwork', name));
      await mkdir(path.join(project.root, '.github/groundwork', name));
      await assert.rejects(execute(project, NO_NETWORK_CLIENT), { name: 'Error', message: new RegExp('Nothing was changed.*\n.*' + name) });
    });
  }
});

test('a directory at an excluded path is left in place with a notice', async () => {
  const files = { ...PROJECT_FILES, [SETUP + '/dir.md/mine']: 'mine\n', '.gitignore': SKILLS_TRACKED };
  await withProject(files, {}, async (project) => {
    const result = await execute(project, releasesClient(OLD_TREE, { ...NEW_TREE, [SETUP + '/dir.md']: 'kit\n' }));
    assert.match(result.notices.join('\n'), /dir\.md: not a regular file/);
    assert.equal(await readProject(project, SETUP + '/dir.md/mine'), 'mine\n');
  });
});

test('nothing is written or removed through a directory link that leaves the project', async () => {
  const setup = { [SETUP + '/SKILL.md']: 'setup\n' };
  const outside = await mkdtemp(path.join(os.tmpdir(), 'kit-outside-'));
  await writeFile(path.join(outside, 'SKILL.md'), 'setup\n');
  await writeFile(path.join(outside, 'old.yml'), 'uses: ' + REUSABLE + '/reusable-verify.yml@' + OLD_SHA + '\n');
  const before = await snapshot(outside);
  const links = ['scripts/agent', SETUP, '.github/workflows'];
  await withProject({ ...PROJECT_FILES, '.gitignore': links.join('\n') }, {}, async (project) => {
    await mkdir(path.join(project.root, '.claude/skills'), { recursive: true });
    for (const link of links) await symlink(outside, path.join(project.root, link), 'junction');
    const client = releasesClient(OLD_TREE, { ...NEW_TREE, ...setup });
    await assert.rejects(execute(project, client), /scripts\/agent\/fresh\.mjs: .*move it away/);
    await rm(path.join(project.root, 'scripts/agent'), { recursive: true });
    const result = await execute(project, client);
    assert.match(result.notices.join('\n'), /groundwork-setup\/SKILL\.md: not a regular file/);
    assert.deepEqual(await snapshot(outside), before);
  }).finally(() => rm(outside, { recursive: true, force: true }));
});

test('a CRLF checkout of an unchanged file is updated, not skipped', async () => {
  await withProject({ ...PROJECT_FILES, 'AGENTS.md': 'agents old\r\n' }, {}, async (project) => {
    const result = await execute(project, releasesClient(OLD_TREE, NEW_TREE));
    assert.deepEqual(result.skipped, ['CLAUDE.md']);
    assert.equal(await readProject(project, 'AGENTS.md'), 'agents new\n');
  });
});

test('an ignored ci.yml as the old kit pinned it is updated, not refused', async () => {
  const ci = 'uses: ./.github/workflows/reusable-verify.yml\n';
  const [oldTree, newTree] = [{ ...OLD_TREE, '.github/workflows/ci.yml': ci }, { ...NEW_TREE, '.github/workflows/ci.yml': ci + '#\n' }];
  await withProject({ ...PROJECT_FILES, '.gitignore': 'ci.yml\n' }, {}, async (project) => {
    await writeAll(project, { '.github/workflows/ci.yml': 'uses: ' + REUSABLE + '/reusable-verify.yml@' + COMMITS[OLD_TAG] + ' # ' + OLD_TAG + '\n' });
    const result = await execute(project, releasesClient(oldTree, newTree));
    assert.ok(result.changed.includes('.github/workflows/ci.yml'));
  });
});

const TAG_CI = 'uses: ./.github/workflows/reusable-verify.yml\n';
const PINNED_CI = 'uses: ' + REUSABLE + '/reusable-verify.yml@' + COMMITS[OLD_TAG] + ' # ' + OLD_TAG + '\n';

for (const [ciText, ciNotices] of [[PINNED_CI, []], [PINNED_CI + '# mine\n', ['.github/workflows/ci.yml']]]) {
  test('a CRLF checkout is unchanged and only real edits get a notice, ci.yml edits: ' + ciNotices.length, async () => {
    const trees = [OLD_TREE, NEW_TREE].map((tree, index) => ({ ...tree, '.github/workflows/ci.yml': TAG_CI + '#\n'.repeat(index) }));
    const files = { ...PROJECT_FILES, 'scripts/lib/a.mjs': 'a-old\r\n', 'AGENTS.md': 'agents old\r\n', 'scripts/gw.mjs': 'mine\n', 'scripts/lib/gone.mjs': 'mine\n' };
    await withProject({ ...files, '.github/workflows/ci.yml': ciText }, {}, async (project) => {
      project.failPublishWhen = ([, subcommand]) => subcommand === 'push';
      const error = await execute(project, releasesClient(...trees)).catch((thrown) => thrown);
      assert.match(error.message, /^push failed; the update is committed locally, rerun to push it\n/);
      const notices = error.message.split('\n').slice(1);
      assert.deepEqual(notices.map((notice) => notice.split(':')[0]), [...ciNotices, 'scripts/gw.mjs', 'scripts/lib/gone.mjs']);
      assert.match(notices.at(-1), /removed it.*git show HEAD~1:scripts\/lib\/gone\.mjs/);
      assert.equal(await readProject(project, 'AGENTS.md'), 'agents new\n');
    });
  });
}

const withKeys = (keys) => configWith((config) => Object.assign(config, keys));

test('a project never gains the control repo config keys and is told they were left out', async () => {
  const newTree = { ...NEW_TREE, '.github/groundwork/config.json': withKeys({ legacyEpics: [1], checks: { own: true } }) };
  await withProject(PROJECT_FILES, {}, async (project) => {
    const result = await execute(project, releasesClient(OLD_TREE, newTree));
    const config = JSON.parse(await readProject(project, '.github/groundwork/config.json'));
    assert.deepEqual([config.legacyEpics, config.checks], [undefined, undefined]);
    assert.deepEqual(result.notices.map((notice) => notice.match(/: (\w+) was left out/)?.[1]), ['checks', 'legacyEpics']);
  });
});

test('#412: a kit update leaves out every key the config loader lists as groundwork-only', async () => {
  const newTree = { ...NEW_TREE, '.github/groundwork/config.json': withKeys(Object.fromEntries(GROUNDWORK_ONLY_KEYS.map((key) => [key, { own: true }]))) };
  await withProject(PROJECT_FILES, {}, async (project) => {
    const result = await execute(project, releasesClient(OLD_TREE, newTree));
    const config = JSON.parse(await readProject(project, '.github/groundwork/config.json'));
    assert.ok(GROUNDWORK_ONLY_KEYS.includes('issueTypeLabels'));
    assert.deepEqual(GROUNDWORK_ONLY_KEYS.filter((key) => Object.hasOwn(config, key)), []);
    assert.deepEqual(result.notices.map((notice) => notice.match(/: (\w+) was left out/)?.[1]).sort(), [...GROUNDWORK_ONLY_KEYS].sort());
  });
});

test('mergeProjectConfig never changes or removes a project value of the control repo keys', async () => {
  // Imported here so that a missing export fails this test alone, not the whole file.
  const { mergeProjectConfig } = await import('./kit-update.mjs');
  const own = { legacyEpics: [1], checks: { own: true } };
  assert.deepEqual(mergeProjectConfig({ base: own, ours: own, theirs: { legacyEpics: [1, 2], checks: { added: true } } }), own);
  assert.deepEqual(mergeProjectConfig({ base: own, ours: own, theirs: {} }), own);
});

test('main prints a failure without the credentials in its URLs', async (t) => {
  const script = "console.error('fatal: https://user:p@ss@example.com/repo.git');\nprocess.exit(1);\n";
  await withProject({ 'scripts/agent/token.mjs': script }, {}, async (project) => {
    await project.git(['update-ref', '-d', 'refs/remotes/origin/issue/5']);
    const scriptUrl = pathToFileURL(path.join(project.root, 'scripts', 'kit-update.mjs')).href;
    const logError = t.mock.method(console, 'error', () => {});
    assert.equal(await main({ argv: [OLD_TAG], env: AGENT_ENV, scriptUrl }), 1);
    const output = logError.mock.calls.map((call) => call.arguments[0]).join('\n');
    assert.match(output, /token\.mjs exec -- git push[\s\S]*https:\/\/\*\*\*@example\.com/);
    assert.doesNotMatch(output, /user:p|ss@example/);
  });
});

// Commits like the real wrapper.
const COMMITTING_TOKEN_SCRIPT = `import { execFileSync } from 'node:child_process';
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...process.argv.slice(5)]);
`;

/** Makes the script under test fail to delete the untracked kit file, on every platform. */
function failKitFileDeletion(t) {
  const realRm = fsPromises.rm;
  const mocked = t.mock.method(fsPromises, 'rm', async (target, options) => {
    if (target.endsWith('SKILL.md')) throw new Error('file is locked');
    return realRm(target, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
}

const NOTICE_OUTPUTS = [
  [[], (output) => {
    assert.match(output, /\n  \.claude\/skills\/groundwork-setup\/SKILL\.md: could not delete/);
    assert.match(output, /\n  skipped scripts\/gw\.mjs: the project keeps its own; /);
    assert.match(output, /\n  skipped CLAUDE\.md: the project changed it; /);
    assert.match(output, /3 skipped\n/);
    assert.match(output, /\n  \.github\/groundwork\/rulesets\/epic-branches\.json: not written/);
    assert.doesNotMatch(output, /skipped \.github\/groundwork\/rulesets/);
  }],
  [['--json'], (output) => {
    const { notices, changed } = JSON.parse(output);
    assert.match(notices.join('\n'), /SKILL\.md: could not delete the untracked kit file/);
    assert.ok(!changed.includes(SETUP + '/SKILL.md'));
  }],
];

for (const [flags, check] of NOTICE_OUTPUTS) {
  test('main reports a kit file it could not delete as a notice, flags: ' + flags.length, async (t) => {
    const oldTree = { ...OLD_TREE, [SETUP + '/SKILL.md']: 'setup\n' };
    const newTree = { ...NEW_TREE, [EPIC_RULESET]: GATE_EPIC_RULESET };
    const routes = { ...tagRoutes(OLD_TAG, oldTree), ...tagRoutes(NEW_TAG, newTree), ...keptList(['scripts/gw.mjs']) };
    // main builds its own client, so the releases are served through fetch.
    t.mock.method(globalThis, 'fetch', async (url) => {
      const { pathname, search } = new URL(url);
      const { status, data } = routes['GET ' + pathname + search];
      return new Response(JSON.stringify(data), { status });
    });
    const files = { ...PROJECT_FILES, 'scripts/agent/token.mjs': COMMITTING_TOKEN_SCRIPT, '.gitignore': SKILLS_TRACKED + 'SKILL.md\n' };
    await withProject(files, {}, async (project) => {
      await writeAll(project, { [SETUP + '/SKILL.md']: 'setup\n' });
      const scriptUrl = pathToFileURL(path.join(project.root, 'scripts', 'kit-update.mjs')).href;
      const log = t.mock.method(console, 'log', () => {});
      const env = { GITHUB_ACTIONS: 'true', GITHUB_TOKEN: 'test-token', GITHUB_REPOSITORY: 'acme/shop' };
      failKitFileDeletion(t);
      assert.equal(await main({ argv: [NEW_TAG, '--allow-deletions', ...flags], env, scriptUrl }), 0);
      check(log.mock.calls.map((call) => call.arguments[0]).join('\n'));
    });
  });
}

test('an untracked kit file changed during the commit is left in place, and a vanished one is not reported', async () => {
  const kit = { [SETUP + '/SKILL.md']: 'setup\n', [SETUP + '/gone.md']: 'gone\n' };
  await withProject({ ...PROJECT_FILES, '.gitignore': SKILLS_TRACKED + 'SKILL.md\ngone.md\n' }, {}, async (project) => {
    await writeAll(project, kit);
    const publish = project.publish.bind(project);
    project.publish = async (args) => {
      if (args.includes('commit')) {
        await writeAll(project, { [SETUP + '/SKILL.md']: 'mine\n' });
        await rm(path.join(project.root, SETUP, 'gone.md'));
      }
      return publish(args);
    };
    const result = await execute(project, releasesClient({ ...OLD_TREE, ...kit }, NEW_TREE));
    assert.equal(await readProject(project, SETUP + '/SKILL.md'), 'mine\n');
    assert.equal(result.notices.length, 1);
    assert.match(result.notices[0], /groundwork-setup\/SKILL\.md: changed .*left in place; delete it by hand/);
    assert.deepEqual(result.changed.filter((filePath) => filePath.startsWith(SETUP)), []);
  });
});

test('KIT_PATHS ships the updater with its test', () => assert.ok(isKitPath('scripts/kit-update.test.mjs')));
test('#403: KIT_PATHS ships every file that gw and its test load', async () => {
  const reached = new Set(['scripts/gw.test.mjs']);
  for (const file of reached) {
    assert.ok(isKitPath(file), file);
    const source = await readFile(path.join(repoRoot(import.meta.url), file), 'utf8');
    const imports = source.matchAll(/^(?:import|export)\b[^;]*?'(\.{1,2}\/[^']+)';/gm);
    for (const [, target] of imports) reached.add(path.posix.join(path.posix.dirname(file), target));
  }
  assert.ok(['scripts/gw.mjs', 'scripts/human/status.mjs', 'scripts/human/fixtures/status-world.mjs'].every((file) => reached.has(file)));
});

const CI = '.github/workflows/ci.yml';
const PR_METADATA = '.github/workflows/pr-metadata.yml';

test('#551 AC1 AC2 files on the default branch list stay as they are, whatever the branch says', async () => {
  const own = {
    [CI]: PINNED_CI + '# mine\n',
    [PR_METADATA]: PINNED_CI,
    '.github/workflows/own.yml': PINNED_CI,
    'CLAUDE.md': 'claude edited by the project\n',
    'scripts/gw.mjs': 'my gw\n',
  };
  const files = { ...PROJECT_FILES, ...own, [KEPT_PATH]: '{"schemaVersion":1,"kept":[]}\n' };
  const oldTree = { ...OLD_TREE, [CI]: TAG_CI, [PR_METADATA]: TAG_CI };
  const newTree = { ...NEW_TREE, [CI]: TAG_CI + '#\n', '.github/workflows/deploy.yml': 'deploy\n' };
  // One name in another case, one file that the project does not have and one that no tag has.
  const listed = [...Object.keys(own).filter((file) => file !== CI), '.github/workflows/CI.yml', '.github/workflows/deploy.yml', 'README.md'];
  await withProject(files, {}, async (project) => {
    // A hidden edit is a conflict for a file that the update writes.
    await project.git(['update-index', '--skip-worktree', 'scripts/gw.mjs']);
    const result = await execute(project, releasesClient(oldTree, newTree, keptList(listed)));
    for (const [file, text] of Object.entries(own)) assert.equal(await readProject(project, file), text, file);
    await assert.rejects(readProject(project, '.github/workflows/deploy.yml'), { code: 'ENOENT' });
    const untouched = [...Object.keys(own), '.github/workflows/deploy.yml'].sort();
    assert.deepEqual([result.skipped, result.kept], [untouched, untouched]);
    assert.deepEqual(result.changed.filter((file) => untouched.includes(file)), []);
    assert.deepEqual(result.notices, []);
    assert.equal(await readProject(project, 'scripts/lib/a.mjs'), 'a-new\n');
  });
});

for (const file of [CI, PR_METADATA]) {
  test('#551 AC1 a kept ' + file + ' keeps the text of the project', async () => {
    const trees = [{ ...OLD_TREE, [CI]: TAG_CI, [PR_METADATA]: TAG_CI }, { ...NEW_TREE, [CI]: TAG_CI + '#\n' }];
    await withProject({ ...PROJECT_FILES, [file]: 'mine\n' }, {}, async (project) => {
      await execute(project, releasesClient(...trees, keptList([file])));
      assert.equal(await readProject(project, file).catch((error) => error.code), 'mine\n');
    });
  });
}

const BROKEN_LISTS = {
  'text that is not JSON': keptFile('{'),
  'bytes that are not UTF-8': keptFile(Buffer.from([0x22, 0xff, 0x22])),
  'null': keptFile('null'),
  'another schema version': keptFile('{"schemaVersion":2,"kept":[]}'),
  'no kept array': keptFile('{"schemaVersion":1,"kept":"AGENTS.md"}'),
  'a folder': { [KEPT_ROUTE]: reply(200, []) },
  'a file too large to send': { [KEPT_ROUTE]: reply(200, { type: 'file', encoding: 'none', content: '' }) },
  'a failed read': { [KEPT_ROUTE]: reply(403, { message: 'Forbidden' }) },
};
const STATE_FILES = ['.github/groundwork/kit-version.txt', '.github/groundwork/Config.json', KEPT_PATH];
const UNKEEPABLE = [...STATE_FILES, '/AGENTS.md', 'C:/x', 'a/../AGENTS.md', 'a\\b', 'a//b', '', 7];
for (const file of UNKEEPABLE) BROKEN_LISTS['the entry ' + JSON.stringify(file)] = keptList(['AGENTS.md', file]);

test('#551 AC3 a list that cannot be read or used refuses before any write', async () => {
  await withProject(PROJECT_FILES, {}, async (project) => {
    for (const [name, route] of Object.entries(BROKEN_LISTS)) {
      const error = await execute(project, releasesClient(OLD_TREE, NEW_TREE, route)).catch((thrown) => thrown);
      assert.match(error.message ?? 'no refusal', /kept-files\.json/, name);
    }
    assert.equal(await project.git(['status', '--porcelain']), '');
    assert.deepEqual(project.published, []);
  });
});

test('#551 AC3 a 404 for the list refuses while the branch holds one or the repository cannot be read', async () => {
  const cases = [
    [{ ...PROJECT_FILES, [KEPT_PATH]: '{"schemaVersion":1,"kept":[]}\n' }, {}, /kept-files\.json is on this branch but not on the default branch/],
    [PROJECT_FILES, { [REPOSITORY_ROUTE]: reply(404, { message: 'Not Found' }) }, /cannot read acme\/shop/],
  ];
  for (const [files, route, reason] of cases) {
    await withProject(files, {}, (project) =>
      assertRefusedWithoutWrites({ project, client: releasesClient(OLD_TREE, NEW_TREE, route), tag: NEW_TAG, reason }));
  }
});

test('#551 AC2 main refuses to read the list of the repository of another directory', async (t) => {
  await withProject(PROJECT_FILES, {}, async (project) => {
    const scriptUrl = pathToFileURL(path.join(project.root, 'scripts', 'kit-update.mjs')).href;
    const logError = t.mock.method(console, 'error', () => {});
    assert.equal(await main({ argv: [NEW_TAG], env: AGENT_ENV, scriptUrl }), 1);
    assert.match(logError.mock.calls[0].arguments[0], /run it from inside/);
  });
});

test('#551 AC4 auditPlan and commitPlan put a plan without tag trees into a clone, or put the clone back', async () => {
  const writes = new Map([
    ['AGENTS.md', { content: 'merged\n', executable: false }],
    ['scripts/new.mjs', { content: Buffer.from('new\n'), executable: true }],
  ]);
  await withProject({ ...PROJECT_FILES, '.gitignore': 'mine.mjs\n' }, {}, async (project) => {
    const { root, git } = project;
    // The rollback checks files out again, and this test compares bytes.
    await git(['config', 'core.autocrlf', 'false']);
    await writeAll(project, { 'scripts/mine.mjs': 'mine\n' });
    const before = await snapshot(root);
    const ours = { content: 'ours\n', executable: false };
    const blocked = new Map([...writes, ['scripts/mine.mjs', ours], ['scripts/lib', ours]]);
    await assert.rejects(auditPlan({ root, git, writes: blocked, removals: [] }), /scripts\/lib: .*move it away[\s\S]*scripts\/mine\.mjs: untracked/);

    const install = async (plannedWrites) => {
      const audit = await auditPlan({ root, git, writes: plannedWrites, removals: [] });
      const publish = (args) => project.publish(args);
      return commitPlan({ root, git, publish, plan: { writes: plannedWrites, ...audit }, message: 'chore: install' });
    };
    // The last write cannot land, because the plan itself puts a file where its folder has to be.
    const failing = new Map([...writes, ['scripts/new.mjs/below', ours]]);
    await assert.rejects(install(failing), /the tree was restored/);
    assert.deepEqual(await snapshot(root), before);
    assert.deepEqual(project.published, []);

    await install(writes);
    assert.deepEqual(project.published, [['git', 'commit', '-m', 'chore: install']]);
    assert.deepEqual((await committedFiles(project)).sort(), ['AGENTS.md', 'scripts/new.mjs']);
    assert.equal(await readProject(project, 'AGENTS.md'), 'merged\n');
    assert.equal(await git(['status', '--porcelain']), '');
  });
});

const GONE = 'scripts/lib/gone.mjs';
const REFUSED_DELETIONS = {
  'without the flag': [false, {}, /--allow-deletions was not given/],
  'without a record': [true, { [CUTOVER_ROUTE]: reply(404) }, /gate-cutover\.json is not on the default branch/],
  'with a record that names no issue': [true, cutover('{"schemaVersion":1,"issue":"12"}'), /gate-cutover\.json on the default branch cannot be used/],
  'with an open Chore': [true, { [CHORE_ROUTE]: reply(200, { ...DONE_CHORE, state: 'open', state_reason: null }) }, /#12 is not closed as completed/],
  'with a Chore closed as not planned': [true, { [CHORE_ROUTE]: reply(200, { ...DONE_CHORE, state_reason: 'not_planned' }) }, /#12 is not closed as completed/],
  'with a pull request in place of the Chore': [true, { [CHORE_ROUTE]: reply(200, { ...DONE_CHORE, pull_request: {} }) }, /#12 is not closed as completed/],
  'with a finished Feature in place of the Chore': [true, { [CHORE_ROUTE]: reply(200, { ...DONE_CHORE, type: { name: 'Feature' } }) }, /#12 in .*gate-cutover\.json is not a Chore/],
  'with an issue without a type': [true, { [CHORE_ROUTE]: reply(200, { ...DONE_CHORE, type: null }) }, /#12 in .*gate-cutover\.json is not a Chore/],
};
for (const [name, [allowDeletions, routes, reason]] of Object.entries(REFUSED_DELETIONS)) {
  test(`#399 AC5 a kit deletion is refused before any write ${name}`, async () => {
    const untracked = 'scripts/lib/untracked.mjs';
    const oldTree = { ...OLD_TREE, [untracked]: 'kit\n' };
    // The record on the branch counts for nothing: only the default branch is read.
    const files = { ...PROJECT_FILES, '.gitignore': 'untracked.mjs\n', [CUTOVER_PATH]: '{"schemaVersion":1,"issue":12}\n' };
    await withProject(files, {}, async (project) => {
      await writeAll(project, { [untracked]: 'kit\n' });
      const before = await snapshot(project.root);
      const error = await execute(project, releasesClient(oldTree, NEW_TREE, routes), NEW_TAG, allowDeletions).catch((thrown) => thrown);
      assert.match(error.message, reason);
      assert.match(error.message, /\n {2}scripts\/lib\/gone\.mjs\n {2}scripts\/lib\/untracked\.mjs\n.*Chore.*"Gate in a project"/);
      assert.deepEqual([await snapshot(project.root), project.published], [before, []]);
    });
  });
}

test('#399 AC5 AC6 after the cutover only the files the kit dropped go, each with a line, and a rerun changes nothing', async () => {
  const oldTree = { ...OLD_TREE, 'scripts/lib/edited.mjs': 'kit\n', 'scripts/lib/loose.mjs': 'kit\n' };
  const files = { ...PROJECT_FILES, 'scripts/lib/edited.mjs': 'mine\n', '.gitignore': 'loose.mjs\n' };
  await withProject(files, {}, async (project) => {
    await writeAll(project, { 'scripts/lib/loose.mjs': 'mine\n' });
    // The config loader refuses the made-up key of NEW_TREE on the rerun.
    const client = releasesClient(oldTree, { ...NEW_TREE, '.github/groundwork/config.json': realConfigText });
    const result = await execute(project, client);
    assert.deepEqual(result.deleted, ['scripts/lib/edited.mjs', GONE]);
    assert.equal(await readProject(project, 'scripts/lib/project-only.mjs'), 'mine\n');
    assert.equal(await readProject(project, 'scripts/lib/loose.mjs'), 'mine\n');
    assert.equal(await project.git(['show', 'HEAD~1:scripts/lib/edited.mjs']), 'mine\n');
    assert.match(result.notices.join('\n'), /edited\.mjs: you had changed it.*removed it.*\n.*loose\.mjs: untracked.*left in place/);
    const before = await snapshot(project.root);
    assert.deepEqual((await execute(project, client, NEW_TAG, false)).changed, []);
    assert.deepEqual(await snapshot(project.root), before);
  });
});

test('#399 AC5 an update without a kit deletion needs neither the flag nor a record', async () => {
  const setup = SETUP + '/SKILL.md';
  // The control-only skill is not a kit path, so the guard leaves its removal alone.
  for (const extra of [{}, { [setup]: 'setup\n', '.gitignore': SKILLS_TRACKED }]) {
    await withProject({ ...PROJECT_FILES, ...extra }, {}, async (project) => {
      const client = releasesClient({ ...OLD_TREE, [setup]: 'setup\n' }, NEW_TREE, { ...keptList([GONE]), [CUTOVER_ROUTE]: reply(404) });
      const result = await execute(project, client, NEW_TAG, false);
      assert.equal(await readProject(project, GONE), 'gone\n');
      assert.deepEqual(result.deleted, extra[setup] && [setup]);
    });
  }
});

test('#399 AC4 an update brings the Gate workflows unchanged but for pins, and says where the owner switches Gate on', async () => {
  const text = `jobs:\n  a:\n    uses: ${REUSABLE}/reusable-verify.yml@${OLD_SHA} # ${OLD_TAG}\n  b:\n    uses: ./.github/workflows/gate-sweep-pr.yml\n`;
  const gate = Object.fromEntries(GATE_WORKFLOWS.map((file) => [file, text]));
  const { [GATE_WORKFLOWS[0]]: arriving, ...present } = gate;
  await withProject({ ...PROJECT_FILES, ...present }, {}, async (project) => {
    const result = await execute(project, releasesClient(OLD_TREE, { ...NEW_TREE, ...gate, '.github/workflows/admin-run.yml': text }));
    assert.equal(await readProject(project, GATE_WORKFLOWS[0]), arriving);
    for (const file of Object.keys(present)) {
      assert.equal(await readProject(project, file), text.replace(`${OLD_SHA} # ${OLD_TAG}`, `${COMMITS[NEW_TAG]} # ${NEW_TAG}`));
    }
    await assert.rejects(readProject(project, '.github/workflows/admin-run.yml'), { code: 'ENOENT' });
    assert.match(result.notices.join('\n'), /Gate arrived switched off.*"Gate in a project"/);
  });
});

// KIT_PATHS of v0.11.1 below scripts/: its updater decides what a project's first update brings.
const V0_11_1_SCRIPTS = ['agent/', 'human/', 'admin/', 'ci/', 'lib/', 'kit-update.mjs'].map((entry) => `scripts/${entry}`);
const IMPORTED = /(?:^(?:import|export)\b[^;]*?|\bimport\()'(\.{1,2}\/[^']+)'/gm;

/** Every kit file under scripts/ with the repository files it imports, dynamic imports included. */
async function kitImports() {
  const root = repoRoot(import.meta.url);
  const names = (await readdir(path.join(root, 'scripts'), { recursive: true })).map((name) => path.posix.join('scripts', name.replaceAll('\\', '/')));
  const files = new Map();
  for (const file of names.filter((name) => name.endsWith('.mjs') && isKitPath(name))) {
    const source = await readFile(path.join(root, file), 'utf8');
    const imports = [...source.matchAll(IMPORTED)].map(([, target]) => path.posix.join(path.posix.dirname(file), target));
    files.set(file, { source, imports });
  }
  return files;
}

function reachesGate(files, file, seen = new Set()) {
  if (file.startsWith('scripts/gate/')) return true;
  if (seen.has(file)) return false;
  seen.add(file);
  return (files.get(file)?.imports ?? []).some((target) => reachesGate(files, target, seen));
}

test('#399 AC8 the new updater ships every module that a shipped script or test imports', async () => {
  const files = await kitImports();
  const missing = [...files].flatMap(([file, { imports }]) => imports.filter((target) => !isKitPath(target)).map((target) => `${file} -> ${target}`));
  assert.deepEqual(missing, []);
});

test('#399 AC8 after an update with the updater of v0.11.1 each script that needs Gate stops with one line', async () => {
  const files = await kitImports();
  const shipped = [...files.keys()].filter((file) => V0_11_1_SCRIPTS.some((entry) => file.startsWith(entry)));
  const commands = shipped.filter((file) => files.get(file).source.includes('import.meta.main') && !file.endsWith('.test.mjs') && reachesGate(files, file));
  assert.ok(commands.includes('scripts/agent/review-queue.mjs'));
  await withProject(Object.fromEntries(shipped.map((file) => [file, files.get(file).source])), {}, async ({ root }) => {
    for (const command of commands) {
      const { code, stderr } = await execFileAsync(process.execPath, [path.join(root, command)], { cwd: root }).catch((error) => error);
      assert.equal(code, 1, command);
      assert.match(stderr, /^scripts\/gate\/ is missing.*scripts\/kit-update\.mjs.*\n$/, command);
    }
  });
});

test('#399 an update names the CODEOWNERS lines that are new in the kit and leaves the file alone', async () => {
  const file = '.github/CODEOWNERS';
  const own = '# mine\n/scripts/agent/token* @me\n';
  await withProject({ ...PROJECT_FILES, [file]: own }, {}, async (project) => {
    const tags = ['/old/ @owner\n', '/old/ @owner\n# note\n/scripts/gate/  @owner\n/scripts/agent/token* @owner\n'];
    const result = await execute(project, releasesClient({ ...OLD_TREE, [file]: tags[0] }, { ...NEW_TREE, [file]: tags[1] }));
    assert.match(result.notices.join('\n'), /^\.github\/CODEOWNERS: add a line with the owner for \/scripts\/gate\/ in this pull request/);
    assert.equal(await readProject(project, file), own);
  });
});
