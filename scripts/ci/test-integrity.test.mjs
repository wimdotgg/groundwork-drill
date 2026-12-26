import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { createFixtureClient } from '../lib/github.mjs';
import { loadConfig, repoRoot } from '../lib/config.mjs';
import { collect, evaluate } from './test-integrity.mjs';

const root = repoRoot(import.meta.url);
const configRoot = fileURLToPath(new URL('../lib/fixtures/config-root/', import.meta.url));
// Fixtures escape suppression tokens (- etc.) so the fixture file does not trip test-integrity on its own PRs.
const cases = JSON.parse(await readFile(new URL('./fixtures/test-integrity.json', import.meta.url), 'utf8'));
const config = await loadConfig({ root: configRoot });
const REPO = { owner: 'wimdotgg', repo: 'groundwork' };

async function factsFor(testCase) {
  if (testCase.facts) return testCase.facts;
  const client = testCase.routes ? createFixtureClient(testCase.routes) : undefined;
  const { eventName, payload, env } = testCase;
  return collect({ eventName, payload, env, repo: REPO, client, config, root });
}

for (const testCase of cases) {
  test(testCase.description, async () => {
    const result = evaluate(await factsFor(testCase), config);
    assert.equal(result.conclusion, testCase.expected.conclusion);
    for (const text of testCase.expected.errorsInclude) {
      assert.ok(result.errors.some((error) => error.includes(text)), `no error includes ${text}: ${result.errors.join(' | ')}`);
    }
    for (const text of testCase.expected.warningsInclude ?? []) {
      assert.ok(result.warnings.some((warning) => warning.includes(text)), `no warning includes ${text}: ${result.warnings.join(' | ')}`);
    }
    if (testCase.expected.conclusion !== 'fail') assert.deepEqual(result.errors, []);
    assert.deepEqual(result.actions, testCase.expected.actions);
  });
}

const TEST_FILE = 'scripts/a.test.mjs';
const skipKey = '\u0073kip';
const todoKey = '\u0074odo';

function evaluation(patch, filename = TEST_FILE, validLabels = []) {
  const file = { filename, previousFilename: null, status: 'modified', additions: 1, deletions: 1, patch, patchSource: 'github' };
  return evaluate({ eventName: 'pull_request', validLabels, files: [file] }, config);
}

function assertFilenameError(result, filename = TEST_FILE) {
  assert.equal(result.conclusion, 'fail');
  assert.ok(result.errors.some((error) => error.includes(filename)), result.errors.join(' | '));
}

test('string decoy does not replace a deleted test', () => assertFilenameError(evaluation("-test('critical', () => {});\n+const decoy = 'test(';")));

test('skip after timeout fails', () => {
  const result = evaluation(`+test('works', { timeout: 5000, ${skipKey}: true }, () => {});`);
  assertFilenameError(result);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /whatever its value; leave the key out/);
  assert.match(result.errors[0], /renamed; only the owner can grant an exception/);
});

for (const [label, line] of [
  ['double string', '+const decoy = "test(";' ],
  ['template string', '+const decoy = `test(`;' ],
  ['block comment', '+/* test( */' ],
  ['trailing line comment', '+const decoy = 1; // test(' ],
  ['description key string', '+const decoy = \'"description":\';' ],
  ['regex', '+const decoy = /test(/;' ],
]) {
  test(`AC2 ${label} decoy does not replace a deleted test`, () => assertFilenameError(evaluation(`-test('critical', () => {});\n${line}`)));
}

test('AC2 Python triple-quoted decoy does not replace a deleted test', () => assertFilenameError(evaluation("-def test_critical():\n+'''\n+def test_decoy():\n+'''", 'scripts/test_example.py'), 'scripts/test_example.py'));

for (const [label, opener] of [['block comment', '+/*'], ['template', '+const text = `']]) {
  test(`AC2 added ${label} opener turns an unchanged test into text`, () => assertFilenameError(evaluation(`${opener}\n test('critical', () => {});`)));
}

test('AC2 stray closer does not make an ambiguous decoy a replacement', () => assertFilenameError(evaluation("+test('decoy', () => {});\n */\n-test('critical', () => {});")));

test('AC2 dangling backtick does not make an ambiguous decoy a replacement', () => assertFilenameError(evaluation("+test('decoy', () => {});\n+`\n-test('critical', () => {});")));

