import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { createFixtureClient } from '../lib/github.mjs';
import { loadIssueFacts } from '../lib/issue-model.mjs';
import { LEGACY_POLICY, evaluate, evaluateWithPolicy } from '../ci/pr-metadata.mjs';
import { BASES, factsFor, merge, quotedMajorCase, shaOnlyCase, trailerCases, withDefaults } from '../ci/pr-metadata.test.mjs';
import { ERROR_ROWS, errorToFailure, evaluateMetadata, matchErrorRow } from './metadata.mjs';
import { assertVoice } from './assert-voice.mjs';
import { RERUN_STEP } from './guidance.mjs';
import { recordedExceptions } from './requirements.mjs';

const configRoot = fileURLToPath(new URL('../lib/fixtures/config-root/', import.meta.url));
const cases = JSON.parse(await readFile(new URL('../ci/fixtures/pr-metadata.json', import.meta.url), 'utf8'));
const config = await loadConfig({ root: configRoot });
// Gate closes the texts of the old check with a full stop.
const sentences = (errors) => errors.map((error) => (/[.!?]$/.test(error) ? error : `${error}.`));

function epicNumbers(facts) {
  const numbers = new Set(facts.issue?.ancestors.filter((ancestor) => ancestor.type === 'Epic').map((ancestor) => ancestor.number));
  if (facts.pair?.epic) numbers.add(facts.pair.epic);
  const match = /^epic\/([1-9]\d*)$/.exec(facts.pr?.baseRef ?? '');
  if (match) numbers.add(Number(match[1]));
  return [...numbers];
}

function withGate(facts) {
  const repo = facts.repo || 'wimdotgg/groundwork';
  const issue = facts.issue && facts.issue.subIssueCount == null ? { ...facts.issue, subIssueCount: 0 } : facts.issue;
  return { ...facts, issue, gate: {
    prUrl: `https://github.com/${repo}/pull/${facts.pr?.number ?? 7}`,
    issueUrl: facts.issue ? `https://github.com/${repo}/issues/${facts.issue.number}` : null,
    epicState: 'open', epicPlan: null, openEpicPrs: facts.pr?.baseRef?.startsWith('epic/') ? [99] : null,
    epicBranchExists: facts.expectedBase?.startsWith('epic/') ?? false, ownerExceptions: [],
  } };
}

function childFacts({ ancestors = [{ number: 3, type: 'Epic', validLabels: ['accepted'], criterionIds: ['E1'] }],
  baseRef = 'epic/3', touches = 'src', blockedBy = [], subIssueCount = 0, gate = {} } = {}) {
  const facts = structuredClone(BASES.child.facts);
  Object.assign(facts.pr, { baseRef, headRef: 'issue/5' });
  Object.assign(facts.issue, { blockedBy, subIssueCount, ancestors });
  facts.issue.body = facts.issue.body.replace('## Touches\nsrc', `## Touches\n${touches}`);
  facts.expectedBase = baseRef;
  return { ...facts, gate: { prUrl: 'https://github.com/wimdotgg/groundwork/pull/7',
    issueUrl: 'https://github.com/wimdotgg/groundwork/issues/5', epicState: 'open', epicPlan: null,
    openEpicPrs: null, epicBranchExists: true, ownerExceptions: [], ...gate } };
}

test('AC1, AC6: all fixtures and BASES pairs match legacy and every error has a row', async () => {
  const entries = [
    ...cases.filter((entry) => !entry.expected?.throws),
    ...Object.entries(BASES).map(([name, entry]) => ({ description: `BASES.${name}`, ...entry })),
  ];
  for (const raw of entries) {
    const entry = raw.base ? merge(structuredClone(BASES[raw.base]), { ...raw.overrides, description: raw.description }) : raw;
    const facts = await factsFor(structuredClone(entry));
    // Gate never honours no-issue; the test of #570 compares the two answers.
    const legacy = evaluateWithPolicy(facts, config, { ...LEGACY_POLICY, honoursNoIssue: false });
    const gate = evaluateMetadata(withGate(facts), { ...config, legacyEpics: epicNumbers(facts) });
    assert.equal(gate.name, 'metadata', entry.description);
    assert.equal(gate.conclusion, legacy.conclusion, entry.description);
    const expectedErrors = entry.description === 'standalone: sub-issues -> fail'
      ? [...legacy.errors, 'Issue #5 has 1 sub-issues; grouping issues cannot be closed by a PR'] : legacy.errors;
    assert.deepEqual(gate.failures.map((failure) => failure.what), sentences(expectedErrors), entry.description);
    assert.deepEqual(gate.warnings, legacy.warnings, entry.description);
    assert.equal(gate.details, legacy.details, entry.description);
    assert.deepEqual(gate.actions, legacy.actions, entry.description);
    for (const error of expectedErrors) assert.ok(matchErrorRow(error), `unmatched error in ${entry.description}: ${error}`);
  }
});

