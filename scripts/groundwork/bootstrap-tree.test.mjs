import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertVoice } from '../gate/assert-voice.mjs';
import { SettingsError } from '../lib/settings.mjs';
import { KIT_EXCLUDED_PATHS, isKitPath } from '../kit-update.mjs';
import {
  CONTROL_PATHS,
  KIT_VERSION_PATH,
  adoptTreeEntries,
  buildBootstrapTree,
  contentPaths,
  settingsFiles,
} from './bootstrap-tree.mjs';

const DEPLOY_STUBS_DIR = fileURLToPath(new URL('./stubs/deploy/', import.meta.url));
const DEPLOY_STUB_NAMES = ['deploy', 'smoke', 'rollback'];
const TAG = 'v9.9.9';
const TAG_SHA = 'ab12'.repeat(10);
const OPTIONS = { org: 'acme', controlRepo: 'groundwork', repo: 'shop', description: 'Shop for $& "quotes" and \\ slashes', tag: TAG, tagSha: TAG_SHA };
const CI = [
  'jobs:',
  '  verify:',
  '    uses: ./.github/workflows/reusable-verify.yml # zizmor: ignore[self-repository] bootstrap rewrites it',
  '  security:',
  '    uses: ./.github/workflows/reusable-security.yml # zizmor: ignore[self-repository] bootstrap rewrites it',
  '',
].join('\n');

function blob(path, content, mode = '100644') {
  return { entry: { path, mode, sha: `sha-${path}` }, content };
}

function fixture({ omit = [] } = {}) {
  const blobs = [
    blob('.github/workflows/ci.yml', CI),
    blob('.github/workflows/reusable-verify.yml', 'verify'),
    blob('.github/workflows/reusable-security.yml', 'security'),
    blob('.github/workflows/admin-run.yml', 'admin'),
    blob('.github/groundwork/config.json', '{"org":"__ORG__"}\n'),
    blob('.github/groundwork/hotspots.json', '[]\n'),
    blob('.github/groundwork/kit-version.txt', 'old\n'),
    blob('.github/ISSUE_TEMPLATE/bug.md', 'Bug in __ORG__/__REPO__\n'),
    blob('scripts/groundwork/check.mjs', 'control'),
    blob('scripts/groundwork/stubs/verify', '#!/bin/sh\necho __REPO__\n', '100755'),
    blob('scripts/groundwork/stubs/verify.cmd', '@echo off\n'),
    blob('scripts/groundwork/stubs/README.md', '# __REPO__\n__DESCRIPTION__ by __ORG__\n'),
    blob('scripts/groundwork/stubs/docs/guide.md', 'Guide for __REPO__: __DESCRIPTION__\n'),
    blob('scripts/groundwork/stubs/docs/sub/more.md', 'more\n'),
    ...DEPLOY_STUB_NAMES.flatMap((name) => [
      blob(`scripts/groundwork/stubs/deploy/${name}`, '#!/bin/sh\nexit 1\n', '100755'),
      blob(`scripts/groundwork/stubs/deploy/${name}.cmd`, '@echo off\n'),
    ]),
    blob('admin-ops/op.json', '{}'),
    blob('scripts/owner/setup.mjs', 'owner wizard'),
    blob('scripts/verify', 'groundwork own verify', '100755'),
    blob('scripts/verify.cmd', 'groundwork own verify'),
    blob('README.md', 'groundwork readme'),
    blob('docs/spec.md', 'spec'),
    blob('version.txt', '1.2.3\n'),
    blob('CHANGELOG.md', 'old changelog'),
    blob('.release-please-manifest.json', '{".":"1.2.3"}\n'),
    blob('package.json', '{}'),
  ].filter(({ entry }) => !omit.includes(entry.path));
  const entries = blobs.map(({ entry }) => entry);
  const contents = Object.fromEntries(
    blobs.filter(({ entry }) => contentPaths(entries).includes(entry.path)).map(({ entry, content }) => [entry.path, content]),
  );
  return { entries, contents };
}

const build = (options = {}) => buildBootstrapTree({ ...fixture(), ...OPTIONS, ...options });
const find = (tree, path) => tree.find((entry) => entry.path === path);

test('AC1: output holds no CONTROL_PATHS path; contentPaths lists .github and stub blobs', () => {
  const { entries } = fixture();
  const tree = build();
  const underControl = tree.filter(({ path }) =>
    CONTROL_PATHS.some((control) => (control.endsWith('/') ? path.startsWith(control) : path === control)),
  );
  assert.deepEqual(underControl, []);
  const expected = entries
    .map(({ path }) => path)
    .filter((path) => path.startsWith('.github/') || path.startsWith('scripts/groundwork/stubs/'));
  assert.deepEqual(contentPaths(entries), expected);
  assert.ok(contentPaths(entries).includes('scripts/groundwork/stubs/docs/sub/more.md'));
});

test('AC10: ci.yml pins the control repo reusable workflows to the tag commit SHA with the tag as comment', () => {
  const ci = find(build(), '.github/workflows/ci.yml').content;
  assert.match(ci, new RegExp(`uses: acme/groundwork/\\.github/workflows/reusable-verify\\.yml@${TAG_SHA} # v9\\.9\\.9\\n`));
  assert.match(ci, new RegExp(`uses: acme/groundwork/\\.github/workflows/reusable-security\\.yml@${TAG_SHA} # v9\\.9\\.9\\n`));
  assert.match(TAG_SHA, /^[0-9a-f]{40}$/);
  assert.ok(!/@v\d/.test(ci), 'no tag ref is left');
  assert.ok(!ci.includes('./.github/workflows/reusable-'));
  assert.ok(!ci.includes('zizmor: ignore[self-repository]'));
});

