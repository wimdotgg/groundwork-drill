import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEpicPlan } from './epic-plan.mjs';
import { GitHubError, createFixtureClient } from './github.mjs';

const REPO = '/repos/acme/app';
const found = (data) => ({ status: 200, data });
const missing = { status: 404, data: {} };
const PLAN = '- #12 a\n- #11 b\n';
const NEW_PLAN = /^open a plan\/1 PR into epic\/1 that adds docs\/plans\/1\.md, then the owner approves it and it merges$/;
const [JAN2, JAN3] = ['2026-01-02T00:00:00Z', '2026-01-03T00:00:00Z'];
const planPull = (number, extra = {}) => ({
  number, state: 'closed', draft: false, merged_at: JAN2, base: { ref: 'epic/1' }, head: { ref: 'plan/1', sha: `h${number}`, repo: { full_name: 'acme/app' } }, ...extra,
});
const openPlan = (number, extra = {}) => planPull(number, { state: 'open', merged_at: null, ...extra });
const review = (state, extra = {}) => ({ state, commit_id: 'h70', submitted_at: JAN2, user: { login: 'owner1' }, ...extra });
const contentsKey = (ref) => `GET ${REPO}/contents/docs%2Fplans%2F1.md?ref=${ref}`;
const planFile = (text) => found({ sha: `blob:${text}`, encoding: 'base64', content: Buffer.from(text).toString('base64') });

// By default PR #70 is merged and approved, and its file is the one on epic/1.
function planRoutes({ pulls = [planPull(70)], reviews = [review('APPROVED')], files = {} } = {}) {
  const texts = { h70: PLAN, 'epic/1': PLAN, ...files };
  return {
    [`GET ${REPO}/pulls?head=acme:plan/1&per_page=100&state=all`]: found(pulls),
    ...Object.fromEntries(pulls.map(({ number }) => [`GET ${REPO}/pulls/${number}/reviews?per_page=100`, found(number === 70 ? reviews : [])])),
    ...Object.fromEntries(['h70', 'h71', 'epic/1'].map((ref) => [contentsKey(ref), texts[ref] ? planFile(texts[ref]) : missing])),
  };
}
const readPlan = (routes) => loadEpicPlan(createFixtureClient(routes), { owner: 'acme', repo: 'app' }, 1, { config: { accounts: { owner: 'Owner1' } } });

// name, world, approved, openPlanPr, next, reviewStep
const PLAN_STATES = [
  ['no plan PR', { pulls: [] }, false, null, NEW_PLAN],
  ['a fork PR only', { pulls: [planPull(70, { head: { ref: 'plan/1', sha: 'h70', repo: { full_name: 'fork/app' } } })] }, false, null, NEW_PLAN],
  ['another base only', { pulls: [planPull(70, { base: { ref: 'main' } })] }, false, null, NEW_PLAN],
  ['draft', { pulls: [openPlan(70, { draft: true })] }, false, 70, /^mark plan PR #70 ready, .*owner approves.*merge/, /#70/],
  ['open', { pulls: [openPlan(70)], reviews: [] }, false, 70, /^the owner approves .*#70, then merge it into epic\/1/, /#70/],
  ['open and approved', { pulls: [openPlan(70)] }, false, 70, /^merge plan PR #70 into epic\/1/, /#70/],
  ['closed unmerged', { pulls: [planPull(70, { merged_at: null })] }, false, null, /^reopen plan PR #70 or open a new plan\/1 PR/],
  ['merged and approved', {}, true, null, null],
  ['approved after the merge', { reviews: [review('APPROVED', { submitted_at: JAN3 }), review('COMMENTED', { submitted_at: JAN3 })] }, true, null, null],
  ['merged, unapproved', { reviews: [] }, false, null, /^the owner approves .*#70/],
  ['wrong head', { reviews: [review('APPROVED', { commit_id: 'old' })] }, false, null, /^the owner approves .*#70/],
  ['another approver', { reviews: [review('APPROVED', { user: { login: 'agent-bot' } })] }, false, null, /^the owner approves .*#70/],
  ['dismissed', { reviews: [review('APPROVED'), review('DISMISSED', { submitted_at: JAN3 })] }, false, null, /^the owner approves .*#70/],
  ['changes requested later', { reviews: [review('CHANGES_REQUESTED', { submitted_at: JAN3 }), review('APPROVED')] }, false, null, /^the owner approves .*#70/],
  ['two decisions at one time', { reviews: [review('APPROVED'), review('CHANGES_REQUESTED')] }, false, null, /^the owner approves .*#70/],
  ['the newest merge decides', { pulls: [planPull(70), planPull(69, { merged_at: JAN3 })] }, false, null, /^the owner approves .*#69/],
  ['superseded file', { files: { 'epic/1': 'x' } }, false, null, /^open a new plan\/1 PR.* differs .*#70/],
  ['no plan file', { files: { h70: null, 'epic/1': null } }, false, null, /^open a new plan\/1 PR/],
  ['an open order-only version', { pulls: [planPull(70), openPlan(71)], files: { h71: '- #11 b\n- #12 a\n' } }, true, null, null, /^the owner approves .*#71/],
  ['an open changed version', { pulls: [planPull(70), openPlan(71)], files: { h71: '- #11 b\n' } }, true, 71, /#71 changes more than the order.*; the owner approves .*#71/, /#71/],
  ['an open version without the file', { pulls: [planPull(70), openPlan(71)] }, true, 71, /#71 changes more than the order/, /#71/],
];
const assertStep = (step, expected) => (expected === null ? assert.equal(step, null) : assert.match(step, expected));

for (const [name, world, approved, openPlanPr, next, reviewStep = null] of PLAN_STATES) {
  test(`#398 AC1: plan evidence, ${name}`, async () => {
    const plan = await readPlan(planRoutes(world));
    assert.deepEqual([plan.approved, plan.openPlanPr, plan.sequence], [approved, openPlanPr, approved ? [12, 11] : []]);
    assertStep(plan.next, next);
    assertStep(plan.reviewStep, reviewStep);
  });
}

test('#398 AC1: a failed or unreadable plan read throws', async () => {
  const unreadable = [planRoutes({ reviews: [review('APPROVED', { submitted_at: null })] }), planRoutes({ pulls: [planPull(70, { merged_at: 'x' })] }), planRoutes({ pulls: [planPull(70), planPull(69, { merged_at: 'x' })] }),
    { ...planRoutes(), [contentsKey('epic/1')]: { ...missing, status: 500 } }, { ...planRoutes(), [contentsKey('h70')]: found({ sha: 'a', encoding: 'none' }) }];
  for (const routes of unreadable) await assert.rejects(readPlan(routes), GitHubError);
});