test('AC2 masked string before a real declaration on the same line passes', () => {
  assert.equal(evaluation("-test('critical', run);\n+const text = 'test('; test('real', run);").conclusion, 'pass');
});

test('AC2 added closing position with its opener above the hunk fails', () => {
  assertFilenameError(evaluation(" test('before', run);\n+*/\n test('after', run);"));
});

test('AC2 JSON description replaced one for one passes', () => {
  assert.equal(evaluation('-{"description":"old"}\n+{"description":"new"}', 'scripts/fixtures/data.json').conclusion, 'pass');
});

test('AC2 JSON description replaced by a string holding the key fails', () => {
  assertFilenameError(evaluation('-{"description":"old"}\n+const text = \'"description":\';', 'scripts/fixtures/data.json'), 'scripts/fixtures/data.json');
});

for (const [label, line] of [
  ['comment with one backtick', '+// a lone ` in a comment'],
  ['string holding one backtick', "+const text = '`';"],
  ['replace call with a backtick regex', "+text.replace(/`/g, '');"],
]) {
  test(`AC2 ${label} below an unchanged test passes`, () => {
    assert.equal(evaluation(` test('unchanged', run);\n${line}`).conclusion, 'pass');
  });
}

for (const [label, line] of [
  ['regex after return', "+return /`/;"],
  ['regex class with slash and backtick', "+const pattern = /[/`]/;"],
]) {
  test(`AC2 ${label} below an unchanged test passes`, () => {
    assert.equal(evaluation(` test('unchanged', run);\n${line}`).conclusion, 'pass');
  });
}

for (const [label, patch] of [
  ['genuine replacement', "-test('before');\n+test('after');"],
  ['genuine replacement in an ambiguous hunk', "-test('before');\n+test('after');\n */"],
  ['move between hunks', "@@ -1 +0,0 @@\n-test('moved');\n@@ -0,0 +1 @@\n+test('moved');"],
  ['edit a string containing a declaration', "-const text = 'test(old';\n+const text = 'test(new';"],
]) {
  test(`AC2 ${label} passes`, () => assert.equal(evaluation(patch).conclusion, 'pass'));
}

for (const [label, patch] of [
  ['multiline object', `+test('x', {\n+ timeout: 1,\n+ ${skipKey}: true\n+});`],
  ['string reason', `+test('x', { ${todoKey}: 'later' });`],
  ['false value', `+test('x', { ${skipKey}: false });`],
  ['quoted key', `+test('x', { '${skipKey}': true });`],
  ['bracketed key', `+test('x', { ['${todoKey}']: true });`],
  ['key and colon on different lines', `+test('x', { ${skipKey} /* reason */\n+ : true });`],
]) {
  test(`AC3 ${label} fails`, () => assertFilenameError(evaluation(patch)));
}

test('AC3 skip and todo on one added line give one problem', () => {
  const result = evaluation(`+test('x', { ${skipKey}: true, ${todoKey}: false });`);
  assertFilenameError(result);
  assert.equal(result.errors.length, 1);
});

test('AC4 unguarded source with a non-first skip key passes', () => assert.equal(evaluation(`+const options = { timeout: 1, ${skipKey}: true };`, 'src/config.js').conclusion, 'pass'));

for (const [label, line] of [
  ['ternary', `+const value = condition ? ${skipKey} : fallback;`],
  ['comment', `+// { timeout: 1, ${skipKey}: true }`],
  ['string', `+const text = '{ timeout: 1, ${skipKey}: true }';`],
]) {
  test(`AC4 ${label} holding key text passes`, () => assert.equal(evaluation(line).conclusion, 'pass'));
}

test('AC4 integrity-exception turns the new failure into a warning', () => {
  const result = evaluation(`+test('x', { timeout: 1, ${skipKey}: true });`, TEST_FILE, ['integrity-exception']);
  assert.equal(result.conclusion, 'pass');
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /leave the key out/);
});

test('AC5 known limit: an empty replacement test passes', () => assert.equal(evaluation("-test('critical', () => assert.ok(run()));\n+test('critical', () => {});").conclusion, 'pass'));