test('AC10: buildBootstrapTree refuses a tagSha that is not a 40-character commit SHA', () => {
  for (const tagSha of [undefined, TAG, 'AB12'.repeat(10), 'ab12'.repeat(9)]) {
    assert.throws(() => build({ tagSha }), (error) => error instanceof SettingsError && /not a 40-character commit SHA/.test(error.message));
  }
});

test('AC3: generated files, stub verify with its mode, README and docs from stubs', () => {
  const tree = build();
  assert.equal(find(tree, KIT_VERSION_PATH).content, 'v9.9.9\n');
  assert.equal(find(tree, '.release-please-manifest.json').content, '{}\n');
  assert.equal(find(tree, 'version.txt').content, '0.0.0\n');
  assert.equal(find(tree, 'CHANGELOG.md').content, '');
  const verify = find(tree, 'scripts/verify');
  assert.equal(verify.mode, '100755');
  assert.equal(verify.content, '#!/bin/sh\necho shop\n');
  assert.equal(find(tree, 'scripts/verify.cmd').sha, 'sha-scripts/groundwork/stubs/verify.cmd');
  assert.equal(find(tree, 'README.md').content, `# shop\n${OPTIONS.description} by acme\n`);
  assert.equal(find(tree, 'docs/guide.md').content, `Guide for shop: ${OPTIONS.description}\n`);
  assert.equal(find(tree, 'docs/sub/more.md').sha, 'sha-scripts/groundwork/stubs/docs/sub/more.md');
  assert.equal(find(tree, 'docs/spec.md'), undefined);
});

test('AC2: deploy stubs land in scripts/stubs/deploy/ with their mode; no project deploy, smoke or rollback script', () => {
  const tree = build();
  const received = tree.filter(({ path }) => path.startsWith('scripts/stubs/deploy/')).map(({ path, mode }) => [path, mode]);
  assert.deepEqual(received, [
    ['scripts/stubs/deploy/deploy', '100755'],
    ['scripts/stubs/deploy/deploy.cmd', '100644'],
    ['scripts/stubs/deploy/rollback', '100755'],
    ['scripts/stubs/deploy/rollback.cmd', '100644'],
    ['scripts/stubs/deploy/smoke', '100755'],
    ['scripts/stubs/deploy/smoke.cmd', '100644'],
  ]);
  const projectScripts = ['deploy', 'deploy.cmd', 'smoke', 'smoke.cmd', 'rollback', 'rollback.cmd'].map((name) => `scripts/${name}`);
  assert.deepEqual(tree.filter(({ path }) => projectScripts.includes(path)), []);
  assert.deepEqual(tree.filter(({ path }) => path.startsWith('scripts/groundwork/')), []);
});

test('AC1: each release deploy stub exits 1 with one GROUNDWORK_STUB line, and its shim is CRLF', () => {
  for (const name of DEPLOY_STUB_NAMES) {
    const run = spawnSync('sh', [`${DEPLOY_STUBS_DIR}${name}`, 'v1.0.0'], { encoding: 'utf8' });
    assert.equal(run.status, 1, name);
    assert.equal(run.stdout, '', name);
    assert.equal(run.stderr, `GROUNDWORK_STUB: scripts/${name} is the groundwork stub; replace it in the Project setup epic\n`, name);
    const shim = readFileSync(`${DEPLOY_STUBS_DIR}${name}.cmd`, 'utf8');
    assert.match(shim, new RegExp(`"%~dp0${name}"`), name);
    assert.ok(!shim.replace(/\r\n/g, '').match(/[\r\n]/), `${name}.cmd line endings`);
  }
});

test('AC4: placeholders replaced literally; __DESCRIPTION__ outside .md throws', () => {
  const tree = build();
  for (const entry of tree.filter((candidate) => candidate.content !== undefined && !candidate.path.startsWith('.github/groundwork/'))) {
    assert.ok(!entry.content.includes('__ORG__') && !entry.content.includes('__REPO__'), entry.path);
  }
  assert.equal(find(tree, '.github/ISSUE_TEMPLATE/bug.md').content, 'Bug in acme/shop\n');
  const { entries, contents } = fixture();
  const poisoned = { ...contents, '.github/workflows/ci.yml': `${CI}name: __DESCRIPTION__\n` };
  assert.throws(
    () => buildBootstrapTree({ entries, contents: poisoned, ...OPTIONS }),
    (error) => error instanceof SettingsError && error.file === '.github/workflows/ci.yml',
  );
});

test('AC5: config.json and hotspots.json keep their sha; settingsFiles returns the settings files as text', () => {
  const { entries, contents } = fixture();
  const tree = buildBootstrapTree({ entries, contents, ...OPTIONS });
  assert.deepEqual(find(tree, '.github/groundwork/config.json'), {
    path: '.github/groundwork/config.json',
    mode: '100644',
    sha: 'sha-.github/groundwork/config.json',
  });
  assert.equal(find(tree, '.github/groundwork/hotspots.json').sha, 'sha-.github/groundwork/hotspots.json');
  assert.deepEqual(settingsFiles(tree, contents), {
    '.github/groundwork/config.json': '{"org":"__ORG__"}\n',
    '.github/groundwork/hotspots.json': '[]\n',
    [KIT_VERSION_PATH]: 'v9.9.9\n',
  });
});

