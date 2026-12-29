import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFooter } from '../lib/issue-model.mjs';
import { evaluateApprovals } from './approvals.mjs';
import { RERUN_STEP } from './guidance.mjs';
import { evaluateReview } from './review.mjs';

const PR_URL = 'https://github.com/o/r/pull/7';
const HEAD = 'a'.repeat(40);
const OLD_HEAD = 'b'.repeat(40);
const AGENT = 'groundwork-agent[bot]';
const LINE = 'Reviewer: gpt-6/codex · session reviewer-1';
const AUTHOR_LINE = 'Reviewer: gpt-6/codex · session author-1';
const FORMAT = 'Reviewer: MODEL/HARNESS · session SESSION_ID';
const FOOTER = '---\nAgent: claude/cc · session author-1';
const TEN = '2026-12-25T10:00:00Z';
const ELEVEN = '2026-12-25T11:00:00Z';

const review = (overrides) => ({ author: AGENT, state: 'COMMENTED', commitId: HEAD, submittedAt: TEN, body: `${LINE}\n\nNo findings.`, ...overrides });
const oneReview = (overrides) => ({ reviews: [review(overrides)] });
const facts = (overrides) => ({
  prUrl: PR_URL, headSha: HEAD, reviews: [review()], session: 'author-1', footer: 'ok', agent: AGENT, prKind: 'main',
  cleanBaseUpdateFrom: [], baseChangedAt: null, ...overrides,
});

const NO_FOOTER = { footer: 'none', session: null };
const UNREADABLE = { footer: 'unreadable', session: null };
const DEPENDABOT = { prKind: 'dependabot', ...NO_FOOTER };
const STALE = oneReview({ commitId: OLD_HEAD });
const UPDATED = { ...STALE, cleanBaseUpdateFrom: [OLD_HEAD] };

function assertPasses(result, message) {
  assert.equal(result.conclusion, 'pass', result.failures[0]?.what ?? message);
  assert.deepEqual(result.failures, []);
}

function assertFails(result, kind, message) {
  assert.equal(result.name, 'review');
  assert.equal(result.conclusion, 'fail', message);
  assert.deepEqual(result.failures.map((failure) => failure.kind), [kind], message);
  assert.equal(result.failures[0].item, PR_URL);
}

/** Each case is [expected, fact overrides, A7 keeps evidence, A9 keeps evidence]; the last two are optional. */
function check(cases) {
  for (const [expected, overrides, ...keeps] of cases) {
    const result = evaluateReview(facts(overrides), ...keeps);
    const message = `${expected}: ${JSON.stringify([overrides, ...keeps])}`;
    if (expected === 'pass') assertPasses(result, message);
    else assertFails(result, `review-${expected}`, message);
  }
}

test('the reviewer line counts first or last, unless the edge lines name the author or disagree', () => {
  const bodies = [LINE, `${LINE}\nFindings`, `Findings\n${LINE}`, `\n\n  ${LINE}  \r\n\r\nFindings`, `Findings\r\n\r\n${LINE}\r\n\r\n`, `${LINE}\nx\n${LINE}`];
  check(bodies.map((body) => ['pass', oneReview({ body })]));
  const other = 'Reviewer: gpt-6/codex · session reviewer-2';
  const conflicting = [
    ['wrong-session', `${LINE}\n${AUTHOR_LINE}`], ['wrong-session', `${AUTHOR_LINE}\n${LINE}`],
    ['wrong-session', `${AUTHOR_LINE} (second pass)\n${LINE}`], ['wrong-session', 'Reviewer: author-1'],
    ['malformed', `${LINE}\n${other}`], ['malformed', `${other}\n${LINE}`], ['malformed', `Reviewer: gpt-6\n${LINE}`],
  ];
  check(conflicting.map(([expected, body]) => [expected, oneReview({ body })]));
  check([['malformed', { ...DEPENDABOT, ...oneReview({ body: `${LINE}\n${other}` }) }]]);
  const invalid = [
    'Findings', `Summary\n${LINE}\nFindings`, `${LINE} (second pass)`, `> ${LINE}`, 'reviewer: gpt-6/codex · session reviewer-1',
    'Reviewer: gpt-6 · session reviewer-1', 'Reviewer: gpt 6/codex · session reviewer-1', 'Reviewer: gpt:6/codex · session reviewer-1',
    'Reviewer: gpt-6/codex/x · session reviewer-1', 'Reviewer: gpt-6/codex · session review/1', 'Reviewer: gpt-6/codex - session reviewer-1',
  ];
  for (const body of invalid) {
    const result = evaluateReview(facts(oneReview({ body })));
    assertFails(result, 'review-malformed');
    assert.ok(result.failures[0].why.includes(FORMAT));
    assert.ok(result.failures[0].next.includes(FORMAT));
  }
});

