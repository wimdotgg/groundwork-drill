import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FAILURE_KINDS, RERUN_STEP, createFailure, failureFor, quote, renderAnnotation, renderFailure } from './guidance.mjs';

test('quote flattens whitespace, neutralizes backticks, strips format/bidi controls, and handles empty and surrogate caps', () => {
  assert.equal(quote('  line1\n\t## heading\r\n`rm`  '), "`line1 ## heading 'rm'`");
  assert.equal(quote('a\u061C\u00AD\u{E0001}\u200B\u202E\u2066\uFEFFb'), '`ab`');
  assert.equal(quote('a\u0085b\u009Bc'), '`a b c`');
  assert.equal(quote(''), '`(empty)`');
  assert.equal(quote('  \n\u061C\u00AD\u{E0001}\u200B\u202E\uFEFF  '), '`(empty)`');
  const capped = quote('x'.repeat(5000));
  assert.ok(capped.startsWith('`') && capped.endsWith('...`') && capped.length <= 202);
  const emojiCap = quote(`${'a'.repeat(196)}${'😀'.repeat(5)}`);
  assert.ok(emojiCap.isWellFormed());
  assert.equal(emojiCap, `\`${'a'.repeat(196)}...\``);
});

test('createFailure freezes valid failures and rejects non-string, empty, or multiline fields', () => {
  const failure = createFailure({
    kind: 'missing-result', what: 'what', why: 'why', next: 'next', item: 'https://github.com/o/r/pull/1',
  });
  assert.equal(Object.isFrozen(failure), true);
  for (const bad of [null, 'str', { kind: 'a', what: '', why: 'b', next: 'c', item: 'd' },
    { kind: 'a', what: 'line1\nline2', why: 'b', next: 'c', item: 'd' },
    { kind: 'a', what: 'b', why: 'c\rd', next: 'e', item: 'f' },
    { kind: 'a', what: 'b', why: 'c', next: 'd\u2028e', item: 'f' }]) {
    assert.throws(() => createFailure(bad), TypeError);
  }
});

test('every module asks for a re-run in these words', () => {
  assert.equal(RERUN_STEP, 'Re-run Gate with the command it prints under its result, or re-run the gate-signal job from the Checks tab of this PR.');
});

test('failureFor throws on unknown kind or bad item and keeps every kind to four single lines under hostile input', () => {
  assert.throws(() => failureFor('unknown-kind', { item: 'https://github.com/o/r/pull/1' }));
  assert.throws(() => failureFor('toString', { item: 'https://github.com/o/r/pull/1' }));
  assert.throws(() => failureFor('empty-required', { item: 'https://github.com/o/r/pull/1\nEvil' }), TypeError);
  const hostile = `a\n## Injected\r\n<!-- hidden --> <script> @octocat \`code\` \u061C\u00AD\u{E0001}\u202E${'z'.repeat(5000)}`;
  const values = { item: 'https://github.com/o/r/pull/1', name: hostile, detail: hostile };
  for (const kind of Object.keys(FAILURE_KINDS)) {
    const failure = failureFor(kind, values);
    const lines = renderFailure(failure).split('\n');
    assert.equal(lines.length, 4, `${kind} produced ${lines.length} lines`);
    assert.match(lines[0], /^WHAT: \S/);
    assert.match(lines[1], /^WHY: \S/);
    assert.ok(lines[2] === `NEXT: ${RERUN_STEP}` || /^NEXT: Report this Gate fault in an issue; the fix belongs in .*scripts\/gate\//.test(lines[2]), lines[2]);
    assert.ok(!lines[2].includes('then Re-run'), `${kind} used prohibited join`);
    assert.match(lines[3], /^ITEM: https:\/\/github\.com\/o\/r\/pull\/1$/);
    const unquoted = `${failure.what} ${failure.why} ${failure.next}`.replace(/`[^`]*`/g, '');
    assert.ok(!unquoted.includes('<!--') && !unquoted.includes('<script>') && !/@\w+/.test(unquoted), `${kind} leaked HTML or mention`);
  }
});

test('renderFailure and renderAnnotation preserve fields and escape workflow commands', () => {
  const failure = createFailure({
    kind: 'malformed-result:1,2', what: '100% bad%0A', why: 'because', next: 'fix it', item: 'https://github.com/o/r/pull/7',
  });
  assert.equal(
    renderFailure(failure),
    'WHAT: 100% bad%0A.\nWHY: because.\nNEXT: fix it.\nITEM: https://github.com/o/r/pull/7',
  );
  assert.equal(
    renderAnnotation(failure),
    '::error title=Gate malformed-result%3A1%2C2::WHAT: 100%25 bad%250A.%0AWHY: because.%0ANEXT: fix it.%0AITEM: https://github.com/o/r/pull/7',
  );
});
