import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertVoice } from './assert-voice.mjs';
import { RERUN_STEP } from './guidance.mjs';
import { readFile } from 'node:fs/promises';
import { evaluateApprovals } from './approvals.mjs';

const sha = (letter) => letter.repeat(40);
const fixtures = JSON.parse(await readFile(new URL('../ci/fixtures/gate-approvals.json', import.meta.url), 'utf8'));
const { prUrl, headSha, needed, approval } = fixtures;
const OLD_SHA = '763238b95b40aad083e43f7d9ad00c2e8faecd52';
const OTHER_SHA = '24179e620297e7ab7dc7d0df2919d3b9b8d098b0';

function input({ reviews = [{}], pr, agent = 'wimdotgg-agent[bot]', ...rest }) {
  return {
    pr: { ...fixtures.pr, ...pr }, prUrl, headSha, needed, owner: 'wianvdm', agent, cleanBaseUpdateFrom: [], baseChangedAt: null,
    reviews: reviews.map((review) => ({ ...approval, ...review })), ...rest,
  };
}

function assertRefused(result, why) {
  assert.equal(result.conclusion, 'fail');
  assert.equal(result.failures.length, needed.length);
  result.failures.forEach((failure, index) => {
    assert.equal(failure.kind, `approval-${needed[index].kind}`);
    assert.ok(failure.what.includes(needed[index].item), failure.what);
    assert.ok(failure.why.includes(why), failure.why);
    assertVoice(failure);
    assert.equal(failure.item, prUrl);
  });
}

for (const { description, why, ...overrides } of fixtures.approvalCases) {
  test(description, () => {
    const result = evaluateApprovals(input(overrides));
    if (why) return assertRefused(result, why);
    assert.equal(result.conclusion, 'pass');
  });
}

for (const row of fixtures.viewCases) {
  test(row.description, () => {
    const review = { commitId: sha(row.commitId), givenFor: row.givenFor && row.givenFor.map(sha), submittedAt: '2026-12-26T07:16:23Z' };
    const result = evaluateApprovals(input({ headSha: sha(row.head), reviews: [review], baseChangedAt: row.baseChangedAt ?? null,
      cleanBaseUpdateFrom: row.cleanFrom && row.cleanFrom.map(sha) }));
    if (!row.why) return assert.equal(result.conclusion, 'pass');
    assertRefused(result, row.why);
    assert.ok(result.failures.every((failure) => failure.next.includes('/files and choose Submit review, Approve, Submit review on head')), result.failures[0].next);
  });
}

test('drill PR 57 keeps the approval over two clean updates and loses it when the last step is not one', () => {
  const { activity: [[, merged], [, updated], [, approved]], submittedAt } = fixtures.drillPull57;
  const reading = (cleanBaseUpdateFrom) => evaluateApprovals(input({ headSha: merged, cleanBaseUpdateFrom, reviews: [{ commitId: merged, givenFor: [approved], submittedAt }] }));
  assert.equal(reading([updated, approved]).conclusion, 'pass');
  assertRefused(reading([]), 'Only a clean base update');
});

test('drill PR 57 after a hidden edit is refused, whether or not GitHub dismissed the approval', () => {
  const { activity: [[, merged], , [, approved]], hiddenEdit: [, head], submittedAt } = fixtures.drillPull57;
  const reading = (review) => evaluateApprovals(input({ headSha: head, reviews: [{ commitId: merged, submittedAt, ...review }] }));
  assertRefused(reading({ state: 'DISMISSED', givenFor: null }), 'DISMISSED');
  assertRefused(reading({ state: 'APPROVED', givenFor: [approved] }), 'Only a clean base update');
});

test('commit_id decides nothing', () => {
  assert.equal(evaluateApprovals(input({ reviews: [{ commitId: OLD_SHA }] })).conclusion, 'pass');
  assertRefused(evaluateApprovals(input({ reviews: [{ givenFor: null }] })), 'could not be read from the branch activity');
});

test('A9 decides whether an approval survives a base change', () => {
  const changed = input({ baseChangedAt: approval.submittedAt });
  assertRefused(evaluateApprovals(changed), 'before the base of this PR changed');
  assert.equal(evaluateApprovals(changed, true).conclusion, 'pass');
  assert.equal(evaluateApprovals(input({ baseChangedAt: '2026-12-25T09:00:00Z' })).conclusion, 'pass');
});

test('only exactly true keeps evidence', () => {
  for (const keeps of ['false', 1]) {
    assertRefused(evaluateApprovals(input({ baseChangedAt: approval.submittedAt }), keeps), 'before the base of this PR changed');
  }
});