for (const [label, patch] of [
  ['unterminated string', "+const text = 'abc;"],
  ['unterminated comment', '+/* test('],
  ['unterminated template', '+const text = `test('],
  ['unterminated regex', '+const pattern = /test('],
  ['lone backslash', '+const slash = \\'],
  ['empty patch', ''],
  ['header only', '@@ -1 +1 @@'],
]) {
  test(`hostile input: ${label} does not throw`, () => assert.doesNotThrow(() => evaluation(patch)));
}

test('repeated unterminated regex classes finish quickly', () => {
  const patch = `-test('critical', run);\n+const pattern = /${'[a]'.repeat(24)}\n test('unchanged', run);`;
  const start = performance.now();
  assertFilenameError(evaluation(patch));
  assert.ok(performance.now() - start < 1000);
});

for (const [label, patch, filename] of [
  ['JavaScript decoy', "-test('critical', run);\n+const d = 'test(\\\n+';", TEST_FILE],
  ['Python decoy', "-def test_critical():\n+x = '\\\n+def test_decoy():\\\n+'", 'scripts/test_a.py'],
  ['key after continuation', `+test('long \\\n+name', { timeout: 1, ${skipKey}: true }, run);`, TEST_FILE],
]) {
  test(`${label} across a line continuation fails`, () => assertFilenameError(evaluation(patch, filename), filename));
}

for (const operator of ['++', '--']) {
  test(`postfix ${operator} division does not hide a key`, () => {
    assertFilenameError(evaluation(`+test('a', { timeout: i${operator} / 2, ${skipKey}: true, n: 4 / 2 }, run);`));
  });
}

for (const [label, patch] of [
  ['one-line', ` text\n \`;\n+test('a', { timeout: 5, ${skipKey}: true }, run);`],
  ['multiline', ` text\n \`;\n test('a', {\n   timeout: 5,\n+  ${skipKey}: true,\n }, run);`],
]) {
  test(`${label} key after a template closer fails`, () => assertFilenameError(evaluation(patch)));
}

test('removed declaration behind a leading comment counts', () => assertFilenameError(evaluation("-/* smoke */ test('critical', run);\n+const d = 'test(';")));

test('removed declaration after an unmatched slash counts', () => assertFilenameError(evaluation(" const n = total\n-/ 2; test('critical', run);\n+/ 2;\n+const d = 'test(';")));

test('declaration moved after an unmatched slash passes', () => {
  assert.equal(evaluation(" const n = total\n-test('critical', run);\n+/ 2; test('critical', run);").conclusion, 'pass');
});

test('key after a closing tag fails', () => assertFilenameError(evaluation(`+test('x', { a: <b>1</b>, timeout: 1, ${skipKey}: true });`)));

for (const [label, declaration, patch, conclusion] of [
  ['rename', "\\btest\\(\\s*['\"]", "-test('works', run);\n+test('works well', run);", 'pass'],
  ['Ruby rename', "^\\s*it\\s+['\"]", '-  it "works" do\n+  it "works well" do', 'pass'],
  ['decoy', "\\btest\\(\\s*['\"]", "-test('works well', run);\n+const d = \"test('a b'\";", 'fail'],
]) {
  test(`project pattern with a quote: ${label} gives ${conclusion}`, () => {
    const file = { filename: TEST_FILE, previousFilename: null, status: 'modified', additions: 1, deletions: 1, patch, patchSource: 'github' };
    const projectConfig = { ...config, testIntegrity: { ...config.testIntegrity, testDeclarationPatterns: [declaration] } };
    assert.equal(evaluate({ eventName: 'pull_request', validLabels: [], files: [file] }, projectConfig).conclusion, conclusion);
  });
}

const GROWTH_LIMIT_MS = 60_000;
const REPEATS = 200_000; // linear work: about a two-hundredth of the limit; quadratic work: at least the limit
const EVALUATE_STDIN = `import { readFileSync } from 'node:fs';
const { evaluate } = await import(process.argv[1]);
const { facts, config } = JSON.parse(readFileSync(0, 'utf8'));
console.log(evaluate(facts, config).conclusion);`;