test('AC1: errorToFailure fails closed without a PR URL and keeps unmatched errors', () => {
  const facts = withGate(structuredClone(BASES.standalone.facts));
  const failure = errorToFailure('Unmatched synthetic check failure', facts);
  assert.equal(failure.kind, 'metadata-error');
  assert.equal(failure.what, 'Unmatched synthetic check failure.');
  const fork = { ...facts, pr: { ...facts.pr, headRepo: 'fork/groundwork' } };
  assert.match(errorToFailure('`no-issue` must be re-applied after new commits or a reopen', fork).next, /that closes an issue with `Closes #N`/);
  assert.equal(errorToFailure('Issue #5 is not open', facts).item, facts.gate.issueUrl);
  assert.equal(errorToFailure('## Evidence section is missing', facts).item, facts.gate.prUrl);
  assert.deepEqual(evaluateMetadata(withGate(structuredClone(BASES.landing.facts)), config).landing, { epic: 3, task: null });
  assert.throws(() => errorToFailure('failure', { ...facts, gate: {} }), TypeError);
  assert.throws(() => evaluateMetadata({ ...facts, gate: { prUrl: '' } }, config), TypeError);
});

test('AC4: Gate keeps existing issue body and Serves validation', async () => {
  const entry = cases.find((candidate) => candidate.description === 'standalone: valid size:S task targeting main -> pass');
  const facts = await factsFor(structuredClone(entry));
  facts.issue.body = facts.issue.body.replace('## Acceptance criteria', '## Criteria');
  const gate = evaluateMetadata(withGate(facts), config);
  assert.equal(gate.conclusion, 'fail');
  assert.ok(gate.failures.some((failure) => failure.kind === 'issue-body'));
});

test('AC5: both evaluators judge every trailer case alike', () => {
  const fixture = (description) => cases.find((candidate) => candidate.description === description);
  const grouped = fixture('dependabot exemption: grouped minor and patch updates -> pass').facts;
  const foreign = fixture('dependabot commits: a human commit among them -> exemption refused, fail');
  const inputs = [quotedMajorCase(), shaOnlyCase(), ...trailerCases].map(([description, title, body, commitMessages, expected]) => {
    const facts = withDefaults(structuredClone(grouped), ['minor']);
    Object.assign(facts.pr, { title, body });
    return [description, { ...facts, commitMessages }, expected === 'major' ? 'fail' : 'pass'];
  });
  inputs.push(['foreign author', withDefaults(structuredClone(foreign.facts), foreign.commitTypes), 'fail']);
  for (const [description, facts, conclusion] of inputs) {
    const legacy = evaluate(facts, config);
    const gate = evaluateMetadata(withGate(facts), config);
    assert.deepEqual([legacy.conclusion, gate.conclusion], [conclusion, conclusion], description);
    assert.deepEqual(gate.failures.map((failure) => failure.what), sentences(legacy.errors), description);
    assert.equal(gate.details, legacy.details, description);
  }
});

test('#570 AC8: no-issue exempts a PR in the old check only, and NEXT gives the command that creates the issue', async () => {
  const facts = await factsFor(structuredClone(cases.find((entry) => entry.description === 'no-issue exemption: labeled after the head arrived -> pass')));
  assert.match(evaluate(facts, config).details, /^Exempt: no-issue/);
  const { failures } = evaluateMetadata(withGate(facts), config);
  assert.ok(!failures.some((failure) => failure.kind === 'no-issue'));
  assert.match(failures.find((failure) => failure.kind === 'closing-ref').next,
    /`node scripts\/gw\.mjs start --type TYPE --size SIZE --title TITLE --body-file PATH`.*`Closes #N`/);
});

