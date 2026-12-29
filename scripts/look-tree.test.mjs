import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createFixtureClient } from './lib/github.mjs';
import { readOnly } from './look-read.mjs';
import { collisionsOf, inspectTree } from './look-tree.mjs';

const TREE = 'GET /repos/octo/demo/git/trees/main?recursive=1';
const CONTROL = 'GET /repos/kit/control/git/trees/HEAD?recursive=1';
const PACKAGE = '{"scripts":{"test":"node --test"}}';
const WORKFLOW = '.github/workflows/ci.yml';
const KIT_VERSION = '.github/groundwork/kit-version.txt';
const STUB_VERIFY = '# GROUNDWORK_STUB\nexit 0';
const NO_TEST = [true, 'no test command found'];
const STUB = [false, 'template placeholder test command "scripts/verify"'];
const TOOL = [true, 'direct-push release tool in "package.json"'];
const OWN_WORKFLOWS = { field: 'test command', reason: 'its workflows may run tests and Look does not judge workflow steps', by: 'agent',
  next: "put the project's real test command into scripts/verify, then rerun Look" };
const contentRoute = (path) => `GET /repos/octo/demo/contents/${path}?ref=main`;
const answer = (status, data) => ({ status, data, headers: {} });
const encoded = (text) => answer(200, { encoding: 'base64', content: Buffer.from(text).toString('base64') });
const blob = (path, sha = 'a', mode = '100644') => ({ path, sha, mode, type: 'blob' });
const folder = (path) => ({ path, sha: 'd', mode: '040000', type: 'tree' });
const listing = (tree) => answer(200, { truncated: false, tree });
const row = (path, state) => `"${path}" | ${state} | decision: open (gw install lists the possible words)`;
const verdicts = ({ findings }) => findings.map(({ blocks, what }) => [blocks, what]);
const fields = ({ unreadable }) => unreadable.map(({ field }) => field);
const script = (test, verify) => ({ 'package.json': JSON.stringify({ scripts: { test, verify } }) });

function inspect(options = {}) {
  const { files = { 'package.json': PACKAGE }, kit = [blob('AGENTS.md')], routes = {}, wrap = (client) => client } = options;
  const { entries = Object.keys(files).map((path) => blob(path)) } = options;
  const contents = Object.entries(files).map(([path, text]) => [contentRoute(path), encoded(text)]);
  const client = createFixtureClient({ [TREE]: listing(entries), [CONTROL]: listing(kit), ...Object.fromEntries(contents), ...routes });
  return inspectTree({ read: readOnly(wrap(client)), target: 'octo/demo', config: { org: 'kit', controlRepo: 'control' }, repo: { default_branch: 'main' } });
}

async function assertVerdicts(cases) {
  for (const [files, expected] of cases) {
    const result = await inspect({ files });
    assert.deepEqual([verdicts(result), fields(result)], [expected, []], JSON.stringify(files));
  }
}

test('anything but a same-case folder on the way to a kit path is a collision', async () => {
  const kit = [blob(WORKFLOW)];
  const cases = [
    [[folder('.github'), blob('.github/workflows')], 'file where a folder is needed: ".github/workflows"', [WORKFLOW]],
    [[{ path: '.github', type: 'commit', sha: 'c', mode: '160000' }], 'file where a folder is needed: ".github"', [KIT_VERSION, WORKFLOW]],
    [[folder('.GitHub'), blob('.GitHub/x')], 'case-variant folder ".GitHub"', [KIT_VERSION, WORKFLOW]],
  ];
  for (const [entries, state, paths] of cases) {
    assert.deepEqual((await inspect({ files: {}, entries, kit })).decisions.rows, paths.map((path) => row(path, state)));
  }
  const tools = await inspect({ files: {}, entries: [blob('tools')], kit: [blob('Tools/a')] });
  assert.deepEqual(tools.decisions.rows, [row('Tools/a', 'file where a folder is needed: "tools"')]);
  assert.deepEqual((await inspect({ files: {}, entries: [blob('workflows')], kit })).decisions.rows, []);
});

