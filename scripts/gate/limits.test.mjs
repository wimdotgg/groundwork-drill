import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../lib/config.mjs';
import { evaluate as legacySize } from '../ci/pr-size.mjs';
import { evaluate as legacyIntegrity } from '../ci/test-integrity.mjs';
import { assertVoice } from './assert-voice.mjs';
import { NEW_HEAD_STEP, RERUN_STEP } from './guidance.mjs';
import { evaluateIntegrity, evaluateSize } from './limits.mjs';

const fixtures = JSON.parse(await readFile(new URL('../ci/fixtures/gate-limits.json', import.meta.url), 'utf8'));
const { prUrl, headSha, sizeFacts, integrityFacts } = fixtures;
const config = await loadConfig({ root: fileURLToPath(new URL('../lib/fixtures/config-root/', import.meta.url)) });

const ownerLine = (line) => `Or ask the owner to approve the current head in a new review with the line \`${line}\`. An edited review does not count.`;
const listing = (files) => ({ files, changedFiles: files.length });
const kindsAndSteps = (result) => result.failures.map((failure) => [failure.kind, failure.next]);

// One entry per malformed form; a sparse list and an array where text belongs are among them.
const NOT_TEXT = [undefined, null, '', ' ', '\u200b', 7, [headSha]];
const NOT_SHA = [...NOT_TEXT, 'garbage', headSha.slice(1)];
const NOT_LIST = [null, 'a', new Array(1), [null], [[]]];
const NOT_COUNT = [undefined, NaN, '900', -1, 450.5];

const GUARDED = [
  { name: 'size', evaluate: evaluateSize, legacy: legacySize, facts: sizeFacts, items: fixtures.sizeItems },
  { name: 'integrity', evaluate: evaluateIntegrity, legacy: legacyIntegrity, facts: integrityFacts, items: fixtures.integrityItems },
];

for (const { name, evaluate, legacy, facts, items } of GUARDED) {
  const recorded = { ...fixtures.exception, items };
  const judge = (exception, judged = facts) => evaluate(judged, config, { exception, prUrl });

  test(`${name}: the adapter leaves the legacy result unchanged`, () => {
    const judged = structuredClone(facts);
    const before = legacy(judged, config);
    judge(null, judged);
    assert.deepEqual(legacy(judged, config), before);
    assert.deepEqual(judged, facts);
    assert.equal(before.conclusion, 'pass');
    assert.ok(before.warnings.length > 0);
  });

  test(`${name}: the owner label alone does not pass, whatever its letter case`, () => {
    for (const validLabels of [facts.validLabels, facts.validLabels.map((label) => label.toUpperCase())]) {
      const result = judge(null, { ...facts, validLabels });
      assert.equal(result.conclusion, 'fail');
      assert.ok(result.failures.every((failure) => failure.kind === name && failure.item === prUrl && failure.next));
      result.failures.forEach(assertVoice);
    }
  });

  test(`${name}: an exact current-head owner exception passes with a warning`, () => {
    const result = judge(recorded);
    assert.equal(result.conclusion, 'pass');
    assert.ok(result.warnings.every((warning) => warning.startsWith(`Owner ${name} exception applied`)));
    assert.ok(result.warnings.length > 0);
  });

  test(`${name}: a stale, foreign or inexact exception fails`, () => {
    for (const change of [...fixtures.rejectedExceptions, { items: items.map(Object) }]) {
      assert.equal(judge({ ...recorded, ...change }).conclusion, 'fail', JSON.stringify(change));
    }
    assert.equal(judge(recorded, { ...facts, pr: null }).conclusion, 'fail');
    assert.equal(judge({ ...recorded, prNumber: undefined }, { ...facts, pr: { headSha } }).conclusion, 'fail');
    const oneLogin = { ...config, accounts: { ...config.accounts, agent: config.accounts.owner } };
    assert.equal(evaluate(facts, oneLogin, { exception: recorded, prUrl }).conclusion, 'fail');
  });

  test(`${name}: unread files or another event fail, and only merge_group skips`, () => {
    const [file] = facts.files;
    const fields = [['filename', NOT_TEXT], ['status', [...NOT_TEXT, 'gone', 'renamed']], ['additions', NOT_COUNT], ['deletions', NOT_COUNT], ['previousFilename', [undefined, '', 7, 'src/old.js']], ['patch', [undefined, 7]]];
    const pairs = [{ kind: 'landing', contractErrors: 'none', sync: null }, { kind: 'sync', contractErrors: [], sync: { conflicted: null, changed: [] } },
      { kind: 'sync', contractErrors: [], sync: { conflicted: [], changed: [{ path: 'a.js', lines: NaN }] } },
      ...NOT_TEXT.map((path) => ({ kind: 'sync', contractErrors: [], sync: { conflicted: [], changed: [{ path, lines: 1 }] } })), '', 0, false];
    const unread = [
      ...[undefined, 'workflow_run', 'pull_request_target', 'garbage'].map((eventName) => ({ eventName })),
      ...NOT_SHA.map((head) => ({ pr: { number: 7, headSha: head } })), { pr: null },
      ...[...NOT_LIST, []].map((files) => ({ files, changedFiles: files?.length })),
      ...[{ kind: 'landing', contractErrors: [], sync: null }, { kind: 'sync', contractErrors: [], sync: null }, { kind: 'sync', contractErrors: ['no plan'], sync: { conflicted: [], changed: [] } }, { kind: 'landing', contractErrors: [], sync: { conflicted: [], changed: [] } }]
        .map((pair) => ({ ...listing([]), pair })),
      ...fields.flatMap(([key, values]) => values.map((value) => listing([{ ...file, [key]: value }]))),
      ...pairs.map((pair) => ({ pair })), { author: ['dependabot[bot]'] },
      ...[undefined, 'dependencies', {}, ...NOT_LIST, [new String('dependencies')]].map((validLabels) => ({ validLabels })),
    ];
    for (const change of unread) {
      assert.deepEqual(kindsAndSteps(judge(recorded, { ...facts, ...change })), [[`${name}-unread`, RERUN_STEP]], JSON.stringify(change));
    }
    assert.equal(judge(null, { ...facts, eventName: 'merge_group', pr: null }).conclusion, 'skip');
  });

  test(`${name}: a missing PR URL throws before any fact is judged`, () => {
    for (const url of [undefined, '', 'http://github.com/o/r/pull/7', `${prUrl}\n`]) {
      assert.throws(() => evaluate(null, config, { exception: null, prUrl: url }), { name: 'TypeError', message: `${evaluate.name} requires prUrl` });
    }
  });
}