// A running regular expression blocks its own thread, so only another process can end it.
function assertFinishes(label, patch) {
  const file = { filename: TEST_FILE, previousFilename: null, status: 'modified', additions: 1, deletions: 1, patch, patchSource: 'github' };
  const facts = { eventName: 'pull_request', validLabels: [], files: [file] };
  const moduleUrl = new URL('./test-integrity.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', EVALUATE_STDIN, moduleUrl], {
    input: JSON.stringify({ facts, config }), encoding: 'utf8', timeout: GROWTH_LIMIT_MS, killSignal: 'SIGKILL',
  });
  assert.notEqual(child.error?.code, 'ETIMEDOUT', `${label}: not finished after ${GROWTH_LIMIT_MS} ms, so the work grows faster than the input`);
  assert.equal(child.stdout.trim(), 'pass', `${label}: ${child.error?.message ?? child.stderr}`);
}

for (const [label, patch] of [
  ['[/] after x = /', `+x = /${'[/]'.repeat(REPEATS)}\n test('unchanged', run);`],
  ['=/[', `+${'=/['.repeat(REPEATS)}\n test('unchanged', run);`],
  // Escaped quotes give a retry many places to start; plain letters give it one, and then no pattern is quadratic.
  ['unclosed quote', `+const value = '${"\\'".repeat(REPEATS)}`],
  ['unclosed template', `+const value = \`${'\\`'.repeat(REPEATS)}`],
  ['escaped quotes before a last backslash', `+'${"\\'".repeat(REPEATS)}\\`],
  ['escaped backticks before a last backslash', `+\`${'\\`'.repeat(REPEATS)}\\`],
  ['keys after leading spaces', `+${' '.repeat(REPEATS * 4)}${`a ${skipKey}:`.repeat(REPEATS)}`],
]) {
  test(`${label} masking stays below quadratic`, () => assertFinishes(label, patch));
}

const OMITTED = 'patch omitted by GitHub, cannot verify';

function omitted(overrides, validLabels = []) {
  const file = { filename: TEST_FILE, previousFilename: null, status: 'modified', additions: 0, deletions: 9, patch: null, patchSource: 'github', ...overrides };
  return evaluate({ eventName: 'pull_request', validLabels, files: [file] }, config);
}

for (const [label, overrides] of [
  ['modified test file -9', {}],
  ['modified threshold file -9', { filename: 'vitest.config.ts' }],
  ['renamed test to test with deletions', { filename: 'scripts/b.test.mjs', previousFilename: TEST_FILE, status: 'renamed' }],
  ['test file with one addition and many deletions', { additions: 1, deletions: 500 }],
  ['modified add-only file', { filename: 'src/a.mjs', additions: 9, deletions: 0 }],
]) {
  test(`omitted patch: ${label} fails`, () => {
    const result = omitted(overrides);
    assert.equal(result.conclusion, 'fail');
    assert.equal(result.errors.length, 1);
    assert.ok(result.errors[0].includes(OMITTED), result.errors[0]);
  });
}

test('omitted patch: message says what, why and next', () => {
  const [error] = omitted({ additions: 1 }).errors;
  assert.ok(error?.startsWith(`${TEST_FILE}: ${OMITTED} (+1 -9).`), error);
  assert.match(error, /file's change or the whole PR is too large, so the check cannot see which lines changed/);
  assert.match(error, /Split the change over smaller PRs until GitHub shows the diff, or ask the owner for the integrity-exception label/);
});

test('omitted patch: integrity-exception turns the deletions failure into a warning', () => {
  const result = omitted({}, ['integrity-exception']);
  assert.equal(result.conclusion, 'pass');
  assert.equal(result.warnings.length, 1);
  assert.ok(result.warnings[0].includes(OMITTED), result.warnings[0]);
});

for (const [label, overrides] of [
  ['pure rename test to test', { filename: 'scripts/b.test.mjs', previousFilename: TEST_FILE, status: 'renamed', deletions: 0 }],
  ['binary fixture with no line counts', { filename: 'scripts/fixtures/logo.png', deletions: 0 }],
  ['non-guarded file with deletions', { filename: 'src/a.mjs' }],
  ['added test file read from content', { status: 'added', additions: 1, deletions: 0, patch: "@@ -0,0 +1,1 @@\n+test('a', run);", patchSource: 'content' }],
]) {
  test(`omitted patch: ${label} passes`, () => assert.equal(omitted(overrides).conclusion, 'pass'));
}