test('nothing to approve passes without a review', () => {
  assert.equal(evaluateApprovals(input({ reviews: [], needed: [] })).conclusion, 'pass');
});

// One entry per malformed form; a sparse list and an array where text belongs are among them.
const NOT_TEXT = [undefined, null, '', ' ', '\u200b', 7, [headSha]];
const NOT_SHA = [...NOT_TEXT, 'garbage', headSha.slice(1)];
const NOT_TIME = [undefined, '', 'soon', 'error 1', 1, [approval.submittedAt], '2026-02-30T10:00:00Z', '2026-13-01T10:00:00Z', '2026-12-25T10:00:00'];
const NOT_LIST = [null, 'a', new Array(1), [null], [[]]];
const withReview = (change) => ({ reviews: [{ ...approval, ...change }] });

test('every malformed fact is unread, whatever A9 says', () => {
  const unread = [
    ...NOT_SHA.map((head) => ({ headSha: head, ...withReview({ commitId: head }) })),
    ...NOT_TEXT.flatMap((value) => [{ owner: value }, { agent: value }, { pr: { author: value } }]), { pr: null },
    ...['author', 'state', 'commitId'].flatMap((key) => [undefined, '', ' ', '\u200b', 7, ['wianvdm']].map((value) => withReview({ [key]: value }))),
    ...[null, ...NOT_TIME].map((submittedAt) => withReview({ submittedAt })),
    ...NOT_LIST.map((reviews) => ({ reviews })),
    ...NOT_TIME.map((baseChangedAt) => ({ baseChangedAt })),
  ];
  for (const change of unread) {
    for (const keepsBase of [false, true]) {
      const result = evaluateApprovals({ ...input({}), ...change }, keepsBase);
      assertRefused(result, 'could not be read');
      assert.ok(result.failures.every((failure) => failure.next === RERUN_STEP), JSON.stringify(change));
    }
  }
});

test('an approval of an earlier commit needs every clean base update named', () => {
  for (const cleanBaseUpdateFrom of [`${OLD_SHA} ${OTHER_SHA}`, undefined, ...NOT_LIST, [undefined], [''], [' '], [7], [OLD_SHA, 'garbage'], [, OLD_SHA]]) {
    const updated = input({ reviews: [{ givenFor: [OLD_SHA] }], cleanBaseUpdateFrom });
    assertRefused(evaluateApprovals(updated), 'could not be computed');
  }
});

test('a review without an author does not count', () => {
  assert.equal(evaluateApprovals(input({ reviews: [{}, { author: null, state: 'CHANGES_REQUESTED' }] })).conclusion, 'pass');
  assertRefused(evaluateApprovals(input({ reviews: [{ author: null }] })), 'No approval by the owner');
});

test('a needed list with an unreadable entry is not judged', () => {
  const entries = [null, 'size', {}, { kind: 'other', item: 'x' }, ...NOT_TEXT.map((item) => ({ kind: 'size', item }))];
  for (const list of [...NOT_LIST, 7, ...entries.map((entry) => [needed[0], entry])]) {
    const result = evaluateApprovals(input({ needed: list }));
    assert.deepEqual(result.failures.map((failure) => [failure.kind, failure.next]), [['approval-unread', RERUN_STEP]], JSON.stringify(list));
  }
});

test('missing facts fail', () => {
  const unread = [{ headSha: '' }, { reviews: null }, { reviews: [null] }, { reviews: [approval, 'review'] }, { pr: null },
    { owner: undefined }, { agent: undefined }, { baseChangedAt: undefined }, { baseChangedAt: 'soon' }];
  for (const missing of unread) {
    for (const keepsBase of [false, true]) {
      const result = evaluateApprovals({ ...input({}), ...missing }, keepsBase);
      assertRefused(result, 'could not be read');
      assert.ok(result.failures.every((failure) => failure.next === RERUN_STEP), JSON.stringify(missing));
    }
  }
  const unknown = evaluateApprovals(input({ needed: null }));
  assert.equal(unknown.conclusion, 'fail');
  assert.equal(unknown.failures[0].kind, 'approval-unread');
  assert.equal(unknown.failures[0].next, RERUN_STEP);
});

test('a missing PR URL throws even when nothing needs approval', () => {
  for (const url of [undefined, '', 'http://github.com/o/r/pull/7', `${prUrl}\n`]) {
    assert.throws(() => evaluateApprovals(input({ prUrl: url, needed: [] })), { name: 'TypeError', message: 'evaluateApprovals requires prUrl' });
  }
});
