import assert from 'node:assert/strict';
import test from 'node:test';
import { compare, decisionRow, failureText, inline, notRead, quote, renderReport } from './look-report.mjs';

const target = 'octo/demo';
const finding = (what, blocks) => ({ blocks, what, why: 'w\nx', by: 'agent', next: 'n' });
const empty = { target, facts: [], findings: [], unreadable: [], sections: [] };

test('the report puts blockers first, sorts by text, keeps row order and gathers the decisions', () => {
  const findings = [finding('a', false), finding('c', true), finding('b', true)];
  const unreadable = [{ field: 'z', reason: 'r', by: 'agent', next: 'n' }, { field: 'y', reason: 'r', by: 'owner', next: 'n' }];
  const sections = [{ title: 'one', rows: ['z', 'a'] }, { title: 'two', rows: null }, { title: 'three', rows: [] }];
  const decisions = [{ rows: [decisionRow('"b"', 'differs')], complete: true }, { rows: [decisionRow('"a"', 'identical')], complete: false }];
  const text = renderReport({ target, facts: [['kind', 'v']], findings, unreadable, sections, decisions });
  assert.equal(text, `Look octo/demo: BLOCKED (2 blockers, 2 unreadable)
facts:
  kind: v
findings:
  [blocks: yes] WHAT b WHY w x NEXT agent n
  [blocks: yes] WHAT c WHY w x NEXT agent n
  [blocks: no] WHAT a WHY w x NEXT agent n
unreadable:
  WHAT y WHY r NEXT owner n
  WHAT z WHY r NEXT agent n
one:
  z
  a
two: unreadable
three: none
decisions:
  "a" | identical | decision: open (keep, merge or add-beside)
  "b" | differs | decision: open (keep, merge or add-beside)
  incomplete: see unreadable
`);
});

test('anything unreadable keeps the verdict from READY', () => {
  assert.equal(renderReport(empty), 'Look octo/demo: READY\nfacts:\nfindings: none\nunreadable: none\ndecisions: none\n');
  const unreadable = [{ field: 'f', reason: 'r', by: 'agent', next: 'n' }];
  assert.match(renderReport({ ...empty, unreadable }), /^Look octo\/demo: NOT PROVEN \(1 unreadable\)\n/);
  assert.match(renderReport({ ...empty, unreadable, findings: [finding('a', true)] }), /^Look octo\/demo: BLOCKED \(1 blocker, 1 unreadable\)\n/);
});

test('a list that could not be read never stands without an unreadable entry', () => {
  const hidden = [{ sections: [{ title: 's', rows: null }] }, { decisions: [{ rows: [], complete: false }] }];
  for (const gap of hidden) assert.throws(() => renderReport({ ...empty, ...gap }), /nothing is listed as unreadable/);
});

const LATER = 'rerun Look later';
const WAIT = 'wait for the rate limit to reset, then rerun Look';
const TELL = 'report this answer to the groundwork maintainers';
const FIX = 'follow WHY, then rerun Look';
// [the error's properties, WHAT, NEXT]
const FAILURES = [
  [{ field: 'issues', status: 401, path: '/i' }, 'issues', 'check the agent App key, then rerun Look'],
  [{ field: 'pulls', status: 429, path: '/p' }, 'pulls', WAIT],
  [{ field: 'pulls', status: 403, path: '/p', message: 'rate limited: Forbidden' }, 'pulls', WAIT],
  [{ field: 'pulls', status: 422, path: '/p' }, 'pulls', TELL],
  [{ status: 500, path: '/x' }, '/x', LATER],
  [{ field: 'releases', status: 0, path: '/r', message: 'fetch failed: offline' }, 'releases', LATER],
  [{ field: 'releases', status: 0, path: '/r', message: 'GET /r: expected an array' }, 'releases', TELL],
  [{ field: 'secrets', status: 0, path: '/s', message: 'GET /s: expected an array at secrets' }, 'secrets', TELL],
  [{ field: 'repository', status: 0, message: 'cannot run gh: spawn gh ENOENT' }, 'repository',
    'install the GitHub CLI (gh) or put it on PATH, then rerun Look'],
  [{ field: 'issue types', status: 0 }, 'issue types', TELL],
  [{ field: 'repository', next: 'rename it' }, 'repository', 'rename it'],
  [{}, 'report', FIX],
  [{ message: 'no\r\nNEXT forged\u2028' }, 'report', FIX],
];

test('a failure says what failed, why on one line, and the next step for its status', () => {
  for (const [properties, what, next] of FAILURES) {
    const error = Object.assign(new Error('failed'), properties);
    assert.equal(failureText(error), `look failed\nWHAT ${what}\nWHY ${inline(error.message)}\nNEXT ${next}\n`);
  }
});

test('text from outside is quoted and kept on one line, and rows say what to decide', () => {
  assert.equal(quote('a\n\u007f\u0085\u2028\u2029'), '"a\\n\\u007f\\u0085\\u2028\\u2029"');
  assert.deepEqual([quote(undefined), quote(null)], ['null', 'null']);
  assert.equal(inline('a\r\n\u2028b\u009bc'), 'a b c');
  assert.equal(quote('\u202a\u202e\u2066\u2069'), '"\\u202a\\u202e\\u2066\\u2069"');
  assert.equal(inline('a\u202eb\u2066c'), 'a b c');
  assert.equal(quote('\u061c\u200e\u200f'), '"\\u061c\\u200e\\u200f"');
  assert.equal(inline('a\u061cb\u200ec\u200fd'), 'a b c d');
  assert.deepEqual(['b', 'B', 'a'].sort(compare), ['B', 'a', 'b']);
  assert.equal(decisionRow('"x"', 'differs'), '"x" | differs | decision: open (keep, merge or add-beside)');
  const denied = { denied: '403 Forbidden', status: 403, message: 'Forbidden' };
  assert.deepEqual(notRead('f', denied, 'n'), { field: 'f', reason: '403 Forbidden', by: 'owner', next: 'n' });
});