test('each refused review has its own guidance and leaves the inputs unchanged', () => {
  const refused = [
    ['missing', { reviews: [] }], ['stale', STALE], ['wrong-author', oneReview({ author: 'someone' })], ['wrong-session', { session: 'reviewer-1' }],
    ['malformed', oneReview({ body: 'No findings.' })], ['malformed', oneReview({ body: `${LINE}\nReviewer: x` })], ['dismissed', oneReview({ state: 'DISMISSED' })],
    ['pending', oneReview({ state: 'PENDING', submittedAt: null })], ['footer', NO_FOOTER], ['footer', UNREADABLE],
  ];
  const failures = refused.map(([kind, overrides]) => {
    const input = facts(overrides);
    const before = structuredClone(input);
    const result = evaluateReview(input);
    assertFails(result, `review-${kind}`);
    assert.deepEqual(input, before);
    return result.failures[0];
  });
  for (const field of ['what', 'why', 'next']) {
    assert.equal(new Set(failures.map((failure) => failure[field])).size, failures.length, field);
  }
});

test('a pending review asks for a new comment review and leaves the draft', () => {
  const [{ next }] = evaluateReview(facts(oneReview({ state: 'PENDING', submittedAt: null }))).failures;
  assert.match(next, /Leave the draft unsubmitted.*token\.mjs exec -- gh pr review \S+ --comment --body-file/);
  assert.doesNotMatch(next, /gh api/);
});

test('unread review facts ask for the shared re-run', () => {
  assert.equal(evaluateReview(facts({ headSha: null })).failures[0].next, RERUN_STEP);
});

test('an unreadable footer asks to keep one, and an unread footer state or a session that does not fit is unread', () => {
  const unclosed = `Summary\n<!--\n${FOOTER}`;
  for (const body of [`${FOOTER}\n\n${FOOTER}`, unclosed]) {
    assert.equal(parseFooter(body), null);
  }
  for (const prKind of ['main', 'dependabot']) {
    const result = evaluateReview(facts({ prKind, ...UNREADABLE }));
    assertFails(result, 'review-footer');
    const [{ what, next }] = result.failures;
    assert.match(what, /ambiguous or malformed/);
    assert.doesNotMatch(what, /no .*footer/);
    assert.match(next, /exactly one footer.*newest claim or takeover comment/);
  }
  const sessions = [null, undefined, '', 'reviewer-1,', 7];
  const misfits = [{ footer: undefined }, { footer: 'missing' }, { footer: 'none' }, { footer: 'unreadable' }];
  for (const overrides of [...sessions.map((session) => ({ session })), ...misfits]) {
    check([['unread', overrides], ['unread', { ...overrides, prKind: 'dependabot' }]]);
  }
  check([['unread', { ...DEPENDABOT, session: undefined }], ['unread', { ...DEPENDABOT, footer: 'ok', session: 'a b' }]]);
  check([
    ['pass', DEPENDABOT],
    ['missing', { ...DEPENDABOT, reviews: [] }],
    ['wrong-author', { ...DEPENDABOT, ...oneReview({ author: 'someone' }) }],
    ['footer', NO_FOOTER],
    ['wrong-session', { prKind: 'dependabot', session: 'reviewer-1' }],
    ['pass', { prKind: 'dependabot' }],
  ]);
});