test('AC6: a missing stub throws a one-line SettingsError naming the path', () => {
  const deployStubs = DEPLOY_STUB_NAMES.flatMap((name) => [`deploy/${name}`, `deploy/${name}.cmd`]);
  for (const stub of ['verify', 'verify.cmd', 'README.md', ...deployStubs]) {
    const path = `scripts/groundwork/stubs/${stub}`;
    assert.throws(
      () => build(fixture({ omit: [path] })),
      (error) => error instanceof SettingsError && error.message.includes(path) && !error.message.includes('\n'),
    );
  }
  const noDocs = fixture({ omit: ['scripts/groundwork/stubs/docs/guide.md', 'scripts/groundwork/stubs/docs/sub/more.md'] });
  assert.throws(
    () => buildBootstrapTree({ ...noDocs, ...OPTIONS }),
    (error) => error instanceof SettingsError && /stubs\/docs\//.test(error.message),
  );
});

test('a kept .github blob or a stub without release text throws SettingsError naming the path', () => {
  for (const path of ['.github/workflows/ci.yml', 'scripts/groundwork/stubs/verify']) {
    const { entries, contents } = fixture();
    const withoutText = { ...contents };
    delete withoutText[path];
    assert.throws(
      () => buildBootstrapTree({ entries, contents: withoutText, ...OPTIONS }),
      (error) => error instanceof SettingsError && error.message.includes(path),
    );
  }
});

test('a release blob named like an Object.prototype key throws SettingsError, not TypeError', () => {
  const { entries, contents } = fixture();
  const inherited = [...entries, { path: '.github/constructor', mode: '100644', sha: 'sha-constructor' }];
  assert.throws(
    () => buildBootstrapTree({ entries: inherited, contents, ...OPTIONS }),
    (error) => error instanceof SettingsError && error.message.includes('.github/constructor'),
  );
});

test('output is sorted by path and each entry has exactly one of sha and content', () => {
  const tree = build();
  const paths = tree.map(({ path }) => path);
  assert.deepEqual(paths, [...paths].sort());
  for (const entry of tree) assert.equal(Number('sha' in entry) + Number('content' in entry), 1, entry.path);
});

const FIXTURE_CONFIG_URL = new URL('../lib/fixtures/config-root/.github/groundwork/config.json', import.meta.url);
const LIVE_CODEOWNERS_URL = new URL('../../.github/CODEOWNERS', import.meta.url);
const FIXTURE_CONFIG = JSON.parse(readFileSync(FIXTURE_CONFIG_URL, 'utf8'));
const LIVE_CODEOWNERS = readFileSync(LIVE_CODEOWNERS_URL, 'utf8');
const SWAPPED_OWNER = 'octo-owner';
// The frozen fixture config and a copy with another owner: the owner always comes from the config the tree carries.
const OWNER_CONFIGS = [
  ['fixture config', FIXTURE_CONFIG],
  ['swapped config', { ...FIXTURE_CONFIG, accounts: { ...FIXTURE_CONFIG.accounts, owner: SWAPPED_OWNER } }],
];

function ownerFixture(configText, codeowners = LIVE_CODEOWNERS) {
  const { entries, contents } = fixture();
  const withOwners = [...entries, { path: '.github/CODEOWNERS', mode: '100644', sha: 'sha-codeowners' }];
  return {
    entries: withOwners,
    contents: { ...contents, '.github/CODEOWNERS': codeowners, '.github/groundwork/config.json': configText },
  };
}

const ruleLines = (text) => text.split('\n').filter((line) => line.trim() !== '' && !line.trimStart().startsWith('#'));
const ownersOf = (line) => line.trim().split(/\s+/).slice(1);

for (const [name, config] of OWNER_CONFIGS) {
  test(`#268 AC1: every CODEOWNERS line carries the configured owner (${name})`, () => {
    const owner = `@${config.accounts.owner}`;
    const tree = buildBootstrapTree({ ...ownerFixture(JSON.stringify(config)), ...OPTIONS });
    // An unchanged file keeps its blob sha and carries no content.
    const text = find(tree, '.github/CODEOWNERS').content ?? LIVE_CODEOWNERS;
    const lines = ruleLines(text);
    assert.equal(lines.length, ruleLines(LIVE_CODEOWNERS).length);
    for (const line of lines) assert.deepEqual(ownersOf(line), [owner], line);
    assert.deepEqual(lines.map((line) => line.trim().split(/\s+/)[0]), ruleLines(LIVE_CODEOWNERS).map((line) => line.trim().split(/\s+/)[0]));
    const templateOwners = new Set(ruleLines(LIVE_CODEOWNERS).flatMap(ownersOf));
    for (const templateOwner of templateOwners) {
      if (templateOwner !== owner) assert.ok(!text.includes(templateOwner), 'the control repo owner is gone');
    }
  });
}

test('#268 AC1: comments and blank lines stay; teams, emails and every owner of a line become the one owner', () => {
  const source = '# gate\n\n/a/ @old @acme/team\n/b/  dev@example.com # note\n/c/\n';
  const config = JSON.stringify({ accounts: { owner: 'new-owner' } });
  const tree = buildBootstrapTree({ ...ownerFixture(config, source), ...OPTIONS });
  assert.equal(find(tree, '.github/CODEOWNERS').content, '# gate\n\n/a/ @new-owner\n/b/  @new-owner # note\n/c/\n');
});

test('#268 AC1: a tree without CODEOWNERS needs no accounts.owner', () => {
  assert.doesNotThrow(() => build());
});

