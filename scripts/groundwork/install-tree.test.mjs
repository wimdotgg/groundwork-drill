import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildBootstrapTree, contentPaths } from './bootstrap-tree.mjs';
import { collisionsOf } from '../look-tree.mjs';
import { BESIDE_ROOT, InstallPlanError, KEPT_FILES_PATH, installCollisions, planInstall } from './install-tree.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CONFIG = '.github/groundwork/config.json';
const SETTINGS = '.github/groundwork/settings.json';
const CODEOWNERS = '.github/CODEOWNERS';
const PR_METADATA = '.github/workflows/pr-metadata.yml';
const RETIRED = [PR_METADATA, '.github/workflows/protected-labels.yml', 'scripts/ci/fixtures/protected-labels.json',
  'scripts/ci/protected-labels.mjs', 'scripts/ci/protected-labels.test.mjs'];
const RELEASE = ['.github/workflows/release-please.yml', '.release-please-manifest.json', 'CHANGELOG.md',
  'release-please-config.json', 'version.txt'];
const ALWAYS_OUT = ['.gitattributes', 'LICENSE', ...RETIRED];

// The real kit, so a file that joins or leaves it meets these tests.
const release = execFileSync('git', ['ls-tree', '-r', '-z', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean)
  .map((line) => /^(?<mode>\d+) blob (?<sha>\w+)\t(?<path>.*)$/s.exec(line).groups);
const read = (path) => readFileSync(new URL(path, new URL('../../', import.meta.url)), 'utf8').replaceAll('\r\n', '\n');
const textsOf = (paths) => Object.fromEntries(paths.map((path) => [path, read(path)]));
const kit = buildBootstrapTree({ entries: release, contents: textsOf(contentPaths(release)),
  org: 'acme', controlRepo: 'groundwork', repo: 'shop', description: 'Shop', tag: 'v9.9.9', tagSha: 'ab12'.repeat(10) });
const kitTexts = textsOf([SETTINGS, CODEOWNERS, '.gitignore', 'AGENTS.md', 'CLAUDE.md']);
const kitEntry = (path) => kit.find((entry) => entry.path === path);

const blob = (path, mode = '100644') => ({ path, type: 'blob', mode, sha: 'f'.repeat(40) });
const folder = (path) => ({ path, type: 'tree', mode: '040000', sha: 'd'.repeat(40) });

function optionsOf({ entries = [], texts = {}, tags = [], labels = [], ...decisions } = {}) {
  const buffers = Object.fromEntries(Object.entries(texts).map(([path, text]) => [path, Buffer.from(text)]));
  return { kit, kitTexts, target: { entries, texts: buffers, tags, labels }, decisions: { files: {}, leaveOut: [], typeLabels: {}, ...decisions } };
}

const plan = (options) => planInstall(optionsOf(options));

const entryOf = ({ entries }, path) => entries.find((entry) => entry.path === path);
const paths = ({ entries }) => entries.map(({ path }) => path);

function problemsOf(options) {
  let refusal;
  assert.throws(() => plan(options), (error) => {
    refusal = error;
    return error instanceof InstallPlanError;
  });
  return refusal.problems;
}

function assertProblems(options, patterns) {
  const problems = problemsOf(options);
  assert.equal(problems.length, patterns.length, problems.join('\n'));
  patterns.forEach((pattern, index) => assert.match(problems[index], pattern));
}

test('AC1 missing, unknown and superfluous rows refuse together, with path and allowed words', () => {
  const entries = [blob('AGENTS.md'), blob('.gitattributes'), blob('SECURITY.md'), blob('release.config.js'), blob('mine.txt')];
  const files = { 'AGENTS.md': 'replace', '.gitattributes': 'merge', 'release.config.js': 'add-beside', 'mine.txt': 'keep' };
  assertProblems({ entries, files, leaveOut: ['nope.txt', CONFIG], typeLabels: { ghost: 'Bug' } }, [
    /^"nope\.txt".*not a kit file/, /^".github\/groundwork\/config\.json".*cannot be left out/, /^label "ghost"/,
    /^"\.gitattributes".*"merge".*use keep or add-beside$/, /^"AGENTS\.md".*"replace".*use keep, merge or add-beside$/,
    /^"SECURITY\.md".*no decision.*use keep or add-beside$/, /^"release\.config\.js".*"add-beside".*use keep$/, /^"mine\.txt".*no collision.*remove the row$/,
  ]);
});

test('AC1 an installed project refuses, whatever the case of the path', () => {
  for (const name of ['kit-version.txt', 'config.json', 'adoption.json', 'Kept-Files.json']) {
    assertProblems({ entries: [blob(`.GitHub/groundwork/${name}`)] }, [/already installed/]);
  }
});

test('AC2 keep gives no entry for a file, symlink, directory or case variant', () => {
  const entries = [blob('CLAUDE.md', '120000'), folder('AGENTS.md'), blob('security.md'), blob('.gitignore'), blob('release.config.js')];
  const files = { 'CLAUDE.md': 'keep', 'AGENTS.md': 'keep', 'SECURITY.md': 'keep', '.gitignore': 'keep', 'release.config.js': 'keep' };
  const result = plan({ entries, files });
  assert.deepEqual(paths(result).filter((path) => Object.hasOwn(files, path)), []);
  assert.deepEqual(result.table.map(({ path, decision, result: outcome }) => [path, decision, outcome]),
    Object.keys(files).sort().map((path) => [path, 'keep', 'theirs stays unchanged']));
  assert.equal(result.table.find(({ path }) => path === 'CLAUDE.md').state, 'symlink where a file is needed');
  assert.ok(Object.keys(files).every((path) => result.kept.includes(path)));
});

test('AC2 a folder of theirs in the way of config.json refuses instead of installing without it', () => {
  const entries = [folder('.GitHub')];
  const files = Object.fromEntries(kit.filter(({ path }) => path.startsWith('.github/')).map(({ path }) => [path, 'keep']));
  assertProblems({ entries, files }, [/config\.json".*rename or move/, /kit-version\.txt".*rename or move/]);
});

test('AC2 add-beside gives our file under the beside folder and refuses a taken place', () => {
  const options = { entries: [blob('scripts/verify')], files: { 'scripts/verify': 'add-beside', 'scripts/verify.cmd': 'keep' } };
  const result = plan(options);
  assert.deepEqual(entryOf(result, `${BESIDE_ROOT}scripts/verify`), { ...kitEntry('scripts/verify'), path: `${BESIDE_ROOT}scripts/verify` });
  assert.equal(entryOf(result, 'scripts/verify'), undefined);
  for (const taken of [blob('.groundwork/groundwork/Scripts/VERIFY'), blob('.groundwork'), blob('.groundwork/groundwork', '120000')]) {
    assertProblems({ ...options, entries: [...options.entries, taken] }, [/^"scripts\/verify".*is taken.*use keep$/]);
  }
});

test('#558 AC1 merge changes only their entry, keeps its mode and leaves the path out of the kept list', () => {
  const [begin, end] = ['<!-- groundwork:begin -->\n', '<!-- groundwork:end -->\n'];
  const ours = (path) => kitEntry(path).content ?? kitTexts[path];
  for (const [path, text, wanted] of [
    ['.gitignore', 'a/\r\n!b é', `${ours('.gitignore')}a/\r\n!b é`],
    [CODEOWNERS, '* @other', `${ours(CODEOWNERS)}* @other`],
    ['AGENTS.md', '\uFEFF# Mine\r\n', `\uFEFF# Mine\r\n${begin}${ours('AGENTS.md')}${end}`],
    ['CLAUDE.md', 'mine', `mine\n${begin}${ours('CLAUDE.md')}${end}`],
  ]) {
    const merged = (theirs) => plan({ entries: [blob(path, '100755')], texts: { [path]: theirs }, files: { [path]: 'merge' } });
    const first = merged(text);
    assert.deepEqual(entryOf(first, path), { path, mode: '100755', content: wanted });
    assert.ok(!first.kept.includes(path));
    const second = merged(wanted);
    assert.equal(entryOf(second, path), undefined);
    assert.ok(!second.kept.includes(path));
    assert.match(second.table[0].result, /already holds/);
  }
});

test('#558 AC1 merge refuses other files, links, folders, a missing or broken text, and names the words that remain', () => {
  const refuse = (entries, texts, pattern) => assertProblems({ entries, texts, files: { [entries[0].path]: 'merge' } }, [pattern]);
  refuse([blob('SECURITY.md')], { 'SECURITY.md': '' }, /"merge" is not possible; use keep or add-beside$/);
  refuse([blob('AGENTS.md', '120000')], { 'AGENTS.md': '' }, /symlink.*use keep or add-beside$/);
  refuse([folder('AGENTS.md')], {}, /directory.*use keep or add-beside$/);
  refuse([{ ...blob('AGENTS.md', '160000'), type: 'commit' }], {}, /use keep or add-beside$/);
  refuse([blob('AGENTS.md'), blob('agents.md')], { 'AGENTS.md': '' }, /case-variant.*use keep or add-beside$/);
  refuse([blob('AGENTS.md')], {}, /was not read; use keep or add-beside$/);
  refuse([blob('AGENTS.md')], { 'AGENTS.md': [0x61, 0xff] }, /not UTF-8; use keep or add-beside$/);
  assertProblems({ entries: [blob('AGENTS.md'), blob('.groundwork')], files: { 'AGENTS.md': 'add-beside' } }, [/is taken; use keep or merge$/]);
  const sameJob = { entries: [blob('CODEOWNERS')], texts: { [CODEOWNERS]: '' }, files: { CODEOWNERS: 'keep', [CODEOWNERS]: 'merge' } };
  assertProblems(sameJob, [/same job.*"merge" is not possible; use keep or add-beside$/]);
});

test('#558 AC3 installCollisions lists every path to decide with its valid words, as the plan asks for them', () => {
  const entries = [blob('AGENTS.md'), blob('CODEOWNERS'), blob(SETTINGS), blob(CONFIG), blob('scripts/verify'), blob('version.txt')];
  const beside = ['keep', 'add-beside'];
  assert.deepEqual(installCollisions(optionsOf({ entries })).map(({ path, allowed }) => [path, allowed]), [
    [CODEOWNERS, beside], [CONFIG, []], [SETTINGS, beside], ['AGENTS.md', ['keep', 'merge', 'add-beside']],
    ['CODEOWNERS', ['keep']], ['scripts/verify', beside], ['scripts/verify.cmd', beside], ['version.txt', ['keep']],
  ]);
  const options = optionsOf({ entries: entries.filter(({ path }) => path !== CONFIG) });
  const collisions = installCollisions(options);
  const files = Object.fromEntries(collisions.map(({ path }) => [path, 'keep']));
  const { table } = planInstall({ ...options, decisions: { ...options.decisions, files } });
  assert.deepEqual(table.map(({ path, state }) => [path, state]), collisions.map(({ path, state }) => [path, state]));
});

test('AC3 an empty project gets every kit file but the retired ones, LICENSE and .gitattributes, and settings without the event policy', () => {
  const result = plan();
  const wanted = kit.map(({ path }) => path).filter((path) => !ALWAYS_OUT.includes(path));
  assert.deepEqual(paths(result), [...wanted, KEPT_FILES_PATH].sort());
  for (const name of ['pr-metadata', 'pr-size', 'test-integrity']) assert.ok(entryOf(result, `scripts/ci/${name}.mjs`));
  assert.deepEqual(result.leftOut.map(({ path }) => path), [...ALWAYS_OUT, SETTINGS].sort());
  const expected = JSON.parse(kitTexts[SETTINGS]);
  delete expected.actions.eventPolicies;
  assert.deepEqual(JSON.parse(entryOf(result, SETTINGS).content), expected);
  assert.ok(!result.kept.includes(SETTINGS));
});

test('AC3 a readme, a release file or a v tag leaves out only that group, and says what is missed', () => {
  const all = paths(plan());
  const missing = (options) => {
    const result = plan(options);
    assert.deepEqual(all.filter((path) => !paths(result).includes(path) && !result.leftOut.some((row) => row.path === path)), []);
    return result.leftOut.filter(({ path }) => all.includes(path) && path !== SETTINGS);
  };
  const readmes = ['Readme.rst', '.github/readme'].map((name) => missing({ entries: [blob(name)] }).map(({ path }) => path));
  assert.deepEqual(readmes, Array(2).fill(['README.md']));
  assert.ok(plan({ entries: [blob('docs/README.txt')], files: { 'docs/README.md': 'keep' } }).leftOut.some(({ path }) => path === 'README.md'));
  for (const options of [{ tags: ['v0.4.0'] }, { entries: [blob('.github/workflows/Release-Please.YAML')] },
    { entries: [blob('version.txt')], files: { 'version.txt': 'keep' } }]) {
    const rows = missing(options);
    assert.deepEqual(rows.map(({ path }) => path), RELEASE);
    for (const { reason } of rows) assert.match(reason, /no release pull requests, version file or changelog.*own release process stays/);
  }
  assert.deepEqual(missing({ tags: ['1.0'], entries: [blob('docs/version.txt')] }), []);
  const folders = plan({ entries: [folder('README.md'), folder('version.txt')], files: { 'README.md': 'add-beside', 'version.txt': 'keep' } });
  assert.ok(!folders.leftOut.some(({ path }) => ['README.md', ...RELEASE].includes(path)));
  assertProblems({ entries: [blob('version.txt')], files: { 'version.txt': 'add-beside' } }, [/use keep$/]);
});

test('AC3 a pr-metadata.yml of theirs is kept without a row, and an identical file gets no entry', () => {
  const result = plan({ entries: [blob(PR_METADATA), { ...kitEntry('SECURITY.md'), type: 'blob' }] });
  assert.deepEqual(result.table.map(({ path, decision }) => [path, decision]), [[PR_METADATA, 'keep']]);
  assert.ok(result.kept.includes(PR_METADATA));
  assert.equal(entryOf(result, 'SECURITY.md'), undefined);
  assert.deepEqual(plan({ entries: [{ ...blob('CHANGELOG.md'), sha: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' }] }).table, []);
});

test('AC3 .gitattributes is never added, and theirs is an ordinary collision', () => {
  assert.match(plan().leftOut.find(({ path }) => path === '.gitattributes').reason, /line endings/);
  const beside = plan({ entries: [blob('.gitattributes')], files: { '.gitattributes': 'add-beside' } });
  assert.ok(entryOf(beside, `${BESIDE_ROOT}.gitattributes`));
  assert.ok(![...paths(beside), ...beside.leftOut.map(({ path }) => path)].includes('.gitattributes'));
});

test('AC3 a file of theirs that does the job of ours from another place is a collision, unless they also have ours', () => {
  const [template, one] = ['.github/pull_request_template.md', 'GitHub reads only one'];
  const cases = [
    [CODEOWNERS, one, ['CODEOWNERS', 'Docs/codeowners']], ['.github/dependabot.yml', one, ['.github/Dependabot.yaml']],
    [template, one, ['PULL_REQUEST_TEMPLATE.md', 'docs/pull_request_template.txt', '.github/pull_request_template', 'pull_request_template.markdown']],
    [template, 'GitHub offers both', ['PULL_REQUEST_TEMPLATE/a.md', 'docs/pull_request_template/a.md', '.github/PULL_REQUEST_TEMPLATE/a.md']],
    ['.github/ISSUE_TEMPLATE/config.yml', one, ['.github/ISSUE_TEMPLATE/config.yaml']],
    ['SECURITY.md', one, ['.github/SECURITY.md', 'docs/security.md']], ['.github/workflows/ci.yml', 'GitHub runs both', ['.github/workflows/CI.yaml']]];
  for (const [ours, note, place] of cases.flatMap(([path, text, places]) => places.map((name) => [path, text, name]))) {
    const asset = collisionsOf([], [blob(place)]).length > 0 ? { [place]: 'keep' } : {};
    const problem = `"${ours}": theirs in "${place}" does the same job, and ${note}, and has no decision; use keep or add-beside`;
    assert.deepEqual(problemsOf({ entries: [blob(place)], files: asset }), [problem]);
    const [kept, beside] = ['keep', 'add-beside'].map((word) => plan({ entries: [blob(place)], files: { ...asset, [ours]: word } }));
    assert.ok(kept.kept.includes(ours) && !entryOf(kept, ours) && !entryOf(kept, `${BESIDE_ROOT}${ours}`));
    assert.ok(entryOf(beside, `${BESIDE_ROOT}${ours}`) && !entryOf(beside, ours));
    const both = plan({ entries: [blob(place), blob(ours)], files: { ...asset, [ours]: 'keep' } });
    assert.equal(both.table.find(({ path }) => path === ours).state, 'differs');
  }
  const uncontested = [{ ...kitEntry('SECURITY.md'), type: 'blob' }, blob('docs/SECURITY.md'), blob('.github/workflows/protected-labels.yaml')];
  assert.deepEqual(plan({ entries: uncontested }).table, []);
  const leftOut = plan({ entries: [blob('docs/SECURITY.md')], files: { 'SECURITY.md': 'keep' }, leaveOut: ['SECURITY.md'] });
  assert.equal(entryOf(leftOut, 'SECURITY.md'), undefined);
});

test('our PR template is a kit file of its own, equal to the one GitHub offers', () => {
  const [github, ours] = ['.github/pull_request_template.md', '.github/groundwork/templates/pull-request.md'];
  const bytes = (path) => readFileSync(new URL(path, new URL('../../', import.meta.url)));
  assert.deepEqual(bytes(ours), bytes(github), `${ours} is the source: copy it over ${github}`);
  const result = plan({ entries: [blob(github)], files: { [github]: 'keep' } });
  assert.ok(result.kept.includes(github) && entryOf(result, ours));
});

test('#558 AC3 a file of theirs with our name and another extension is a collision, once, unless they also have ours', () => {
  const rowsOf = (...places) => installCollisions(optionsOf({ entries: places.map((place) => blob(place)) }))
    .filter(({ state }) => state !== 'existing asset').map(({ path, state, allowed }) => [path, state, allowed]);
  const row = (ours, theirs) => [ours, `theirs in "${theirs}" has the same name apart from the extension`, ['keep', 'add-beside']];
  const [bug, bugMarkdown] = ['.github/ISSUE_TEMPLATE/bug.yml', '.github/issue_template/Bug.md'];
  assert.deepEqual(rowsOf(bugMarkdown), [row(bug, bugMarkdown)]);
  assert.deepEqual(rowsOf('scripts/verify.sh'), ['scripts/verify', 'scripts/verify.cmd'].map((path) => row(path, 'scripts/verify.sh')));
  assert.deepEqual(rowsOf('AGENTS.txt'), [row('AGENTS.md', 'AGENTS.txt')]);
  assert.deepEqual(rowsOf('scripts/verify.cmd'), [row('scripts/verify', 'scripts/verify.cmd'), ['scripts/verify.cmd', 'differs', ['keep', 'add-beside']]]);
  assert.deepEqual(rowsOf(bugMarkdown, bug).map(([path, state]) => [path, state]), [[bug, 'differs']]);
  assert.match(rowsOf('.github/workflows/ci.yaml').map(([, state]) => state).join(), /^theirs in "[^"]*" does the same job, and GitHub runs both$/);
  assert.deepEqual(rowsOf('LICENSE.md', 'readme.rst', '.eslintrc.json', '.github/workflows/pr-metadata.json'), []);
});

test('AC4 config.json has none of our own keys, and type labels must exist exactly, one per type', () => {
  const own = JSON.parse(entryOf(plan(), CONFIG).content);
  for (const key of ['issueTypeLabels', 'legacyEpics', 'checks']) assert.ok(!Object.hasOwn(own, key));
  const labels = ['kind:bug', 'type:maintenance', 'defect'];
  const typeLabels = { 'type:maintenance': 'Chore', 'kind:bug': 'Bug' };
  assert.deepEqual(JSON.parse(entryOf(plan({ labels, typeLabels }), CONFIG).content), { ...own, issueTypeLabels: typeLabels });
  assertProblems({ labels, typeLabels: { 'Kind:bug': 'Bug', defect: 'Bug', 'type:maintenance': 'Task' } },
    [/"Kind:bug".*exact/, /"type:maintenance".*Epic, Feature, Bug, Chore or Spike/, /Bug.*"Kind:bug", "defect".*one label/]);
});

test('AC5 kept-files.json lists kept, left-out and beside paths sorted, in the same bytes for the same input', () => {
  const entries = [blob('scripts/verify'), blob('AGENTS.md'), blob('.gitignore')];
  const files = { 'scripts/verify': 'add-beside', 'scripts/verify.cmd': 'keep', 'AGENTS.md': 'keep', '.gitignore': 'keep' };
  const deploy = '.github/workflows/deploy.yml';
  const options = { entries, files, leaveOut: [deploy], labels: ['a', 'b'], typeLabels: { a: 'Bug', b: 'Chore' } };
  const result = plan(options);
  assert.deepEqual(result.kept, [...ALWAYS_OUT, deploy, '.gitignore', 'AGENTS.md', 'scripts/verify', 'scripts/verify.cmd'].sort());
  assert.equal(entryOf(result, KEPT_FILES_PATH).content, `${JSON.stringify({ schemaVersion: 1, kept: result.kept }, null, 2)}\n`);
  assert.equal(entryOf(result, deploy), undefined);
  const reversedFiles = Object.fromEntries(Object.entries(files).reverse());
  const reordered = { ...options, entries: entries.toReversed(), files: reversedFiles, typeLabels: { b: 'Chore', a: 'Bug' } };
  assert.equal(JSON.stringify(plan(reordered)), JSON.stringify(result));
});