test('size passes within the limit, excluded files aside', () => {
  const [first, , lockfile] = sizeFacts.files;
  const result = evaluateSize({ ...sizeFacts, ...listing([first, lockfile]) }, config, { exception: null, prUrl });
  assert.equal(result.conclusion, 'pass');
  assert.match(result.details, /^300 changed lines across 1 files/);
});

test('size failure names the counts and head an exception would record', () => {
  const [failure] = evaluateSize(sizeFacts, config, { exception: null, prUrl }).failures;
  assert.match(failure.what, /450 changed lines exceed the limit of 400/);
  assert.match(failure.why, /450\/2 \(lines\/files\) on head `6017cf795003aa9e9ad831adc5f0bb4fa71930f7`/);
  assert.ok(failure.next.startsWith('Split the PR') && failure.next.endsWith(ownerLine('size-exception: 450/2')), failure.next);
});

test('no exception lifts the sync cap', () => {
  const pair = { kind: 'sync', epic: 3, contractErrors: [], sync: { conflicted: [], changed: [{ path: 'a.js', lines: 450 }] } };
  const exception = { ...fixtures.exception, items: ['450/1'] };
  const result = evaluateSize({ ...sizeFacts, pair, ...listing([]) }, config, { exception, prUrl });
  assert.equal(result.conclusion, 'fail');
  assert.equal(result.failures[0].why, 'No exception lifts this size cap.');
  assert.doesNotMatch(result.failures[0].next, /ask the owner|exception:/i);
  assert.equal(evaluateIntegrity({ ...integrityFacts, pair, files: [] }, config, { exception: null, prUrl }).failures[0].kind, 'integrity-unread');
});

test('integrity exception must name every weakened file and no other', () => {
  const [first] = fixtures.integrityItems;
  for (const items of [[first], [...fixtures.integrityItems, 'src/c.js']]) {
    const result = evaluateIntegrity(integrityFacts, config, { exception: { ...fixtures.exception, items }, prUrl });
    assert.equal(result.conclusion, 'fail');
    assert.ok(result.failures.every((failure) => failure.why.includes('`scripts/a.test.mjs`, `src/b.js`')));
  }
});