test('#268 AC1: CODEOWNERS with a config that has no usable accounts.owner throws SettingsError naming the config', () => {
  const unusable = ['{}', '{"accounts":{}}', '{"accounts":{"owner":""}}', '{"accounts":{"owner":"a b"}}', '{"accounts":{"owner":"x\n/.github/ @evil"}}', 'not json'];
  for (const config of unusable) {
    assert.throws(
      () => buildBootstrapTree({ ...ownerFixture(config), ...OPTIONS }),
      (error) => error instanceof SettingsError && error.file === '.github/groundwork/config.json' && !error.message.includes('\n'),
      config,
    );
  }
});

test('#268 AC4: CONTROL_PATHS lists scripts/owner/ and the tree carries no scripts/owner/ entry', () => {
  assert.ok(CONTROL_PATHS.includes('scripts/owner/'));
  assert.ok(fixture().entries.some(({ path }) => path.startsWith('scripts/owner/')), 'the fixture holds the wizard');
  assert.deepEqual(build().filter(({ path }) => path.startsWith('scripts/owner/')), []);
});

test('#268 AC1: an owner login with an underscore (enterprise managed user) is accepted; a path or comment character is not', () => {
  const build268 = (owner) => buildBootstrapTree({ ...ownerFixture(JSON.stringify({ accounts: { owner } })), ...OPTIONS });
  assert.equal(find(build268('octo_acme'), '.github/CODEOWNERS').content.includes('@octo_acme'), true);
  for (const owner of ['octo/team', 'octo#1', 'octo@x', '-octo', 'octo ']) {
    assert.throws(() => build268(owner), (error) => error instanceof SettingsError, owner);
  }
});

test('#268 AC1: a CODEOWNERS path pattern with an escaped space throws instead of producing a rule with no owner', () => {
  const config = JSON.stringify({ accounts: { owner: 'new-owner' } });
  assert.throws(
    () => buildBootstrapTree({ ...ownerFixture(config, String.raw`/my\ dir/ @old` + '\n'), ...OPTIONS }),
    (error) => error instanceof SettingsError && error.file === '.github/CODEOWNERS' && !error.message.includes('\n'),
  );
});

test('#268 AC4: CONTROL_PATHS lists the org-setup skill and the tree carries no groundwork-setup entry', () => {
  assert.ok(CONTROL_PATHS.includes('.claude/skills/groundwork-setup/'));
  const { entries, contents } = fixture();
  const withSkill = [...entries, { path: '.claude/skills/groundwork-setup/SKILL.md', mode: '100644', sha: 'sha-setup-skill' }];
  const tree = buildBootstrapTree({ entries: withSkill, contents, ...OPTIONS });
  assert.deepEqual(tree.filter(({ path }) => path.startsWith('.claude/skills/groundwork-setup/')), []);
});

// --- adopt (#274, spec 14.4) ------------------------------------------------------------------------------------

const PROJECT_CODEOWNERS = '/src/ @project-team';
/** A fake existing tree: project-only paths, the kept README and LICENSE, and a kit path with the kit's own blob. */
const EXISTING_TREE = [
  { path: 'src/app.js', mode: '100644', type: 'blob', sha: 'project-app' },
  { path: 'src/bin/run', mode: '100755', type: 'blob', sha: 'project-run' },
  { path: 'vendor/lib', mode: '160000', type: 'commit', sha: 'project-submodule' },
  { path: 'docs/handbook.md', mode: '100644', type: 'blob', sha: 'project-handbook' },
  { path: 'README.md', mode: '100644', type: 'blob', sha: 'project-readme' },
  { path: 'LICENSE', mode: '100644', type: 'blob', sha: 'project-license' },
  { path: '.github/CODEOWNERS', mode: '100644', type: 'blob', sha: 'project-codeowners' },
];

function adoptFixture() {
  const { entries, contents } = ownerFixture(JSON.stringify(FIXTURE_CONFIG));
  const withLicense = [...entries, { path: 'LICENSE', mode: '100644', sha: 'sha-LICENSE' }];
  const treeEntries = buildBootstrapTree({ entries: withLicense, contents, ...OPTIONS });
  return { treeEntries, contents };
}

/** What POST git/trees with base_tree does: the overlay replaces or adds paths, every other path stays. */
const overlay = (existing, entries) => new Map([...existing.map((entry) => [entry.path, entry]), ...entries.map((entry) => [entry.path, entry])]);

test('#274 AC1: in adopt mode every existing path the kit does not ship stays byte for byte', () => {
  const { treeEntries, contents } = adoptFixture();
  const entries = adoptTreeEntries({ treeEntries, contents, target: { tree: EXISTING_TREE, codeowners: PROJECT_CODEOWNERS } });
  const kitPaths = new Set(treeEntries.map((entry) => entry.path));
  assert.deepEqual(entries.filter((entry) => !kitPaths.has(entry.path)), [], 'the overlay writes kit paths only');
  const merged = overlay(EXISTING_TREE, entries);
  for (const existing of EXISTING_TREE.filter((entry) => !kitPaths.has(entry.path))) assert.deepEqual(merged.get(existing.path), existing, existing.path);
  for (const kitEntry of treeEntries.filter((entry) => !EXISTING_TREE.some((existing) => existing.path === entry.path))) {
    assert.deepEqual(merged.get(kitEntry.path), kitEntry, kitEntry.path);
  }
});

