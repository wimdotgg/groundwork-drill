import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