test('collisions: each colliding path has one open row, and control-only or identical paths have none', async () => {
  const rowless = ['docs/guide.md', 'scripts/owner/a', 'scripts/groundwork/a', 'admin-ops/a', '.claude/skills/groundwork-setup/a',
    '.github/workflows/reusable-x.yml', '.github/workflows/admin-run.yml', '.github/dependabot.yml'];
  const kit = ['AGENTS.md', 'CLAUDE.md', 'LICENSE', 'scripts/groundwork/stubs/docs/README.md', 'scripts/verify', ...rowless].map((path) => blob(path));
  const assets = ['.github/CODEOWNERS', '.github/ISSUE_TEMPLATE.md', '.github/ISSUE_TEMPLATE/bug.md', '.github/PULL_REQUEST_TEMPLATE/a.md',
    '.github/dependabot.yaml', 'CODEOWNERS', 'docs/CODEOWNERS', 'release.config.js', 'sub/.releaserc'];
  const entries = [blob('AGENTS.md'), blob('claude.md'), folder('LICENSE'), blob('docs/README.md', 'b'), blob('scripts/verify', 'a', '120000'),
    ...[...assets, ...rowless, 'sub/package.json'].map((path) => blob(path))];
  const { decisions } = await inspect({ files: { 'scripts/verify': 'exit 0' }, entries, kit });
  const existing = (path) => row(path, 'existing asset');
  assert.deepEqual(decisions, { complete: true, rows: [
    ...assets.slice(0, 5).map(existing), row('CLAUDE.md', 'case-variant file "claude.md"'), existing('CODEOWNERS'),
    row('LICENSE', 'directory where a file is needed'), existing('docs/CODEOWNERS'), row('docs/README.md', 'differs'), existing('release.config.js'),
    row('scripts/verify', 'symlink where a file is needed'), existing('sub/.releaserc'),
  ] });
});

test('collisionsOf gives the paths and states behind the rows', () => {
  const entries = [blob('agents.md'), blob('LICENSE'), blob('.releaserc'), blob('sub/.releaserc')];
  assert.deepEqual(collisionsOf([blob('AGENTS.md'), blob('LICENSE', 'b')], entries), [{ path: 'AGENTS.md', state: 'case-variant file "agents.md"' },
    { path: 'LICENSE', state: 'differs' }, { path: '.releaserc', state: 'existing asset' }]);
});

test('paths that setup writes count, and a stub replaces the control copy', async () => {
  const stubs = ['README.md', 'verify', 'verify.cmd', 'docs/README.md', 'deploy/smoke', 'setup/epic.md'];
  const kit = [blob('README.md', 'control'), blob('scripts/verify', 'control'), blob('version.txt'),
    ...stubs.map((name) => blob(`scripts/groundwork/stubs/${name}`))];
  const identical = ['README.md', 'scripts/verify', 'setup/epic.md'];
  const differing = ['docs/README.md', 'scripts/stubs/deploy/smoke', 'scripts/verify.cmd', KIT_VERSION, '.release-please-manifest.json', 'CHANGELOG.md',
    'version.txt'];
  const entries = [...identical.map((path) => blob(path)), ...differing.map((path) => blob(path, 'b'))];
  const { decisions } = await inspect({ files: { 'scripts/verify': 'exit 0' }, entries, kit });
  assert.deepEqual(decisions.rows, differing.map((path) => row(path, 'differs')).sort());
});

test('an identical file has no row, a case variant beside it does, and another file mode is not identical', async () => {
  const entries = [blob('AGENTS.md', 'a', '100755'), blob('agents.md'), folder('.github'), folder('.GitHub'), blob(WORKFLOW)];
  const { decisions } = await inspect({ files: {}, entries, kit: [blob('AGENTS.md'), blob(WORKFLOW)] });
  const variant = (path) => row(path, 'case-variant folder ".GitHub"');
  assert.deepEqual(decisions.rows, [variant(KIT_VERSION), variant(WORKFLOW),
    row('AGENTS.md', 'case-variant file "agents.md"'), row('AGENTS.md', 'differs')]);
});