test('integrity NEXT fits the violation', () => {
  const [deleted, suppressed] = evaluateIntegrity(integrityFacts, config, { exception: null, prUrl }).failures;
  assert.ok(deleted.next.startsWith('Restore the guarded test') && deleted.next.endsWith(ownerLine('integrity-exception: scripts/a.test.mjs')), deleted.next);
  assert.ok(suppressed.next.startsWith('Remove the added suppression') && suppressed.next.endsWith(ownerLine('integrity-exception: src/b.js')), suppressed.next);
  const omitted = { ...integrityFacts, ...listing([{ ...integrityFacts.files[2], patch: null }]) };
  const [failure] = evaluateIntegrity(omitted, config, { exception: null, prUrl }).failures;
  assert.equal(failure.next, `Split the change so that GitHub shows the patch. ${NEW_HEAD_STEP} ${ownerLine('integrity-exception: src/c.js')}`);
});

test('a renamed guarded file is recorded and shown with both paths', () => {
  const renamed = { ...integrityFacts.files[0], filename: 'src/a.js', previousFilename: 'scripts/a.test.mjs', status: 'renamed', deletions: 0 };
  const judge = (item) => evaluateIntegrity({ ...integrityFacts, ...listing([renamed]) }, config, { exception: { ...fixtures.exception, items: [item] }, prUrl });
  assert.ok(judge('src/a.js').failures[0].why.includes('`scripts/a.test.mjs -> src/a.js`'));
  assert.equal(judge('scripts/a.test.mjs -> src/a.js').conclusion, 'pass');
});

test('an exception line holds the whole item, or NEXT says why there is none', () => {
  const nextFor = (change) => judgeOne({ ...integrityFacts.files[0], ...change }).failures[0].next;
  const long = `scripts/${'a'.repeat(220)}.test.mjs`;
  assert.ok(nextFor({ filename: long }).endsWith(ownerLine(`integrity-exception: ${long}`)));
  assert.ok(nextFor({ status: 'renamed', previousFilename: long, filename: 'src/a.js' }).endsWith(ownerLine(`integrity-exception: ${long} -> src/a.js`)));
  for (const filename of ['`', '\n', '$', '|', '<', '\\'].map((character) => `scripts/a${character}b.test.mjs`)) assert.match(nextFor({ filename }), /^(?!.*Or ask the owner).*No integrity-exception line can be printed/);
});

test('deleted lines of a guarded file whose patch GitHub omitted cannot be verified', () => {
  const lost = { ...integrityFacts.files[0], status: 'modified', additions: 0, deletions: 9 };
  const judge = (file, exception = null) => evaluateIntegrity({ ...integrityFacts, ...listing([file]) }, config, { exception, prUrl });
  for (const patch of [null, '', ' ']) {
    for (const change of [{}, { filename: 'scripts/a:b.test.mjs' }, { filename: 'eslint.config.js' }, { status: 'renamed', previousFilename: 'scripts/b.test.mjs' }, { filename: 'src/a.js', additions: 1 }]) {
      const file = { ...lost, patch, ...change };
      const { failures } = judge(file);
      assert.equal(failures.length, 1, JSON.stringify(file));
      assert.equal(failures[0].what, `Test integrity: \`${file.filename}: patch omitted by GitHub, cannot verify (+${file.additions} -${file.deletions}).\`.`);
      assert.match(failures[0].next, /^Split the change so that GitHub shows the patch/);
    }
    assert.equal(judge({ ...lost, patch }, { ...fixtures.exception, items: [lost.filename] }).conclusion, 'pass');
    assert.equal(judge({ ...lost, patch, filename: 'src/a.js' }).conclusion, 'pass');
  }
  assert.equal(judge({ ...lost, patch: '-// a comment' }).conclusion, 'pass');
});

test('#575 AC1: a list that GitHub never completes asks for a smaller PR, not only for a re-run', () => {
  const unread = (changedFiles) => evaluateSize({ ...sizeFacts, changedFiles }, config, { exception: null, prUrl }).failures[0];
  assert.equal(unread(3000).next, RERUN_STEP);
  assert.match(unread(3001).next, /^Split the PR/);
});

