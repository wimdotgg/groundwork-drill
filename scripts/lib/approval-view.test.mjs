import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { commitsInView, readArrivals, viewGap } from './approval-view.mjs';
import { createFixtureClient } from './github.mjs';

const fixtures = JSON.parse(await readFile(new URL('../ci/fixtures/gate-approvals.json', import.meta.url), 'utf8'));
const sha = (letter) => letter.repeat(40);
const at = (after, time) => ({ after, time: Date.parse(`2026-12-26T${time}Z`) });

test('the 15 minutes before the approval include its first second, and both heads of the second before it', () => {
  const review = { commitId: sha('a'), submittedAt: '2026-12-26T08:00:00Z' };
  const arrivals = ['a 09:00', 'b 07:45', 'c 07:00', 'd 07:00', 'e 06:00'].map((entry) => at(sha(entry[0]), `${entry.slice(2)}:00`));
  assert.deepEqual(commitsInView(review, arrivals), ['b', 'c', 'd'].map(sha));
});

test('a push within a minute of the approval counts as later, and a listing that starts with it tells nothing', () => {
  const review = { commitId: sha('c'), submittedAt: '2026-12-26T12:00:00Z' };
  for (const pushed of ['11:59:00', '11:59:59', '12:00:00', '12:00:01']) {
    assert.equal(commitsInView(review, [at(sha('c'), pushed)]), null, pushed);
    assert.ok(commitsInView(review, [at(sha('c'), pushed), at(sha('a'), '09:00:00')]).includes(sha('a')), pushed);
  }
  assert.deepEqual(commitsInView(review, [at(sha('c'), '12:00:05'), at(sha('a'), '12:00:01'), at(sha('c'), '11:40:00')]), [sha('c'), sha('a')], 'clock ahead');
  assert.deepEqual(commitsInView(review, [at(sha('c'), '11:58:59'), at(sha('a'), '09:00:00')]), [sha('c')]);
});

// The rows without a list of commits are about the listing, which the two readers of it test.
test('each row of the table with commits in view covers the head only over clean base updates', () => {
  for (const row of fixtures.viewCases.filter((entry) => entry.givenFor)) {
    const gap = viewGap(row.givenFor.map(sha), { headSha: sha(row.head), cleanBaseUpdateFrom: row.cleanFrom && row.cleanFrom.map(sha) });
    assert.equal(gap === null, !row.why || Boolean(row.baseChangedAt), row.description);
  }
});

test('commits in view that are no list of commits cover nothing', () => {
  for (const givenFor of [undefined, null, [], 'a', ['garbage'], [, sha('a')], [sha('a'), 7]]) {
    assert.deepEqual(viewGap(givenFor, { headSha: sha('a'), cleanBaseUpdateFrom: [] }), { problem: 'unread' });
  }
});

test('the activity of a branch is read by repository and branch', async () => {
  const route = 'GET /repos/o/r/activity?per_page=100&ref=refs/heads/plan/3';
  const entry = { activity_type: 'push', after: sha('a'), timestamp: '2026-12-26T05:00:00Z' };
  const client = createFixtureClient({ [route]: { status: 200, data: [entry], headers: {} } });
  const read = (headSha) => readArrivals(client, { owner: 'o', repo: 'r' }, { branch: 'plan/3', headSha });
  assert.deepEqual(await read(sha('a')), [at(sha('a'), '05:00:00')]);
  await assert.rejects(read(sha('b')), /not the head/);
});
