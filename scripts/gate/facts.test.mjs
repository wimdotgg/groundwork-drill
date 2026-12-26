import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isList, isNullOr, isSha, isText, isTime, requirePrUrl } from './facts.mjs';

const SHA = '9b1c7de204fa3856b0e7d1429c5af6830e2d74b1';
const TIME = '2026-12-25T10:00:00Z';
const URL_TEXT = 'https://github.com/o/r/pull/7';
const NOT_STRINGS = [undefined, null, 0, 1, -1, NaN, Infinity, true, false, [], [null], {}, new Array(1)];
const BLANK = ['', ' ', '\t\n', '\u200b', '\ufeff', '\u0000', '\u001b\u0007', '\u2028', '\u3164', '\u2800', '\ud800'];

/** Hostile forms of a valid string: other types, blanks, and the string itself in a wrapper that coerces back to it. */
const hostileTo = (valid) => [...NOT_STRINGS, ...BLANK, [valid], [, valid], new String(valid), { toString: () => valid }];

function assertRefuses(check, values) {
  for (const value of values) assert.equal(check(value), false, `${typeof value} ${JSON.stringify(value)}`);
}

test('a text needs one visible character', () => {
  for (const text of ['a', ' a ', '0', '\u200ba', '\u00e9', '\u{1f600}']) assert.equal(isText(text), true, text);
  assertRefuses(isText, hostileTo('text'));
});

test('a SHA is 40 hexadecimal characters', () => {
  for (const sha of [SHA, SHA.toUpperCase()]) assert.equal(isSha(sha), true);
  assertRefuses(isSha, [...hostileTo(SHA), 'garbage', SHA.slice(1), `${SHA}0`, `${SHA}\n`, ` ${SHA}`, `g${SHA.slice(1)}`, `${SHA.slice(1)}\u200b`]);
});

test('a time is ISO 8601 with a zone and a real date', () => {
  const times = [TIME, '2026-12-25T10:00Z', '2026-12-25T10:00:00.123Z', '2026-12-25T23:59:59+02:00', '2024-02-29T00:00:00-11:30', '1970-01-01T00:00:00Z'];
  for (const time of times) assert.equal(isTime(time), true, time);
  assertRefuses(isTime, [
    ...hostileTo(TIME), 'garbage', 'soon', 'error 1', '2026-12-25', '2026-12-25T10:00:00', '2026-02-30T10:00:00Z', '2026-02-29T10:00:00Z', '2026-04-31T10:00:00+02:00',
    '2026-13-01T10:00:00Z', '2026-00-10T10:00:00Z', '2026-12-00T10:00:00Z', '2026-12-25T24:00:00Z', '2026-12-25T10:60:00Z', '2026-12-25T10:00:60Z', '2026-12-25T10:00:00+24:00',
    '2026-12-25T10:00:00+02:60', '2026-12-25T10:00:00+0200', `${TIME}\n`, ` ${TIME}`, '2026-12-25 10:00:00Z',
  ]);
});

test('a list is dense and every entry passes', () => {
  for (const list of [[], ['a'], ['a', 'b']]) assert.equal(isList(list, isText), true);
  const holeAtEnd = ['a'];
  holeAtEnd.length = 2;
  assertRefuses((value) => isList(value, isText), [undefined, null, 'a', 1, true, {}, { 0: 'a', length: 1 }, new Set(['a']), new Array(1), [, 'a'], holeAtEnd, [null], ['a', ''], [['a']]]);
  assert.equal(isList(new Array(1), () => true), false, 'a hole fails whatever the test says');
});

test('null passes only where it has a meaning, and undefined never does', () => {
  assert.equal(isNullOr(null, isTime), true);
  assert.equal(isNullOr(TIME, isTime), true);
  assertRefuses((value) => isNullOr(value, isTime), hostileTo(TIME).filter((value) => value !== null));
});

test('an evaluator without an https PR URL on one line throws', () => {
  requirePrUrl(URL_TEXT, 'evaluateSize');
  const bad = [...hostileTo(URL_TEXT), 'https://', 'http://github.com/o/r/pull/7', '/pull/7', `${URL_TEXT}\nEvil`, `${URL_TEXT} x`, `${URL_TEXT}\u2028`, `\n${URL_TEXT}`, 'https://\u200b'];
  for (const prUrl of bad) {
    assert.throws(() => requirePrUrl(prUrl, 'evaluateSize'), { name: 'TypeError', message: 'evaluateSize requires prUrl' }, JSON.stringify(prUrl));
  }
});