test('release configuration files and direct-push tools in package.json block', async () => {
  for (const tool of ['semantic-release', 'standard-version']) {
    const files = { 'package.json': `{"scripts":{"test":"node --test","release":"${tool}"}}`, '.releaserc.json': '{}' };
    assert.deepEqual(verdicts(await inspect({ files })), [[true, 'direct-push release configuration ".releaserc.json"'], TOOL]);
  }
  const configs = ['.versionrc', 'app/.versionrc.json', '.release-it.json'];
  const ignored = ['src/release.config.js', 'docs/.releaserc', 'docs/package.json', 'node_modules/a/.releaserc', 'node_modules/a/package.json'];
  const paths = ['package.json', 'app/package.json', ...configs, ...ignored];
  const result = await inspect({ files: { 'package.json': PACKAGE }, entries: paths.map((path) => blob(path)) });
  assert.deepEqual(verdicts(result), configs.map((path) => [true, `direct-push release configuration "${path}"`]));
  assert.deepEqual(result.decisions.rows, configs.map((path) => row(path, 'existing asset')).sort());
  const withTest = (extra) => ({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' }, ...extra }) });
  await assertVerdicts([
    [withTest({ description: 'not using semantic-release' }), []], [withTest({ devDependencies: { '@semantic-release/git': '1' } }), [TOOL]],
    [withTest({ release: { plugins: ['@semantic-release/npm'] } }), [TOOL]],
    [withTest({ 'standard-version': {} }), [TOOL]], [withTest({ devDependencies: { 'commit-and-tag-version': '1' } }), [TOOL]],
    [withTest({ devDependencies: { 'release-it': '1' } }), [TOOL]], [withTest({ devDependencies: { 'release-items': '1' } }), []],
  ]);
  assert.deepEqual(verdicts(await inspect({ files: { 'package.json': '{ semantic-release' } })), [TOOL]);
});

test('workflows of its own leave the test command unread, and an unchanged kit workflow does not', async () => {
  const kit = [blob(WORKFLOW)];
  // No contents route exists for a workflow, so reading one would fail.
  for (const entry of [blob(WORKFLOW, 'b'), blob('.github/workflows/OTHER.YAML')]) {
    const result = await inspect({ files: {}, entries: [entry], kit });
    assert.deepEqual([result.findings, result.unreadable], [[], [OWN_WORKFLOWS]]);
  }
  for (const entries of [[blob(WORKFLOW)], [blob('docs/ci.yml')]]) {
    const result = await inspect({ files: {}, entries, kit });
    assert.deepEqual([verdicts(result), fields(result)], [[NO_TEST], []]);
  }
  const uncompared = await inspect({ files: {}, entries: [blob(WORKFLOW)], routes: { [CONTROL]: answer(403, { message: 'Forbidden' }) } });
  assert.deepEqual(fields(uncompared), ['test command', 'collisions']);
});

test('a proof, a stub or unreadable evidence is judged before the workflows', async () => {
  const cases = [[{ 'package.json': PACKAGE }, [], []], [{ 'scripts/verify': 'npm test' }, [], []], [{ 'scripts/verify': STUB_VERIFY }, [STUB], []],
    [{ 'package.json': '{' }, [], ['content of "package.json"']]];
  for (const [files, expected, unread] of cases) {
    const result = await inspect({ files, entries: [...Object.keys(files), WORKFLOW].map((path) => blob(path)) });
    assert.deepEqual([verdicts(result), fields(result)], [expected, unread], JSON.stringify(files));
  }
});

test('only a script or verify file with a test of its own proves a test command', async () => {
  await assertVerdicts([
    [script('echo "Error: no test specified" && exit 1'), [NO_TEST]],
    [script('   '), [NO_TEST]], [script(1), [NO_TEST]], [script('echo "no test specified; add one" && exit 1'), [NO_TEST]],
    [{ 'package.json': `\uFEFF${PACKAGE}` }, []],
    [{ 'scripts/verify': STUB_VERIFY }, [STUB]],
    [{ 'scripts/verify': STUB_VERIFY, ...script('sh scripts/verify') }, [STUB]],
    [script('.\\scripts\\verify.cmd'), [NO_TEST]],
    [{ 'scripts/verify': '' }, [NO_TEST]], [{ 'scripts/verify': '#!/bin/sh\r\n\r\n  # nothing yet\r\n' }, [NO_TEST]],
    [{ 'scripts/verify': '#!/bin/sh\nnode --test\n' }, []],
    [{}, [NO_TEST]], [script('npm run verify', 'npm run verify'), [NO_TEST]],
    ...['exit 0', 'true', ':', 'echo "no tests yet"', 'echo x && exit 1', 'npm run verify', 'yarn verify'].map((value) => [script(value), [NO_TEST]]),
    [script('pnpm run verify', 'jest'), []], [script('npm run verify', 'echo later'), [NO_TEST]], [script('echo go && node --test'), []],
    [{ 'scripts/verify': '#!/bin/sh\nset -eu\necho ok\nexit # later\n' }, [NO_TEST]], [{ 'scripts/verify': 'true\r\n:\r\n' }, [NO_TEST]],
  ]);
  assert.equal((await inspect({ files: {} })).findings[0].next, 'add scripts/verify or a package test script, then rerun Look');
});

test('unreadable or invalid test evidence is unreadable, never "no test command"', async () => {
  const forbidden = answer(403, { message: 'Forbidden' });
  const cases = [['scripts/verify', forbidden], ['package.json', answer(200, { encoding: 'none', content: '' })],
    ['package.json', encoded('{')]];
  for (const [path, route] of cases) {
    const result = await inspect({ files: { [path]: '' }, routes: { [contentRoute(path)]: route } });
    assert.deepEqual([fields(result), result.findings], [[`content of "${path}"`], []]);
  }
});

test('a denied, truncated or malformed tree is unreadable; an empty repository has nothing to compare', async () => {
  const incomparable = { rows: [], complete: false };
  const clean = { findings: [], unreadable: [], sections: [], decisions: { rows: [], complete: true } };
  assert.deepEqual(await inspect(), clean);
  const malformed = [{ truncated: true, tree: [] }, { truncated: false }, { tree: [] }, ...[{}, null, { path: 'a', type: 'blob' }]
    .map((entry) => ({ truncated: false, tree: [entry] }))];
  for (const broken of [answer(403, { message: 'Forbidden' }), ...malformed.map((data) => answer(200, data))]) {
    const target = await inspect({ routes: { [TREE]: broken } });
    assert.deepEqual([fields(target), target.findings, target.decisions], [['collisions', 'release path', 'test command'], [], incomparable]);
    const control = await inspect({ routes: { [CONTROL]: broken } });
    assert.deepEqual([fields(control), control.findings, control.decisions], [['collisions'], [], incomparable]);
  }
  const bare = await inspect({ kit: [] });
  assert.deepEqual([fields(bare), bare.decisions], [['collisions'], incomparable]);
  assert.deepEqual(await inspect({ routes: { [TREE]: answer(409, { message: 'Git Repository is empty.' }) } }), clean);
});

test('a failed read is named by the field of its unreadable entry, content reads in file order', async () => {
  const broken = answer(500, { message: 'Server Error' });
  await assert.rejects(inspect({ routes: { [TREE]: broken } }), { field: 'file listing' });
  await assert.rejects(inspect({ routes: { [CONTROL]: broken } }), { field: 'collisions' });
  const paths = ['scripts/verify', 'package.json'];
  const files = Object.fromEntries(paths.map((path) => [path, '']));
  const routes = Object.fromEntries(paths.map((path) => [contentRoute(path), broken]));
  const wrap = (client) => ({ ...client, request: async (method, path, options) => {
    if (path.endsWith('/verify')) await setImmediate();
    return client.request(method, path, options);
  } });
  await assert.rejects(inspect({ files, routes, wrap }), { field: 'content of "scripts/verify"' });
});

test('no file content reaches the result', async () => {
  const marker = 'sk_live_made_up_value';
  const files = { 'package.json': `{"scripts":{"test":"${marker}","x":"semantic-release"}}`, 'scripts/verify': `# GROUNDWORK_STUB ${marker}` };
  assert.doesNotMatch(JSON.stringify(await inspect({ files })), new RegExp(marker));
});