test('AC11 an earlier head counts only after clean updates, and a malformed base-update list fails when needed', () => {
  check([
    ['stale', STALE], ['stale', STALE, true],
    ['pass', UPDATED], ['stale', UPDATED, false], ['pass', UPDATED, true], ['stale', UPDATED, 'false'], ['stale', UPDATED, 1],
    ...[[], [true]].flatMap((keeps) => [['pass', { cleanBaseUpdateFrom: null }, ...keeps], ['stale', { ...STALE, cleanBaseUpdateFrom: null }, ...keeps]]),
    ['unread', { ...oneReview({ commitId: undefined }), cleanBaseUpdateFrom: [undefined] }, true],
    ['unread', { ...STALE, cleanBaseUpdateFrom: [OLD_HEAD, ' '] }, true],
    ...[OLD_HEAD, [, OLD_HEAD], [OLD_HEAD, ,], [OLD_HEAD, 'garbage']].map((cleanBaseUpdateFrom) => ['unread', { ...STALE, cleanBaseUpdateFrom }, true]),
    ['unread', { ...oneReview({ commitId: undefined }), cleanBaseUpdateFrom: [OLD_HEAD] }, true],
    ['unread', oneReview({ commitId: 'garbage' })], ['stale', oneReview({ commitId: 'garbage' }), false], ...[['garbage'], [OLD_HEAD]].map((cleanBaseUpdateFrom) => ['unread', { ...oneReview({ commitId: 'garbage' }), cleanBaseUpdateFrom }, true]),
  ]);
});

test('AC11 a review before the break or without a result names the commit, the reason and the next step', () => {
  assert.equal(evaluateReview(facts(UPDATED)).details, 'a second-agent review counts for the current head');
  const stop = { commit: 'c'.repeat(40), reason: 'its files `differ`\n@owner' };
  const noResult = /Gate could not compute the update\.$/;
  const cases = [
    [{ cleanBaseUpdateFrom: [HEAD], cleanUpdateStop: stop }, /chain of clean updates ends at `c{40}`: `its files 'differ' @owner`\.$/],
    [{ cleanBaseUpdateFrom: null, cleanUpdateStop: stop }, /could not compute them; it stopped at `c{40}`: `its files 'differ' @owner`\.$/],
    [{ cleanBaseUpdateFrom: null, cleanUpdateStop: null }, noResult],
    [{ cleanBaseUpdateFrom: undefined }, noResult],
    [{ cleanBaseUpdateFrom: null, cleanUpdateStop: { commit: HEAD } }, noResult],
    [{ cleanBaseUpdateFrom: null, cleanUpdateStop: { commit: 'HEAD', reason: 'x' } }, noResult],
  ];
  for (const [overrides, why] of cases) {
    const result = evaluateReview(facts({ ...STALE, ...overrides }));
    assertFails(result, 'review-stale');
    assert.match(result.failures[0].why, why);
    assert.match(result.failures[0].next, /To review the current head,.*gh pr review/);
  }
});

test('an unread or malformed fact fails as unread, and an unknown or non-string PR kind fails', () => {
  const cases = [
    { headSha: null, reviews: [review({ commitId: null })] }, { agent: '' }, { reviews: null },
    ...[' ', '\u200b', 'garbage', HEAD.slice(1)].map((sha) => ({ headSha: sha, ...oneReview({ commitId: sha }) })), { agent: ' ' }, { agent: '\u200b' },
    { reviews: [null] }, { reviews: [review(), 'x'] }, { reviews: [[]] }, { reviews: Array(1).concat(review()) },
    oneReview({ author: [AGENT] }), oneReview({ body: [LINE] }), oneReview({ state: ['COMMENTED'] }),
  ];
  check(cases.map((overrides) => ['unread', overrides]));
  check([['wrong-author', oneReview({ author: null })], ['pass', { reviews: [review(), review({ author: null, body: null, state: null })] }]]);
  check([undefined, ['release'], ['main']].map((prKind) => ['kind', { prKind }]));
  for (const prKind of ['main', 'release']) assert.throws(() => evaluateReview(facts({ prKind, prUrl: `${PR_URL}\n` })), { name: 'TypeError', message: 'evaluateReview requires prUrl' });
});

test('release and child PRs skip the review rule with a reason, whatever was reviewed', () => {
  for (const prKind of ['release', 'child']) {
    for (const reviews of [[], [review()], null]) {
      const result = evaluateReview(facts({ prKind, reviews, session: null }));
      assert.equal(result.conclusion, 'skip');
      assert.deepEqual(result.failures, []);
      assert.match(result.details, new RegExp(prKind));
    }
  }
});