test('#274 AC2: README.md and LICENSE keep the project content; CODEOWNERS ends with the kit lines naming accounts.owner', () => {
  const { treeEntries, contents } = adoptFixture();
  const entries = adoptTreeEntries({ treeEntries, contents, target: { tree: EXISTING_TREE, codeowners: PROJECT_CODEOWNERS } });
  const merged = overlay(EXISTING_TREE, entries);
  assert.equal(merged.get('README.md').sha, 'project-readme');
  assert.equal(merged.get('LICENSE').sha, 'project-license');
  const kitLines = buildBootstrapTree({ ...ownerFixture(JSON.stringify(FIXTURE_CONFIG)), ...OPTIONS }).find((entry) => entry.path === '.github/CODEOWNERS').content ?? LIVE_CODEOWNERS;
  const codeowners = merged.get('.github/CODEOWNERS').content;
  assert.equal(codeowners, `${PROJECT_CODEOWNERS}\n${kitLines}`, 'a missing final newline is added before the kit lines');
  for (const line of ruleLines(kitLines)) assert.deepEqual(ownersOf(line), [`@${FIXTURE_CONFIG.accounts.owner}`], line);
  assert.ok(codeowners.endsWith(kitLines));
});

test('#274 AC2: a target without README.md or CODEOWNERS gets the kit files; adopt never adds a LICENSE (owner decision, #258)', () => {
  const { treeEntries, contents } = adoptFixture();
  const tree = EXISTING_TREE.filter((entry) => !['README.md', 'LICENSE', '.github/CODEOWNERS'].includes(entry.path));
  const entries = adoptTreeEntries({ treeEntries, contents, target: { tree } });
  for (const path of ['README.md', '.github/CODEOWNERS']) assert.deepEqual(find(entries, path), find(treeEntries, path), path);
  assert.equal(find(entries, 'LICENSE'), undefined);
});

test('#274 AC2: a readme in another case or extension keeps the kit README.md out', () => {
  const { treeEntries, contents } = adoptFixture();
  for (const readme of ['Readme.md', 'README.rst', 'readme']) {
    const tree = [{ path: readme, mode: '100644', type: 'blob', sha: 'project-readme' }];
    assert.equal(find(adoptTreeEntries({ treeEntries, contents, target: { tree } }), 'README.md'), undefined, readme);
  }
});

test('#306 AC4: a README.md that is a tree keeps the kit README.md out of the merge', () => {
  const { treeEntries, contents } = adoptFixture();
  const tree = [{ path: 'README.md', mode: '040000', type: 'tree', sha: 'project-readme-dir' }, { path: 'README.md/intro.md', mode: '100644', type: 'blob', sha: 'p1' }];
  assert.equal(find(adoptTreeEntries({ treeEntries, contents, target: { tree } }), 'README.md'), undefined);
});

test('#306 AC3: a target CODEOWNERS that is a symlink is a SettingsError, never appended into', () => {
  const { treeEntries, contents } = adoptFixture();
  const tree = [{ path: '.github/CODEOWNERS', mode: '120000', type: 'blob', sha: 'link' }];
  assert.throws(() => adoptTreeEntries({ treeEntries, contents, target: { tree, codeowners: PROJECT_CODEOWNERS } }), (error) => error instanceof SettingsError && /\.github\/CODEOWNERS/.test(error.message));
});

test('#306 AC3: a target CODEOWNERS that is a tree is a SettingsError', () => {
  const { treeEntries, contents } = adoptFixture();
  const tree = [{ path: '.github/CODEOWNERS', mode: '040000', type: 'tree', sha: 'dir' }];
  assert.throws(() => adoptTreeEntries({ treeEntries, contents, target: { tree, codeowners: PROJECT_CODEOWNERS } }), (error) => error instanceof SettingsError && /\.github\/CODEOWNERS/.test(error.message));
});

test('#274 AC2: a target CODEOWNERS without its text is a SettingsError, not a silent replace', () => {
  const { treeEntries, contents } = adoptFixture();
  assert.throws(() => adoptTreeEntries({ treeEntries, contents, target: { tree: EXISTING_TREE } }), (error) => error instanceof SettingsError && /\.github\/CODEOWNERS/.test(error.message));
});

// Lives here, not in kit-update.test.mjs: scripts/groundwork/ never ships to projects, and that test does.
test('#290: no CONTROL_PATHS entry is a kit path, and every KIT_EXCLUDED_PATHS entry is a control path', () => {
  assert.ok(KIT_EXCLUDED_PATHS.every((excluded) => CONTROL_PATHS.includes(excluded)));
  const leaking = CONTROL_PATHS.filter((entry) => isKitPath(entry.endsWith('/') ? `${entry}probe` : entry));
  assert.deepEqual(leaking, []);
});

test('a new or adopted project gets config.json without groundwork legacyEpics and checks', () => {
  const released = { ...FIXTURE_CONFIG, legacyEpics: [334], checks: { required: ['scripts'] } };
  const tree = buildBootstrapTree({ ...ownerFixture(JSON.stringify(released)), ...OPTIONS });
  const adopted = adoptTreeEntries({ treeEntries: tree, contents: {}, target: { tree: [] } });
  for (const entries of [tree, adopted]) {
    assert.deepEqual(JSON.parse(find(entries, '.github/groundwork/config.json').content), FIXTURE_CONFIG);
  }
});

// --- workflow scripts of the control repository (#406) ----------------------------------------------------------