test('a list of changed files that is not complete is unread, except for the size of a clean sync', () => {
  for (const { evaluate, facts } of GUARDED) {
    for (const changedFiles of [undefined, '3', 2, 4]) {
      const [failure] = evaluate({ ...facts, changedFiles }, config, { exception: null, prUrl }).failures;
      assert.match(failure.what, /list of changed files is incomplete/);
    }
  }
  const pair = { kind: 'sync', epic: 3, contractErrors: [], sync: { conflicted: [], changed: [] } };
  assert.equal(evaluateSize({ ...sizeFacts, pair, files: [], changedFiles: 900 }, config, { exception: null, prUrl }).conclusion, 'pass');
});

const silent = { filename: 'scripts/a.test.mjs', previousFilename: null, status: 'modified', additions: 0, deletions: 0, patch: null };
const judgeOne = (file, exception = null) => evaluateIntegrity({ ...integrityFacts, ...listing([file]) }, config, { exception, prUrl });

test('#572 AC4: a file without patch and counted lines cannot be verified, whatever its name', () => {
  const copied = { status: 'copied', previousFilename: silent.filename, filename: 'src/a.js' };
  const renamed = { status: 'renamed', previousFilename: 'scripts/b.test.mjs', contentUnchanged: 'true' };
  for (const change of [{}, { filename: 'scripts/a:b.test.mjs' }, { filename: 'eslint.config.js' }, { status: 'changed' }, { patch: ' ' }, copied, renamed,
    { filename: 'src/a.mjs' }, { filename: 'LICENSE' }, { filename: 'docs/png' }, { filename: 'src/a.mjs', status: 'added' }, { filename: 'img/a.png', status: 'renamed', previousFilename: 'src/a.mjs' }]) {
    const file = { ...silent, ...change };
    const item = file.previousFilename ? `${file.previousFilename} -> ${file.filename}` : file.filename;
    const [failure] = judgeOne(file).failures;
    assert.match(failure.what, /no diff and no counted lines, cannot verify/, JSON.stringify(file));
    assert.match(failure.next, /^Push the file as text that GitHub can diff/);
    assert.equal(judgeOne(file, { ...fixtures.exception, items: [item] }).conclusion, 'pass');
    assert.equal(judgeOne({ ...file, contentUnchanged: true }).conclusion, 'pass');
  }
  const binary = ['docs/logo.png', 'a.JPG', 'font.woff2', 'x.tar.gz', 'clip.mp4', 'paper.pdf'].flatMap((filename) => [{ filename }, { filename, status: 'added' }]);
  for (const change of [{ status: 'unchanged' }, ...binary, { filename: 'b.png', previousFilename: 'a.gif', status: 'renamed' }]) {
    assert.equal(judgeOne({ ...silent, ...change }).conclusion, 'pass', JSON.stringify(change));
  }
});

test('#572 AC4: an added file with content but no counted line is refused, however harmless it reads', () => {
  // As GitHub lists a new file with an early NUL byte (drill PR 79); the collector puts its content into the patch.
  const added = { ...silent, status: 'added', filename: 'docs/probe-392/source.mjs', patch: '@@ -0,0 +1,1 @@\n+// early \0 byte' };
  assert.match(judgeOne(added).failures[0].what, /no diff and no counted lines, cannot verify/);
  for (const change of [{ additions: 1 }, { patch: '@@ -0,0 +1,0 @@\n' }, { filename: 'a.png' }]) {
    assert.equal(judgeOne({ ...added, ...change }).conclusion, 'pass', JSON.stringify(change));
  }
});

test('Gate refuses a test file that one NUL byte made binary, emptied or not', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gate-nul-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' });
  const tracked = join(root, silent.filename);
  const original = "test('a', () => {});\n";
  git('init', '-q');
  await mkdir(join(root, 'scripts'));
  await writeFile(tracked, original);
  git('add', '-A');
  for (const content of ['\0', `${original}\0`]) {
    await writeFile(tracked, content);
    assert.equal(git('diff', '--numstat'), `-\t-\t${silent.filename}\n`);
    // "-" is no counted line and no patch.
    for (const filename of [silent.filename, 'src/a.mjs']) assert.equal(judgeOne({ ...silent, filename }).conclusion, 'fail');
  }
});