test('a release PR still needs the owner approval, and child PRs stay checks-only', () => {
  const approval = { prUrl: PR_URL, headSha: HEAD, owner: 'owner', agent: AGENT, cleanBaseUpdateFrom: [], baseChangedAt: null };
  const release = { ...approval, pr: { author: 'release[bot]' }, needed: [{ kind: 'protected', item: 'version.txt' }] };
  for (const reviews of [[], [review()], [review({ state: 'APPROVED' })]]) {
    assert.equal(evaluateApprovals({ ...release, reviews }).conclusion, 'fail');
  }
  assertPasses(evaluateApprovals({ ...release, reviews: [review({ author: 'owner', state: 'APPROVED', givenFor: [HEAD] })] }));
  for (const base of ['epic/90', 'epic/334']) {
    assertPasses(evaluateApprovals({ ...approval, pr: { author: AGENT, base: { ref: base } }, needed: [], reviews: [] }), base);
    assert.equal(evaluateReview(facts({ prKind: 'child', reviews: [] })).conclusion, 'skip', base);
  }
});

test('one counted review passes, else the newest by time gives the reason, whatever the input order', () => {
  const older = review({ commitId: OLD_HEAD });
  const newer = review({ body: 'Findings', submittedAt: ELEVEN });
  const stranger = review({ author: 'someone', submittedAt: '2026-12-25T12:00:00Z' });
  const later = review({ commitId: OLD_HEAD, submittedAt: ELEVEN });
  const earlier = review({ body: 'Findings', submittedAt: '2026-12-25T12:00:00+02:00' });
  check([
    ['pass', { reviews: [review(), review({ body: 'Fixed.', submittedAt: ELEVEN })] }],
    ['malformed', { reviews: [older, newer, stranger] }],
    ['malformed', { reviews: [stranger, newer, older] }],
    ['stale', { reviews: [later, earlier] }],
  ]);
});

test('by default a base change voids a review submitted at or before it (A9 not observed)', () => {
  for (const baseChangedAt of [TEN, ELEVEN]) {
    check([['stale', { baseChangedAt }], ['stale', { baseChangedAt }, false, false]]);
    assert.match(evaluateReview(facts({ baseChangedAt })).failures[0].next, /fresh review.*gh pr review/);
  }
  check([
    ['unread', oneReview({ submittedAt: null })], ['unread', oneReview({ submittedAt: undefined })],
    ['unread', { baseChangedAt: '2026-12-25T09:00:00Z', ...oneReview({ submittedAt: null }) }],
    ['pass', { baseChangedAt: '2026-12-25T09:59:59Z' }],
    ['pass', { baseChangedAt: null }],
    ['pass', { baseChangedAt: '2024-02-29T23:59:00Z' }],
    ['pass', { baseChangedAt: ELEVEN }, false, true], ...['false', 1].map((keeps) => ['stale', { baseChangedAt: ELEVEN }, false, keeps]),
  ]);
});

test('a time that is not ISO 8601 with a zone is unread, whatever A9 says', () => {
  const unread = [undefined, 0, 1798192800000, [ELEVEN], 'error 1', '2026-12-25T11:00:00', '2026-12-25', '', 'yesterday', '2026-02-30T10:00:00Z', '2026-12-25T24:00:00Z'];
  for (const time of unread) {
    check([['unread', oneReview({ submittedAt: time })], ['unread', { baseChangedAt: time }], ['unread', { baseChangedAt: time }, false, true]]);
    check([['unread', oneReview({ submittedAt: time }), false, true]]);
  }
});

test('only a comment review counts, and only an empty one is passed over for the reason', () => {
  check(['APPROVED', 'CHANGES_REQUESTED', undefined].map((state) => ['verdict', oneReview({ state })]));
  const reply = review({ body: '', submittedAt: ELEVEN });
  check([['stale', { reviews: [review({ commitId: OLD_HEAD }), reply] }]]);
  check(['', ' \n ', null].map((body) => ['missing', oneReview({ body })]));
  check([['pending', 'PENDING'], ['dismissed', 'DISMISSED'], ['verdict', 'APPROVED']].map(([kind, state]) => [kind, oneReview({ state, body: '' })]));
  check([['wrong-author', { reviews: [review({ body: '' }), review({ author: 'someone' })] }]]);
});