test('AC4: NEXT gives the acceptance repair for an Epic child and a parentless task', async () => {
  const child = await factsFor(structuredClone(BASES.child));
  child.issue.ancestors[0].validLabels = [];
  const childFailure = evaluateMetadata(withGate(child), { ...config, legacyEpics: [3] }).failures.find((failure) => failure.kind === 'issue-acceptance');
  assert.match(childFailure.next, /owner to apply the accepted label to Epic #3/);

  const standalone = await factsFor(structuredClone(BASES.standalone));
  standalone.issue.validLabels = [];
  const taskFailure = evaluateMetadata(withGate(standalone), config).failures.find((failure) => failure.kind === 'issue-acceptance');
  assert.match(taskFailure.next, /exactly one of size:S or size:M/);
  standalone.issue.ancestors = [{ number: 4, type: 'Feature', validLabels: [] }];
  const orphan = evaluateMetadata(withGate(standalone), config).failures.find((failure) => failure.kind === 'issue-acceptance');
  assert.match(orphan.next, /accepted Epic ancestor, or remove its parent\. Re-run/);
  Object.assign(standalone.issue, { type: 'Epic', ancestors: [] });
  const closedEpic = evaluateMetadata(withGate(standalone), config).failures.find((failure) => failure.kind === 'issue-acceptance');
  assert.equal(closedEpic.next, 'Edit the PR body to close a task issue instead of the Epic.');
  const landing = structuredClone(BASES.landing.facts);
  landing.pr.baseRef = 'dev';
  const pairBase = evaluateMetadata(withGate(landing), config).failures.find((failure) => failure.kind === 'pair-base');
  assert.match(pairBase.next, /gh pr edit 7 --base main`/);
});

// [error, kind, distinctive part of NEXT]
const ERROR_CASES = [
  ['Repository ref could not be read', 'unreadable-fact', RERUN_STEP],
  ['The event carries no PR', 'missing-pr', '`pull_request` event'],
  ['no-issue does not apply to PRs from another repository', 'no-issue', 'from a branch in this repository that closes an issue'],
  ['`no-issue` must be re-applied after new commits or a reopen', 'no-issue', 'owner to re-apply'],
  ['no-issue predates the head commit; the owner must re-apply it after the latest push', 'no-issue', 'owner to re-apply'],
  ['Dependabot exemption refused: no commits were read', 'dependabot-exemption', 'open Chore issue'],
  ['Dependabot update refused: major', 'dependabot-exemption', 'open Chore issue'],
  ['Dependabot exemption refused: every commit on the PR must be authored by dependabot[bot]', 'dependabot-commit', 'Ask the owner to comment `@dependabot rebase`'],
  ['No closing reference: the body needs exactly one `Closes #N`', 'closing-ref', 'exactly one `Closes #N`'],
  ['2 closing references found: exactly one is allowed', 'closing-ref', 'exactly one `Closes #N`'],
  ['Closing reference #5 points to `a/b`, not this repository', 'closing-ref', 'exactly one `Closes #N`'],
  ['Issue #5 was not found in this repository', 'closing-ref', 'exactly one `Closes #N`'],
  ['Issue #5 is not open', 'issue-closed', 'Reopen issue #5'],
  ['Issue #5 has no issue type', 'issue-type', 'gh issue edit 5 --type <Feature|Bug|Chore|Spike>'],
  ['Issue #5 has unsupported type `Task`', 'issue-type', 'gh issue edit 5 --type'],
  ['Issue #5 is marked needs-format', 'issue-format', 'required headings'],
  ['Issue #5 body is invalid: `x`', 'issue-body', 'body error'],
  ['Issue #5 was authored by `x`, not a trusted account', 'issue-author', 'trusted author'],
  ['Issue #5 has no ancestor epic with a valid accepted label', 'issue-acceptance', 'exactly one of size:S'],
  ['Issue #5 is blocked by open #9', 'issue-blocked', 'close the open blocker issues named in WHAT. Re-run'],
  ['Issue #5 has no Epic ancestor; the PR base must be main', 'base-branch', 'gh pr edit 7 --base main'],
  ['Issue #5 belongs to an Epic; base must be `epic/3`', 'base-branch', 'node scripts/agent/token.mjs exec -- gh pr edit 7 --base'],
  ['A Dependabot PR must close a Chore issue; #5 is `Bug`', 'dependabot-issue', 'instead of the current issue'],
  ['Branch `x` must be `issue/5`', 'branch-name', 'from branch `issue/5`'],
  ['Head repository `a/b` must be this repository: forks are not accepted', 'fork-head', 'containing the same commits'],
  ['Title `x` is not a Conventional Commit', 'pr-title', 'type(optional-scope): summary'],
  ['Title `fix: closes #1` contains a closing keyword: remove it', 'pr-title', 'Remove the closing keyword'],
  ['Title `x` does not match issue type Epic: use none (a PR cannot close this type)', 'pr-title', 'close a task issue'],
  ['Title `x` does not match issue type Bug: use fix', 'pr-title', 'named after `use`'],
  ['## Evidence section is missing', 'evidence', 'Add ## Evidence'],
  ['## Evidence table has no column whose header starts with `Evidence`', 'evidence', 'header of the proof column'],
  ['## Evidence has no evidence for AC1', 'evidence', 'table row for each'],
  ['## State section is missing', 'state-section', 'state-section.md with a numeric checkpoint'],
  ['## State still contains template placeholders: `<time>`', 'state-section', 'state-section.md with a numeric checkpoint'],
  ['## State lists AC1 as proven without evidence in ## Evidence', 'state-section', 'from Proven to Unproven'],
  ['## State has missing or empty fields: `next`', 'state-section', 'numeric checkpoint in the ## State heading'],
  ['Spike PR must add exactly one file', 'spike-files', 'only change, then push'],
  ['Sync merge was not measured; rerun the validator', 'sync-unread', RERUN_STEP],
  ['Sync changed non-conflicted `a`: move your edit', 'sync-conflict', 'Do what WHAT says, then push'],
  ['Sync conflict `a` is undeclared', 'sync-conflict', 'title or body as WHAT says'],
  ['Sync conflict resolutions have 401 lines over limit 400', 'sync-limit', 'below the limit'],
  ['Sync has 21 conflicted files over limit 20', 'sync-limit', 'below the limit'],
  ['Landing merged child PRs were not read; rerun the check', 'landing-unread', RERUN_STEP],
  ['Landing requires docs/plans/3.md as a file at the head SHA', 'landing-plan', 'approve the current head of the open plan/3 PR into epic/3, or of a new one that changes docs/plans/3.md, then merge it'],
  ['Landing title `x` ranks below highest child PR #1', 'landing-title', 'title or body as WHAT says'],
  ['Child PR #1 title `x` is not a Conventional Commit', 'child-title', 'child PR title'],
  ['Landing Release notes line `x` is refused', 'landing-message', 'title or body as WHAT says'],
  ['Landing body repeats ## Release notes', 'landing-message', 'title or body as WHAT says'],
  ['Landing title or body contains commit override markers', 'landing-message', 'title or body as WHAT says'],
  ['Landing title or Release notes contains a closing keyword', 'landing-message', 'title or body as WHAT says'],
  ['Pair base must be `main`', 'pair-base', 'gh pr edit 7 --base'],
  ['Pair body contains a closing keyword', 'pair-closing', 'Epic: #E'],
  ['Pair body needs exactly one line `Epic: #3`', 'pair-body', 'exactly one visible line'],
  ['Plan PR must add or modify only docs/plans/3.md', 'plan-files', 'only changed file'],
  ['Epic #3 was not found; create it', 'epic-missing', 'Close this PR, then open a new one from a branch that names an existing Epic'],
  ['Epic #3 is not open; reopen it before merging this pair', 'epic-closed', 'reopen Epic #3'],
  ['Issue #3 must have type Epic; correct its type', 'epic-type', 'gh issue edit 3 --type Epic'],
  ['Epic #3 was authored by `x`', 'epic-author', 'recreate the Epic'],
  ['Epic #3 needs its own valid accepted label, applied by the owner', 'epic-acceptance', 'accepted label to Epic #3'],
  ['Epic #3 body is invalid: `x`', 'epic-body', 'Edit Epic #3'],
  ['Epic #3 is not open', 'epic-closed', 'reopen Epic #3'],
  ['Epic #3 has no owner-approved plan', 'epic-plan', 'approve the current head of the open plan/3 PR into epic/3'],
  ['Epic #3 has open plan PR #12', 'epic-plan', 'Ask the owner to approve the current head of plan PR #12, then merge it into epic/3. Re-run'],
  ['Base epic/3 has no open epic/3 or plan/3 PR', 'open-epic-prs', 'draft landing or plan PR'],
  ['Landing PR #7 is missing recorded owner exceptions: size', 'owner-exceptions', 'the line `size-exception: LINES/FILES` and a line `integrity-exception: PATH` for every refused file. An edited review does not count.'],
  ['Issue #5 has 2 sub-issues; grouping issues cannot be closed by a PR', 'grouping-issue', 'one leaf sub-issue'],
  ['Issue #5 is in the adoption baseline', 'issue-baselined', 'pick-up --issue'],
  ['Epic #3 is in the adoption baseline', 'epic-baselined', 'pick-up --issue'],
];

test('AC4: every error form reaches its own kind and repair', () => {
  for (const [error, kind, next] of ERROR_CASES) {
    const facts = withGate(structuredClone(BASES.standalone.facts));
    facts.pair = { kind: 'plan', epic: 3 };
    facts.gate.epicPlan = { epic: 3, approved: true, openPlanPr: 12 };
    if (kind === 'base-branch') delete facts.pair;
    const failure = errorToFailure(error, facts);
    assert.equal(failure.kind, kind, error);
    assert.ok(failure.next.includes(next), `${error}: ${failure.next}`);
    // Gate never honours no-issue, so nobody sees those texts of the old check there.
    if (kind !== 'no-issue') assertVoice(failure);
  }
  assert.equal(new Set(ERROR_CASES.map(([error]) => matchErrorRow(error))).size, ERROR_ROWS.length);
});

test('AC1: Epic state fails closed; listed Epics use accepted', () => {
  assert.equal(evaluateMetadata(childFacts(), listed).conclusion, 'pass');
  for (const epicState of [null, undefined]) {
    const result = evaluateMetadata(childFacts({ gate: { epicState } }), listed);
    assert.equal(result.conclusion, 'fail', String(epicState));
    assert.equal(result.failures[0].next, RERUN_STEP);
  }
  assert.equal(evaluateMetadata(childFacts({ ancestors: [{ number: 3, type: 'Epic', validLabels: [], criterionIds: ['E1'] }] }), listed).conclusion, 'fail');
});

test('AC2: legacy branch bases and the visible lands epic/E exception produce landing', () => {
  assert.equal(evaluateMetadata(childFacts({ baseRef: 'main', gate: { epicBranchExists: false } }), listed).conclusion, 'pass');
  const wrongBase = evaluateMetadata(childFacts({ baseRef: 'main' }), listed);
  assert.match(wrongBase.failures.find((failure) => failure.kind === 'base-branch').next, /--base epic\/3/);

  const landingFacts = childFacts({ baseRef: 'main', touches: '- docs/x.md\n- lands epic/3',
    ancestors: [{ number: 4, type: 'Feature', validLabels: [] }, { number: 3, type: 'Epic', validLabels: ['accepted'], criterionIds: ['E1'] }],
    gate: { ownerExceptions: ['size', 'integrity'] } });
  const landing = evaluateMetadata(landingFacts, listed);
  assert.equal(landing.conclusion, 'pass');
  assert.deepEqual(landing.landing, { epic: 3, task: 5 });
  const hidden = evaluateMetadata(childFacts({ baseRef: 'main', touches: '<!-- lands epic/3 -->', gate: { ownerExceptions: ['size', 'integrity'] } }), listed);
  assert.equal(hidden.landing, null);
});

test('AC3: only an unlisted Epic base needs an open epic or plan PR', () => {
  assert.equal(evaluateMetadata(childFacts({ gate: { openEpicPrs: [] } }), listed).conclusion, 'pass');
  assert.deepEqual(kinds(evaluateMetadata(planned({ openEpicPrs: [] }), unlisted)), ['open-epic-prs']);
  assert.equal(evaluateMetadata(planned({ openEpicPrs: [12] }), unlisted).conclusion, 'pass');
  const planPr = pairWithPlan('plan');
  planPr.gate.openEpicPrs = [];
  assert.deepEqual(kinds(evaluateMetadata(planPr, unlisted)), []);
});

test('AC4: grouping issues and unread sub-issue counts are refused', () => {
  assert.deepEqual(kinds(evaluateMetadata(childFacts({ subIssueCount: 2 }), listed)), ['grouping-issue']);
  for (const subIssueCount of [null, -1]) {
    assert.deepEqual(kinds(evaluateMetadata(childFacts({ subIssueCount }), listed)), ['unreadable-fact'], String(subIssueCount));
  }
  const otherHead = childFacts({ subIssueCount: 2 });
  otherHead.pr.headRef = 'feature';
  assert.deepEqual(kinds(evaluateMetadata(otherHead, listed)), ['branch-name']);
});

const listed = { ...config, legacyEpics: [3] };
const unlisted = { ...config, legacyEpics: [] };
const plan = (overrides) => ({ epic: 3, approved: true, openPlanPr: null, ...overrides });
const planned = (gate) => childFacts({ gate: { epicPlan: plan(), openEpicPrs: [10], ...gate } });
const pairWithPlan = (kind, overrides) => {
  const facts = withGate(structuredClone(BASES[kind].facts));
  facts.gate.epicPlan = plan(overrides);
  return facts;
};
const landingChild = (gate, touches = '- lands epic/3') => childFacts({ baseRef: 'main', touches, gate });
const kinds = (result) => result.failures.map((failure) => failure.kind);

test('AC1: every unread or unapproved fact refuses', () => {
  const unread = ['unreadable-fact'];
  for (const [description, facts, rules, expected] of [
    ['sync without an approved plan', pairWithPlan('sync', { approved: false }), unlisted, ['epic-plan']],
    ['epic head without an approved plan', pairWithPlan('landing', { approved: false }), unlisted, ['epic-plan']],
    ['unread epicBranchExists', childFacts({ gate: { epicBranchExists: null } }), listed, unread],
    ['unread openEpicPrs', planned({ openEpicPrs: null }), unlisted, unread],
    ['zero in openEpicPrs', planned({ openEpicPrs: [10, 0] }), unlisted, unread],
    ['text in openEpicPrs', planned({ openEpicPrs: ['10'] }), unlisted, unread],
    ['unread approved', planned({ epicPlan: plan({ approved: null }) }), unlisted, unread],
    ['plan of another Epic', planned({ epicPlan: plan({ epic: 4 }) }), unlisted, unread],
    ['text openPlanPr', planned({ epicPlan: plan({ openPlanPr: '12' }) }), unlisted, unread],
    ['zero openPlanPr', planned({ epicPlan: plan({ openPlanPr: 0 }) }), unlisted, unread],
    ['unread ownerExceptions', landingChild({ ownerExceptions: null }), listed, unread],
  ]) {
    const result = evaluateMetadata(facts, rules);
    assert.equal(result.conclusion, 'fail', description);
    assert.deepEqual(kinds(result), expected, description);
  }
});

test('AC1: an open plan PR holds back children and the landing, never a sync', () => {
  for (const [overrides, expected] of [
    [{ openPlanPr: 12 }, { child: 'fail', landing: 'fail', sync: 'pass' }],
    [{ approved: false }, { child: 'fail', landing: 'fail', sync: 'fail' }],
  ]) {
    const results = {
      child: evaluateMetadata(planned({ epicPlan: plan(overrides) }), unlisted),
      landing: evaluateMetadata(pairWithPlan('landing', overrides), unlisted),
      sync: evaluateMetadata(pairWithPlan('sync', overrides), unlisted),
    };
    for (const [kind, result] of Object.entries(results)) {
      assert.deepEqual(kinds(result), expected[kind] === 'fail' ? ['epic-plan'] : [], kind);
    }
  }
});

test('AC1: a child of a closed Epic is told about the Epic', () => {
  const [failure] = evaluateMetadata(childFacts({ gate: { epicState: 'closed' } }), listed).failures;
  assert.equal(failure.what, 'Epic #3 is not open.');
  assert.equal(failure.why, 'A closed Epic cannot accept work on its child issues.');
  assert.equal(failure.next, `Ask the owner to reopen Epic #3. ${RERUN_STEP}`);
  assert.equal(failure.item, 'https://github.com/wimdotgg/groundwork/issues/5');
});

test('AC1: a label by the wrong actor does not count, and a nested ancestor does', () => {
  const epicAncestor = { number: 3, type: 'Epic', labels: ['accepted'], validLabels: [], criterionIds: ['E1'] };
  assert.deepEqual(kinds(evaluateMetadata(childFacts({ ancestors: [epicAncestor] }), listed)), ['issue-acceptance']);
  const nested = [{ number: 4, type: 'Feature', validLabels: [] }, { ...epicAncestor, validLabels: ['accepted'] }];
  assert.equal(evaluateMetadata(childFacts({ ancestors: nested }), listed).conclusion, 'pass');
});

test('AC2: lands epic/E needs a listed Epic and both owner exceptions', () => {
  const both = { epicPlan: plan(), ownerExceptions: ['size', 'integrity'] };
  const refused = evaluateMetadata(landingChild(both), unlisted);
  assert.deepEqual([kinds(refused), refused.landing], [['base-branch'], null]);
  for (const [granted, missing] of [['integrity', 'size'], ['size', 'integrity']]) {
    const result = evaluateMetadata(landingChild({ ownerExceptions: [granted] }), listed);
    assert.deepEqual(kinds(result), ['owner-exceptions'], missing);
    assert.ok(result.failures[0].what.endsWith(`: ${missing}.`), result.failures[0].what);
  }
});

test('#575 AC1: the lines that a landing within both limits is told to ask for lift that refusal', () => {
  const judge = (ownerExceptions) => evaluateMetadata(landingChild({ ownerExceptions }), listed);
  const { next } = judge([]).failures[0];
  assert.match(next, /Where there is none, write the changed lines and files of the PR, and `none` as PATH\.$/);
  const body = [...next.matchAll(/line `([^`]+)`/g)].map(([, line]) => line.replace('LINES/FILES', '12/1').replace('PATH', 'none')).join('\n');
  const headSha = 'a'.repeat(40);
  const review = { author: 'wianvdm', state: 'APPROVED', commitId: headSha, givenFor: [headSha], submittedAt: '2026-01-02T00:00:00Z', body };
  const names = (isUnedited) => recordedExceptions({ reviews: [{ ...review, isUnedited }], headSha, number: 7, owner: 'wianvdm', cleanBaseUpdateFrom: [], baseChangedAt: null }).names;
  assert.deepEqual([judge(names(true)).conclusion, judge(names(false)).conclusion], ['pass', 'fail']);
});

test('#575 AC1: a replacement PR is opened only after the old one is closed', () => {
  const facts = withGate(structuredClone(BASES.standalone.facts));
  for (const error of ['Branch `x` must be `issue/5`', 'Head repository `a/b` must be this repository', 'Epic #3 was not found', 'Epic #3 was authored by `x`', 'Issue #5 was authored by `x`']) {
    assert.match(errorToFailure(error, facts).next, /[Cc]lose this PR(?:, then| and) open a new one/, error);
  }
});

test('#575 AC1: a merged plan gives a landing a new head, and its child only a new judgement', () => {
  const next = (facts) => evaluateMetadata(facts, unlisted).failures.find(({ kind }) => kind === 'epic-plan').next;
  assert.match(next(pairWithPlan('landing', { approved: false })), /the new head needs/);
  assert.doesNotMatch(next(planned({ epicPlan: plan({ approved: false }) })), /the new head needs/);
});

test('AC2: only base main and head issue/L give a landing, also for a blocked or closed L', () => {
  for (const [part, change, expected, landing] of [
    ['issue', { blockedBy: [{ number: 9, state: 'open' }] }, ['issue-blocked'], { epic: 3, task: 5 }],
    ['issue', { state: 'closed' }, ['issue-closed'], { epic: 3, task: 5 }],
    ['pr', { baseRef: 'dev' }, ['base-branch'], null],
    ['pr', { baseRef: 'epic/3' }, [], null],
    ['pr', { headRef: 'issue/6' }, ['base-branch', 'branch-name'], null],
  ]) {
    const facts = landingChild({ ownerExceptions: ['size', 'integrity'] });
    Object.assign(facts[part], change);
    const result = evaluateMetadata(facts, listed);
    assert.deepEqual([kinds(result), result.landing], [expected, landing], JSON.stringify(change));
  }
});

test('AC5: the old check keeps its policy, and no caller gets it by default', () => {
  const facts = structuredClone(BASES.standalone.facts);
  for (const input of [facts, { eventName: 'merge_group' }]) {
    assert.throws(() => evaluateWithPolicy(input, config), TypeError);
  }
  assert.deepEqual(evaluateWithPolicy(facts, config, LEGACY_POLICY), evaluate(facts, config));
});

test('#537 AC5: a baselined issue or Epic approves nothing, exempt or not, and only repairs on the PR stay beside it', async () => {
  const facts = childFacts({ baseRef: 'main' });
  Object.assign(facts.issue, { adoption: 'baselined', type: null, body: 'old text' });
  const found = kinds(evaluateMetadata(facts, listed));
  assert.deepEqual(['issue-baselined', 'base-branch'].filter((kind) => !found.includes(kind)), []);
  assert.deepEqual(['issue-type', 'issue-body', 'issue-acceptance'].filter((kind) => found.includes(kind)), []);
  const ancestors = [{ number: 3, type: 'Epic', validLabels: ['accepted'], criterionIds: ['E1'], baselined: true }];
  for (const used of [listed, unlisted]) {
    const child = childFacts({ ancestors, gate: { epicPlan: plan(), openEpicPrs: [10] } });
    assert.deepEqual(kinds(evaluateMetadata(child, used)), ['epic-baselined']);
    child.issue.body = 'old text';
    assert.deepEqual([...new Set(kinds(evaluateMetadata(child, used)))].sort(), ['epic-baselined', 'issue-body']);
  }
  for (const kind of ['plan', 'sync', 'landing']) {
    const pair = pairWithPlan(kind);
    Object.assign(pair.pair.issue, { adoption: 'baselined', type: null, body: 'old text' });
    const refused = kinds(evaluateMetadata(pair, listed));
    assert.equal(refused.filter((entry) => entry === 'epic-baselined').length, 1, kind);
    assert.deepEqual(refused.filter((entry) => entry.startsWith('epic-') && entry !== 'epic-baselined'), [], kind);
  }
  const forms = ['dependabot exemption: minor update -> pass without an issue', 'automated exemption: valid automated by the release bot -> pass'];
  for (const description of forms) {
    const exempt = await factsFor(structuredClone(cases.find((entry) => entry.description === description)));
    const { issue } = childFacts();
    assert.equal(evaluateMetadata(withGate({ ...exempt, issue }), config).conclusion, 'pass', description);
    const refused = evaluateMetadata(withGate({ ...exempt, issue: { ...issue, adoption: 'baselined' } }), config);
    assert.deepEqual([kinds(refused), refused.details, refused.landing], [['issue-baselined'], '', null], description);
  }
});

const ok = (data) => ({ status: 200, data });
const MARKED = () => `<!-- groundwork:picked-up -->\n${BASES.standalone.facts.issue.body}`;
function taskRoutes(parent, overrides = {}) {
  const base = '/repos/wimdotgg/groundwork', own = `${base}/issues/5`, absent = { status: 404, data: {} };
  const task = { number: 5, created_at: '2026-01-01T00:00:00Z', type: { name: 'Feature' }, state: 'open', user: { login: 'wianvdm' }, body: MARKED(),
    labels: [{ name: 'size:L' }], sub_issues_summary: { total: 0 }, ...overrides };
  return {
    [`GET ${own}`]: ok(task), [`GET ${own}/timeline?per_page=100`]: ok([]), [`GET ${own}/dependencies/blocked_by?per_page=100`]: ok([]),
    [`GET ${own}/parent`]: parent ? ok({ ...parent, repository_url: `https://api.github.com${base}` }) : absent,
    [`GET ${base}/issues/4/timeline?per_page=100`]: ok([]), [`GET ${base}/issues/4/parent`]: absent,
    [`GET ${base}/git/ref/heads/issue/5`]: absent, [`GET ${own}/comments?per_page=100`]: ok([]),
    [`GET ${base}/pulls?head=wimdotgg%3Aissue%2F5&per_page=100&state=all`]: ok([]),
  };
}

test('#537 AC4: a picked-up task with a parent fails exactly as the same parentless task does', async () => {
  const judge = async (parent, adoption, overrides) => {
    const target = { owner: 'wimdotgg', repo: 'groundwork', number: 5 };
    const issue = await loadIssueFacts(createFixtureClient(taskRoutes(parent, overrides)), target, { config, adoption });
    const facts = withGate(structuredClone(BASES.standalone.facts));
    facts.pr.body = facts.pr.body.replace('## Evidence', '## Removed');
    return evaluateMetadata({ ...facts, issue }, config).failures;
  };
  const adoption = { adopted: true, adoptedAt: Date.parse('2026-02-01T00:00:00Z'), baselined: new Set([4, 5]) };
  const picked = await judge({ number: 4, type: { name: 'Feature' } }, adoption);
  assert.deepEqual(picked, await judge(null));
  assert.deepEqual(['evidence', 'issue-acceptance'].filter((kind) => !picked.some((failure) => failure.kind === kind)), []);
  const unmarked = await judge(null, adoption, { body: BASES.standalone.facts.issue.body });
  assert.match(unmarked.find((failure) => failure.kind === 'issue-baselined').next, /pick-up --issue/);
  const broken = await judge(null, adoption, { body: `<!-- groundwork:picked-up -->\nold text`, user: { login: 'stranger' } });
  assert.deepEqual(['issue-body', 'issue-author'].filter((kind) => !broken.some((failure) => failure.kind === kind)), []);
});