// `bash` can be WSL on Windows; `sh` there is Git's bash.
const BASH = process.platform === 'win32' ? 'sh' : 'bash';
const ZERO_SHA = '0'.repeat(40);
const SECURITY_PATH = '.github/workflows/reusable-security.yml';
const workflowText = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');

function stepScript(path, stepName) {
  const step = workflowText(path).split(`      - name: ${stepName}\n`)[1].split(/^ {6}- |^ {2}\S/m)[0];
  return step.split('        run: |\n')[1].replace(/^ {10}/gm, '');
}

function temporaryDirectory(context) {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-step-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory.replaceAll('\\', '/');
}

function git(cwd, ...args) {
  const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
  const { status, stdout, stderr } = spawnSync('git', [...identity, ...args], { cwd, encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  return stdout.trim();
}

function secretScan(context) {
  const directory = temporaryDirectory(context);
  git(directory, 'init', '--quiet');
  const [older, middle, head] = ['older', 'middle', 'head'].map((message) => {
    git(directory, 'commit', '--quiet', '--allow-empty', '-m', message);
    return git(directory, 'rev-parse', 'HEAD');
  });
  mkdirSync(`${directory}/gitleaks`);
  const fakeGitleaks = '#!/bin/sh\nprintf "%s\\n" "$@" > "$RUNNER_TEMP/arguments"\necho "$GITLEAKS_SAYS"\n';
  writeFileSync(`${directory}/gitleaks/gitleaks`, fakeGitleaks, { mode: 0o755 });
  writeFileSync(`${directory}/step.sh`, stepScript(SECURITY_PATH, 'Scan commits'));
  const scan = (event) => {
    writeFileSync(`${directory}/arguments`, '');
    const env = { ...process.env, RUNNER_TEMP: directory, GITLEAKS_SAYS: 'no leaks found', ...event };
    const { status, stdout } = spawnSync(BASH, ['-e', 'step.sh'], { cwd: directory, encoding: 'utf8', env });
    const logOptions = /^--log-opts=(.*)$/m.exec(readFileSync(`${directory}/arguments`, 'utf8'))?.[1];
    return { passed: status === 0, stdout, logOptions };
  };
  return { directory, older, middle, head, scan };
}

test('#406: the first push of a branch scans every commit reachable from the pushed one', (context) => {
  const { directory, older, middle, head, scan } = secretScan(context);
  const { passed, stdout, logOptions } = scan({ EVENT_NAME: 'push', PUSH_BEFORE_SHA: ZERO_SHA, PUSH_AFTER_SHA: head });
  assert.equal(passed, true, stdout);
  assert.deepEqual(git(directory, 'rev-list', ...logOptions.split(' ')).split('\n'), [head, middle, older]);
  assert.ok(stdout.startsWith(`Scanning: ${logOptions}\n`), stdout);
});

test('#406: every other event scans base..head', (context) => {
  const { older, head, scan } = secretScan(context);
  const events = [
    { EVENT_NAME: 'pull_request', PR_BASE_SHA: older, PR_HEAD_SHA: head },
    { EVENT_NAME: 'merge_group', MERGE_BASE_SHA: older, MERGE_HEAD_SHA: head },
    { EVENT_NAME: 'push', PUSH_BEFORE_SHA: older, PUSH_AFTER_SHA: head },
  ];
  for (const event of events) {
    const { passed, logOptions } = scan(event);
    assert.deepEqual({ passed, logOptions }, { passed: true, logOptions: `${older}..${head}` }, event.EVENT_NAME);
  }
});

test('#406: an unreachable commit, an empty range and a partial scan fail', (context) => {
  const { head, scan } = secretScan(context);
  const push = { EVENT_NAME: 'push', PUSH_BEFORE_SHA: ZERO_SHA, PUSH_AFTER_SHA: head };
  for (const event of [{ ...push, PUSH_AFTER_SHA: 'ab12'.repeat(10) }, { ...push, PUSH_BEFORE_SHA: head }]) {
    const { passed, logOptions } = scan(event);
    assert.deepEqual({ passed, logOptions }, { passed: false, logOptions: undefined }, 'gitleaks never starts');
  }
  const partial = scan({ ...push, GITLEAKS_SAYS: 'partial scan completed' });
  assert.equal(partial.passed, false);
  assert.match(partial.stdout, /gitleaks reported a partial scan\./);
});

test('#406: the security workflow stays in the control repository', () => {
  assert.ok(CONTROL_PATHS.includes(SECURITY_PATH));
  assert.equal(find(build(), SECURITY_PATH), undefined);
});

const SWEEP_PATH = '.github/workflows/release-sweep.yml';
const [HEAD_SHA, NEW_HEAD_SHA, MAIN_SHA, OLD_MAIN_SHA] = ['a', 'b', 'c', 'd'].map((digit) => digit.repeat(40));
const RELEASE_PULL = '7|false|app/releaser|release-please--branches--main';
const REBUILT_RUN = `completed|workflow_dispatch|success|${MAIN_SHA}`;
const UPDATE = `app api --method PUT repos/acme/shop/pulls/7/update-branch -f expected_head_sha=${HEAD_SHA} --silent`;
const MERGE = `app api --method PUT repos/acme/shop/pulls/7/merge -f sha=${HEAD_SHA} -f merge_method=squash --silent`;
const BEHIND = { view: `BEHIND|${HEAD_SHA}\nUNKNOWN|${NEW_HEAD_SHA}` };
const REFUSED = 'REFUSED';
const ANSWERS = {
  releases: 'releaser[bot]|v1.2.0', releaseRuns: 'deploy https://runs/1', pulls: RELEASE_PULL, view: `CLEAN|${HEAD_SHA}`,
  checks: '5|releaser|completed|success\n6|other|queued|null', runs: REBUILT_RUN, main: MAIN_SHA, followOn: 'ci https://runs/2', write: '',
};
// Logs "<token> <arguments>", then answers from the file of the call. `view` gives one line per call and keeps its last.
// Functions, not files on PATH: Git for Windows is slow to start a process.
const FAKES = `sleep() { :; }
gh() {
local key first rest
printf '%s\\n' "$GH_TOKEN $*" >> calls
case "$*" in
  *'--method PUT'*) key=write ;;
  'pr list --state open --base main '*) key=pulls ;;
  'pr view 7 '*) key=view ;;
  *'/check-runs?check_name=Gate&filter=all&'*) key=checks ;;
  *'/releases?'*) key=releases ;;
  *'/commits/main '*) key=main ;;
  *'--event release --branch v1.2.0 '*) key=releaseRuns ;;
  *'--workflow release-please.yml --limit '*) key=runs ;;
  *'--workflow release-please.yml --event pull_request --commit ${HEAD_SHA} '* | *'--commit ${NEW_HEAD_SHA} '*) key=followOn ;;
  *) return 9 ;;
esac
IFS= read -r -d '' rest < "$key" || true
rest="\${rest%$'\\n'}"
first="\${rest%%$'\\n'*}"
if [ "$first" = ${REFUSED} ]; then return 1; fi
if [ -z "$rest" ]; then return; fi
if [ "$key" != view ]; then printf '%s\\n' "$rest"; return; fi
if [ "$rest" != "$first" ]; then printf '%s\\n' "\${rest#*$'\\n'}" > view; fi
printf '%s\\n' "$first"
}
`;

function runStep(context, stepName, { files = {}, env = {} }) {
  const directory = temporaryDirectory(context);
  for (const [name, text] of Object.entries(files)) writeFileSync(`${directory}/${name}`, `${text}\n`);
  writeFileSync(`${directory}/step.sh`, FAKES + stepScript(SWEEP_PATH, stepName));
  const stepEnv = { ...process.env, GITHUB_OUTPUT: 'output', GITHUB_STEP_SUMMARY: 'summary', ...env };
  const { status, stdout } = spawnSync(BASH, ['-e', 'step.sh'], { cwd: directory, encoding: 'utf8', env: stepEnv });
  return { passed: status === 0, stdout, read: (name) => readFileSync(`${directory}/${name}`, 'utf8') };
}

function releaseLane(context, answers) {
  const env = { GH_TOKEN: 'app', READ_TOKEN: 'reader', GH_REPO: 'acme/shop', APP_SLUG: 'releaser', RETRY_SECONDS: '0' };
  const { passed, stdout, read } = runStep(context, 'Run the release lane', { files: { ...ANSWERS, ...answers }, env });
  const calls = read('calls').trimEnd().split('\n');
  for (const call of calls) assert.equal(call.startsWith('reader '), /run list|check-runs|releases\?/.test(call), call);
  if (passed) assert.equal(read('summary'), stdout);
  return { passed, stdout, calls, writes: calls.filter((call) => call.includes('PUT')) };
}

test('#406: the release lane is on only for its exact name', (context) => {
  const lanes = { '': false, merge: false, release: true, 'merge, release': true, prerelease: false, Release: false, 'r e l e a s e': false };
  for (const [value, expected] of [[undefined, false], ...Object.entries(lanes)]) {
    const { passed, read } = runStep(context, 'Read the lanes', { env: { GATE_SWEEP_LANES: value } });
    assert.deepEqual([passed, read('output')], [true, `release=${expected}\n`], value);
  }
});

test('#406: release-sweep.yml keeps its triggers, conditions, environments and rights', () => {
  const text = workflowText(SWEEP_PATH);
  const [top, lane, release] = text.split(/^ {2}(?:lane|release):\n/m).map((part) => part.replace(/^ *#.*\n/gm, ''));
  assert.equal(top, "name: release-sweep\n\non:\n  schedule:\n    - cron: '47 * * * *'\n  workflow_dispatch:\n  workflow_run: # zizmor: ignore[dangerous-triggers] only a start: runs the default branch, checks nothing out and reads nothing of that run\n    workflows: [gate, release-please]\n    types: [completed]\n\npermissions: {}\n\njobs:\n");
  for (const name of ['gate', 'release-please']) assert.ok(workflowText(`.github/workflows/${name}.yml`).startsWith(`name: ${name}\n`), name);
  const condition = "vars.GROUNDWORK_READY == 'true' &&\n      vars.GATE_MODE == 'active' &&\n      (github.event_name == 'schedule' || github.ref_name == github.event.repository.default_branch)";
  assert.ok(lane.startsWith(`    if: >-\n      ${condition}\n    environment: {name: main, deployment: false}\n    permissions: {}\n`), lane);
  assert.match(lane, /^ {6}release: \$\{\{ steps\.lanes\.outputs\.release \}\}$/m);
  assert.ok(release.startsWith(`    needs: lane\n    if: needs.lane.outputs.release == 'true'\n    environment: {name: release, deployment: false}\n    concurrency:\n      group: release-sweep\n      cancel-in-progress: false\n    permissions:\n      actions: read\n      checks: read\n      contents: read\n    runs-on:`), release);
  assert.deepEqual(text.match(/permission-.*/g), ['permission-contents: write', 'permission-pull-requests: write']);
  const pin = /uses: actions\/create-github-app-token@.*/;
  assert.equal(pin.exec(text)[0], pin.exec(workflowText('.github/workflows/release-please.yml'))[0]);
  assert.doesNotMatch(text, /wimdotgg|wianvdm|groundwork|actions\/checkout|event\.workflow_run/);
  for (const name of ['Read the lanes', 'Run the release lane']) assert.ok(!stepScript(SWEEP_PATH, name).includes('${{'), name);
});

const WAITING = /^PR #7 waits: release-please\.yml has not finished for the head of main; if no run is under way, dispatch it$/m;
const REFUSAL = /^WHAT: (?<what>.*)\nWHY: (?<why>.*)\nNEXT: (?<next>.*)$/m;
const LANE_CASES = [
  ...[['no PR', ''], ['a foreign author', RELEASE_PULL.replace('releaser', 'other')], ['a fork', RELEASE_PULL.replace('false', 'true')], ['another branch', '7|false|app/releaser|x-release-please--main']]
    .map(([name, pulls]) => [name, { pulls }, [], /^No open release PR\.$/m]),
  ['two PRs', { pulls: `${RELEASE_PULL}\n${RELEASE_PULL.replace('7', '8')}` }, [], /more than one open release PR: #7 #8\.$/m, false],
  ['BEHIND', BEHIND, [UPDATE], new RegExp(`updated by releaser\\[bot\\] at head ${HEAD_SHA}\nFollow-on runs: ci https://runs/2$`, 'm')],
  ['BEHIND, new head not visible', { view: `BEHIND|${HEAD_SHA}` }, [UPDATE], /^Follow-on runs: none yet$/m],
  ['Gate success', {}, [MERGE], new RegExp(`merged by releaser\\[bot\\] at head ${HEAD_SHA}\nFollow-on runs: ci https://runs/2$`, 'm')],
  ['an older unfinished Gate', { checks: '4|releaser|in_progress|null\n5|releaser|completed|success' }, [], /^PR #7 waits: an older Gate check on head a+ is unfinished/m],
  ['no follow-on run', { followOn: '' }, [MERGE], /^Follow-on runs: none yet$/m],
  ...[['Gate failure', '5|releaser|completed|failure', 'failure'], ['a newer Gate failure', '9|releaser|completed|failure\n10|releaser|completed|failure\n8|releaser|completed|success', 'failure'],
    ['no Gate', '', 'missing'], ['Gate of a foreign App', '5|other|completed|success', 'missing']].map(([name, checks, gate]) => [name, { checks }, [], new RegExp(`^PR #7 waits: Gate is ${gate}`, 'm')]),
  ...['BLOCKED', 'UNKNOWN'].map((state) => [`${state} throughout`, { view: `${state}|${HEAD_SHA}` }, [], new RegExp(`^PR #7 waits: its merge state is ${state}$`, 'm')]),
  ['UNKNOWN, then CLEAN', { view: `UNKNOWN|${HEAD_SHA}\nCLEAN|${HEAD_SHA}` }, [MERGE], /merged/],
  ['no release yet', { releases: '' }, [MERGE], /^No release yet\.$/m],
  ...[['a run queued', { runs: `queued|pull_request||${HEAD_SHA}\n${REBUILT_RUN}` }], ['no rebuild', { ...BEHIND, runs: '' }], ['a run in progress', { ...BEHIND, runs: `${REBUILT_RUN}\nin_progress|workflow_dispatch||${MAIN_SHA}` }]]
    .map(([name, answers]) => [name, answers, [], WAITING]),
  ['a rebuild of an older main', { runs: `completed|pull_request|success|${MAIN_SHA}\n${REBUILT_RUN.replace(MAIN_SHA, OLD_MAIN_SHA)}\n${REBUILT_RUN}` }, [], WAITING],
  ["a merge that GitHub's auto-merge did first", { write: REFUSED, view: `CLEAN|${HEAD_SHA}\nMERGED|${HEAD_SHA}|main` }, [MERGE], /^PR #7 merged by GitHub's auto-merge at head a+\nFollow-on runs: ci /m],
  ...[`OPEN|${HEAD_SHA}|main`, `MERGED|${NEW_HEAD_SHA}|main`, `MERGED|${HEAD_SHA}|other`, REFUSED].map((after) => [`a refused merge, then ${after}`, { write: REFUSED, view: `CLEAN|${HEAD_SHA}\n${after}` }, [MERGE], /the merge of PR #7 or a read after it failed/, false]),
  ['a refused update', { ...BEHIND, write: REFUSED }, [UPDATE], /the update of PR #7 or a read after it failed/, false],
  ...['releases', 'releaseRuns', 'pulls', 'view', 'checks', 'runs', 'main'].map((key) => [`a failed read of ${key}`, { [key]: REFUSED }, [], /a read of GitHub failed/, false]),
];

for (const [name, answers, expectedWrites, line, expectedPass = true] of LANE_CASES) {
  test(`#406: release lane with ${name}`, (context) => {
    const { passed, stdout, calls, writes } = releaseLane(context, answers);
    assert.deepEqual({ passed, writes }, { passed: expectedPass, writes: expectedWrites }, stdout);
    assert.match(stdout, line);
    if (!expectedPass) assertVoice({ kind: 'release-lane', ...REFUSAL.exec(stdout)?.groups });
    if (writes.length > 0) assert.match(calls[calls.indexOf(writes[0]) - 1], /\/commits\/main /, 'the rebuilt check is the last read');
  });
}
