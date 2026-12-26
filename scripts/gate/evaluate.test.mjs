import assert from 'node:assert/strict';
import { test } from 'node:test';
import { combineResults, gateResult } from './evaluate.mjs';
import { failureFor } from './guidance.mjs';

const ITEM = 'https://github.com/wimdotgg/groundwork/pull/7';
const res = (over = {}) => ({ name: 'a', conclusion: 'pass', failures: [], warnings: [], details: '', ...over });

test('gateResult derives pass or fail from failures.length and rejects non-array inputs', () => {
  const f = failureFor('missing-result', { name: 'metadata', item: ITEM });
  assert.deepEqual(gateResult('metadata', { warnings: ['w'], details: 'ok' }), res({ name: 'metadata', warnings: ['w'], details: 'ok' }));
  assert.equal(gateResult('metadata', { failures: [f] }).conclusion, 'fail');
  assert.throws(() => gateResult('metadata', { failures: 'bad' }), TypeError);
  assert.throws(() => gateResult('metadata', { warnings: null }), TypeError);
});

test('combineResults requires a non-empty single-line item', () => {
  for (const item of [undefined, null, '', '   ', `${ITEM}\nEvil`]) {
    assert.throws(() => combineResults({ required: ['a'], results: [gateResult('a')], item }), TypeError);
  }
});

test('combineResults preserves failures/warnings, orders deterministically, and counts extras', () => {
  const f1 = failureFor('missing-result', { name: 'beta', item: ITEM });
  const f2 = failureFor('skipped-required', { name: 'extra', item: ITEM });
  const a = gateResult('alpha', { warnings: ['wa'], details: 'ok' });
  const b = gateResult('beta', { failures: [f1], warnings: ['wb'] });
  const z = res({ name: 'zebra', conclusion: 'skip', warnings: ['wz'], details: 's' });
  const x = gateResult('extra', { failures: [f2] });
  const first = combineResults({ required: ['beta', 'alpha'], results: [z, a, x, b], item: ITEM });
  const second = combineResults({ required: ['beta', 'alpha'], results: [b, x, z, a], item: ITEM });
  assert.deepEqual(first, second);
  assert.equal(first.conclusion, 'fail');
  assert.deepEqual(first.failures, [f1, f2]);
  assert.deepEqual(first.warnings, ['wb', 'wa', 'wz']);
  assert.match(first.details, /^beta: fail; alpha: pass \(ok\); extra: fail; zebra: skip/);
});

test('combineResults orders duplicates deterministically using all failures and warnings', () => {
  const f1 = failureFor('malformed-result', { name: 'a', detail: 'same', item: ITEM });
  const f2 = failureFor('missing-result', { name: 'x', item: ITEM });
  const f3 = failureFor('duplicate-result', { name: 'y', item: ITEM });
  const dupOne = gateResult('a', { failures: [f1, f2], warnings: ['w1', 'w2'], details: 'same' });
  const dupTwo = gateResult('a', { failures: [f1, f3], warnings: ['w1', 'w3'], details: 'same' });
  const left = combineResults({ required: ['a'], results: [dupOne, dupTwo], item: ITEM });
  const right = combineResults({ required: ['a'], results: [dupTwo, dupOne], item: ITEM });
  assert.deepEqual(left, right);
  assert.equal(left.failures[0].kind, 'duplicate-result');
  assert.deepEqual(left.warnings, ['w1', 'w3', 'w1', 'w2']);
});

test('combineResults orders unnamed entries and close duplicates independently of input order', () => {
  for (const name of ['', 'a']) {
    const [one, two] = ['1', '2'].map((n) => res({ name, warnings: ['w', n] }));
    const run = (results) => combineResults({ required: ['a'], results, item: ITEM });
    assert.deepEqual(run([one, two]), run([two, one]));
    assert.deepEqual(run([two, one]).warnings, ['w', '1', 'w', '2']);
    const [text, object] = ['object', {}].map((what) => res({ name, conclusion: 'fail', failures: [{ kind: 'k', what, why: 'w', next: 'n', item: ITEM }] }));
    assert.deepEqual(run([text, object]), run([object, text]));
  }
});

test('combineResults keeps valid payloads from named and unnamed malformed results', () => {
  const fNamed = failureFor('missing-result', { name: 'x', item: ITEM });
  const fUnnamed = failureFor('skipped-required', { name: 'y', item: ITEM });
  const out = combineResults({
    required: ['a'],
    results: [res({ failures: [fNamed], warnings: ['w-named'] }), res({ name: '', conclusion: 'fail', failures: [fUnnamed], warnings: ['w-unnamed'] })],
    item: ITEM,
  });
  assert.equal(out.conclusion, 'fail');
  assert.ok(out.failures.includes(fNamed) && out.failures.includes(fUnnamed));
  assert.equal(out.failures.filter((entry) => entry.kind === 'malformed-result').length, 2);
  assert.deepEqual(out.warnings, ['w-named', 'w-unnamed']);
});

test('combineResults fails closed on empty/malformed required, missing, pending, required skip, and malformed results', () => {
  const f = failureFor('missing-result', { name: 'checks', item: ITEM });
  const sparse = [];
  sparse[1] = f;
  for (const [required, results, kind] of [
    [[], [res()], 'empty-required'], [['a', 'a'], [res()], 'malformed-required'],
    [['a', ' '], [res()], 'malformed-required'], [['a'], [], 'missing-result'],
    [['a'], [res({ conclusion: 'skip' })], 'skipped-required'], [['a'], 'bad', 'malformed-result'],
  ]) assert.equal(combineResults({ required, results, item: ITEM }).failures[0].kind, kind);
  const pending = combineResults({ required: ['a'], results: [res({ conclusion: 'pending', failures: [f] })], item: ITEM });
  assert.equal(pending.conclusion, 'fail');
  assert.deepEqual(pending.failures, [f]);
  for (const bad of [
    res({ failures: [f] }), res({ conclusion: 'fail' }), res({ conclusion: 'pending' }), res({ conclusion: 'skip', failures: [f] }),
    res({ conclusion: 'fail', failures: ['bad'] }), res({ conclusion: 'fail', failures: sparse }), res({ warnings: [42] }),
    res({ details: null }), res({ conclusion: Symbol('pass') }), res({ conclusion: Object.create(null) }), res({ conclusion: 'bogus' }), res({ warnings: 'not-array' }),
    null, res({ name: '' }),
  ]) {
    const out = combineResults({ required: ['a'], results: [bad], item: ITEM });
    assert.equal(out.conclusion, 'fail');
    assert.ok(out.failures.some((entry) => entry.kind === 'malformed-result'));
  }
});
