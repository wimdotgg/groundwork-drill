import { evaluateWithPolicy, hasLabel, noAcceptedAncestorError } from '../ci/pr-metadata.mjs';
import { PICK_UP_STEP } from '../lib/adoption.mjs';
import { ISSUE_TYPES, isHotfixLane, isStandaloneTask, normalizeIssueBody } from '../lib/issue-model.mjs';
import { parseSections } from '../lib/markdown.mjs';
import { gateResult } from './evaluate.mjs';
import { sameLogin } from '../lib/trust.mjs';
import { NEW_HEAD_STEP, RERUN_STEP, createFailure, quote, retargetStep, thenPushed, thenRerun } from './guidance.mjs';

const MERGE_GROUP_EVENT = 'merge_group';
const EPIC_HEAD = /^epic\/([1-9]\d*)$/;
const ACCEPTED_LABEL = 'accepted';
const isPrNumber = (value) => Number.isInteger(value) && value > 0;
const REQUIRED_LANDING_EXCEPTIONS = ['size', 'integrity'];
const ISSUE_KINDS = new Set([
  'issue-closed', 'issue-type', 'issue-format', 'issue-body', 'issue-author',
  'issue-acceptance', 'issue-blocked', 'epic-missing', 'epic-closed',
  'epic-type', 'epic-author', 'epic-acceptance', 'epic-body', 'epic-plan', 'grouping-issue',
  'issue-baselined', 'epic-baselined',
]);

const numberOr = (value, fallback) => (Number.isInteger(value) ? value : fallback);
const prNumber = (facts) => numberOr(facts.pr?.number, 'N');
const issueNumber = (facts) => numberOr(facts.issue?.number, 'N');
const rerun = () => RERUN_STEP;
const followWhat = () => thenPushed('Do what WHAT says, then push.');
const editWhat = () => 'Edit the PR title or body as WHAT says.';
const pairEpic = (facts) => numberOr(facts.pair?.epic, 'E');
const EVIDENCE_WHY = 'Every acceptance criterion needs substantive evidence.';
const STATE_WHY = 'A ready PR needs a complete State section supported by evidence.';
const CHECKPOINT = '`node scripts/agent/token.mjs exec -- node scripts/agent/checkpoint.mjs --session <id>`';
const TITLE_WHY = 'The squash title must be a Conventional Commit that fits the linked issue.';
// Two open PRs on one head are refused, so the old one is closed first.
const FORK_NEXT = 'Close this PR, then open a new one from a branch in this repository that closes an issue with `Closes #N`.';

function nearestEpic(issue) {
  return issue?.ancestors.find((ancestor) => ancestor.type === 'Epic') ?? null;
}

function epicNumber(facts) {
  return numberOr(facts.pair?.epic ?? nearestEpic(facts.issue)?.number, 'E');
}

function expectedBase(facts) {
  if (facts.issue?.ancestors.length === 0) return 'main';
  const epic = nearestEpic(facts.issue);
  if (epic && typeof facts.gate?.epicBranchExists === 'boolean') {
    return facts.gate.epicBranchExists ? `epic/${epic.number}` : 'main';
  }
  return facts.expectedBase || 'main';
}

function retarget(facts) {
  const pairBase = facts.pair?.kind === 'landing' ? 'main' : `epic/${epicNumber(facts)}`;
  const base = facts.pair ? pairBase : expectedBase(facts);
  return retargetStep(prNumber(facts), base);
}

// A merged plan moves the head of a landing; for any other PR only the facts change.
const thenJudged = (facts, step) => thenRerun(facts.pair?.kind === 'landing' ? `${step} ${NEW_HEAD_STEP}` : step);

function planNext(facts) {
  const epic = epicNumber(facts);
  return thenJudged(facts, `Ask the owner to approve the current head of the open plan/${epic} PR into epic/${epic}, or of a new one that changes docs/plans/${epic}.md, then merge it.`);
}

function acceptanceNext(facts) {
  if (facts.issue?.type === 'Epic') return 'Edit the PR body to close a task issue instead of the Epic.';
  const ancestors = facts.issue?.ancestors ?? [];
  const epic = ancestors.find((ancestor) => ancestor.type === 'Epic');
  if (epic) return thenRerun(`Ask the owner to apply the accepted label to Epic #${epic.number}.`);
  if (ancestors.length > 0) return thenRerun(`Give issue #${issueNumber(facts)} an accepted Epic ancestor, or remove its parent.`);
  return thenRerun(`Edit issue #${issueNumber(facts)} so it has exactly one of size:S or size:M, no size:L, and no sub-issues.`);
}

/** Rows are [legacy error pattern, kind, why, concrete repair]. */
export const ERROR_ROWS = [
  [/could not be read$/, 'unreadable-fact', 'A required repository fact could not be read, so Gate fails closed.', rerun],
  [/^The event carries no pull request/, 'missing-pr', 'Metadata checks require pull request facts.',
    () => 'Run Gate from a pull_request event that carries pull request facts.'],
  [/^no-issue does not apply/, 'no-issue', 'The no-issue exemption never covers a PR from another repository.',
    () => FORK_NEXT],
  [/^`no-issue` must be re-applied|^no-issue predates/, 'no-issue',
    'The no-issue exemption must be valid for this repository and current head.',
    (facts) => (sameLogin(facts.pr?.headRepo, facts.repo) ? 'Ask the owner to re-apply no-issue to this PR after its latest push or reopen.' : FORK_NEXT)],
  [/^Dependabot (?:exemption|update) refused: every commit /, 'dependabot-commit',
    'The PR of a bot is exempt only for what that bot wrote and pushed itself.',
    () => thenPushed('Move that change to its own PR with an issue. Ask the owner to comment `@dependabot rebase` on this PR so that Dependabot rebuilds its branch, or `@dependabot recreate` when it will not rebase an edited one.')],
  [/^Dependabot (?:exemption|update) refused:/, 'dependabot-exemption',
    'Only dependabot[bot] minor or patch updates with valid trailers receive the exemption.',
    () => 'Edit the PR body to add one `Closes #N` for an open Chore issue.'],
  [/^No closing reference:/, 'closing-ref', 'Every change needs an issue; no label replaces it.',
    () => 'Take an open issue, or create one with `node scripts/gw.mjs start --type TYPE --size SIZE --title TITLE --body-file PATH`, then edit the PR body to contain exactly one `Closes #N`.'],
  [/^\d+ closing references found:|^Closing reference #\d+ points to|^Issue #\d+ was not found/, 'closing-ref',
    'An ordinary PR must close exactly one open issue in this repository.',
    () => 'Edit the PR body to contain exactly one `Closes #N` for an open issue in this repository.'],
  [/^Issue #\d+ is in the adoption baseline$/, 'issue-baselined', 'A baselined issue stays untouched until it is picked up.', () => thenRerun(PICK_UP_STEP)],
  [/^Epic #\d+ is in the adoption baseline$/, 'epic-baselined', 'A baselined Epic approves no work until it is picked up.', () => thenRerun(PICK_UP_STEP)],
  [/^Issue #\d+ is not open$/, 'issue-closed', 'A PR cannot close an issue that is already closed.',
    (facts) => thenRerun(`Reopen issue #${issueNumber(facts)}, or close this PR and open a new one from the branch of an open issue.`)],
  [/^Issue #\d+ (?:has no issue type|has unsupported type)/, 'issue-type',
    'The linked issue needs a supported type that matches its work.',
    (facts) => thenRerun(`Run \`node scripts/agent/token.mjs exec -- gh issue edit ${issueNumber(facts)} --type <Feature|Bug|Chore|Spike>\` with the type that matches the work.`)],
  [/^Issue #\d+ is marked needs-format$/, 'issue-format', 'The linked issue has failed format validation.',
    (facts) => thenRerun(`Edit issue #${issueNumber(facts)} to satisfy its required headings and observable criteria.`)],
  [/^Issue #\d+ body is invalid:/, 'issue-body', 'The linked issue body violates the existing issue contract.',
    (facts) => thenRerun(`Edit issue #${issueNumber(facts)} to fix the exact body error quoted in WHAT.`)],
  [/^Issue #\d+ was authored by /, 'issue-author', 'Only trusted issues authorize repository changes.',
    () => 'Ask a trusted author to recreate the report as an issue, then close this PR and open a new one from the branch of that issue.'],
  [/^Issue #\d+ has no ancestor epic/, 'issue-acceptance',
    'The linked issue has not met the acceptance rule for its place in the hierarchy.', acceptanceNext],
  [/^Issue #\d+ is blocked by open /, 'issue-blocked', 'Open blockers prevent this task from landing.',
    () => thenRerun('Finish and close the open blocker issues named in WHAT.')],
  [/^Issue #\d+ (?:has no Epic ancestor|belongs to an Epic)/, 'base-branch',
    'The PR base does not match the issue hierarchy.', retarget],
  [/^A Dependabot PR must close/, 'dependabot-issue', 'A non-exempt Dependabot PR must trace to a Chore issue.',
    () => 'Edit the PR body to close an open Chore issue instead of the current issue.'],
  [/^Branch `[^`]+` must be /, 'branch-name', 'The head branch must match the linked issue.',
    (facts) => `Close this PR, then open a new one from branch \`issue/${issueNumber(facts)}\` with the same commits.`],
  [/^Head repository /, 'fork-head', 'Groundwork does not accept fork heads for trusted branch claims.',
    () => 'Close this PR, then open a new one from a branch in this repository containing the same commits.'],
  [/^Title .* is not a Conventional Commit$/, 'pr-title', TITLE_WHY,
    () => 'Rewrite the PR title as type(optional-scope): summary using the linked issue type.'],
  [/^Title .* contains a closing keyword: remove it$/, 'pr-title', TITLE_WHY,
    () => 'Remove the closing keyword from the PR title.'],
  [/^Title .* use none \(a PR cannot close this type\)$/, 'pr-title', TITLE_WHY,
    () => 'Edit the PR body to close a task issue instead.'],
  [/^Title .* does not match issue type/, 'pr-title', TITLE_WHY,
    () => 'Set the PR title to the exact type and scope named after `use` in WHAT.'],
  [/^## Evidence section is missing/, 'evidence', EVIDENCE_WHY,
    () => 'Add ## Evidence to the PR body with an `Evidence` column and a row per criterion; close any unclosed comment WHAT names.'],
  [/^## Evidence table has no column/, 'evidence', EVIDENCE_WHY,
    () => 'Start the header of the proof column in the ## Evidence table with `Evidence`.'],
  [/^## Evidence has no evidence for /, 'evidence', EVIDENCE_WHY,
    () => 'Add one substantive ## Evidence table row for each acceptance criterion named in WHAT.'],
  [/^## State (?:section is missing|still contains template placeholders)/, 'state-section', STATE_WHY,
    () => `Restore ## State in the PR body from .github/groundwork/templates/state-section.md with a numeric checkpoint, fill .artifacts/checkpoint.json, then run ${CHECKPOINT}.`],
  [/^## State lists .* as proven without evidence/, 'state-section', STATE_WHY,
    () => 'Add the ## Evidence row for each criterion named in WHAT, or move it from Proven to Unproven in ## State.'],
  [/^## State has missing or empty fields/, 'state-section', STATE_WHY,
    () => `Keep a numeric checkpoint in the ## State heading, give every State field a text value under "fields" and a "journal" in .artifacts/checkpoint.json, then run ${CHECKPOINT}.`],
  [/^Spike PR must add/, 'spike-files', 'A Spike delivers exactly one decision record.',
    () => thenPushed('Make the single docs/decisions/N-<slug>.md addition named in WHAT the only change, then push.')],
  [/^Sync merge was not measured/, 'sync-unread', 'The sync merge could not be measured.', rerun],
  [/^Sync changed non-conflicted /, 'sync-conflict', 'The sync branch or its conflict declarations need repair.', followWhat],
  [/^Sync conflict `/, 'sync-conflict', 'The sync branch or its conflict declarations need repair.', editWhat],
  [/^Sync (?:conflict resolutions |has )/, 'sync-limit', 'The sync conflict resolutions exceed a size limit.',
    () => thenPushed('Reduce the conflict resolutions below the limit named in WHAT, or split the Epic work, then push.')],
  [/^Landing merged child PRs were not read/, 'landing-unread', 'Merged child PRs could not be read.', rerun],
  [/^Landing requires /, 'landing-plan', 'An Epic landing needs its plan file at the head SHA.', planNext],
  [/^Landing title `/, 'landing-title', 'The landing title must represent every merged child.', editWhat],
  [/^Child PR #/, 'child-title', 'Every merged child title must be a Conventional Commit.',
    () => thenRerun('Set the child PR title named in WHAT to a Conventional Commit, and update the landing title if its rank changes.')],
  [/^Landing (?:Release notes |body repeats|title or body|title or Release notes)/, 'landing-message',
    'The landing title and Release notes become the commit on main.', editWhat],
  [/^Pair base /, 'pair-base', 'The Epic pair targets the wrong base.', retarget],
  [/^Pair body contains a closing keyword/, 'pair-closing', 'A pair PR must not close its Epic automatically.',
    () => 'Remove the closing keyword from the PR body and use the required `Epic: #E` line.'],
  [/^Pair body needs exactly one line/, 'pair-body', 'The pair needs one visible Epic reference.',
    (facts) => `Edit the PR body to contain exactly one visible line \`Epic: #${numberOr(facts.pair?.epic, 'E')}\`.`],
  [/^Plan PR must/, 'plan-files', 'A plan PR may change only its Epic plan file.',
    (facts) => thenPushed(`Make docs/plans/${pairEpic(facts)}.md the only changed file, added or modified, then push.`)],
  [/^Epic #\d+ was not found/, 'epic-missing', 'The head branch names no existing Epic.',
    () => 'Close this PR, then open a new one from a branch that names an existing Epic.'],
  [/^Epic #\d+ is not open$/, 'epic-closed', 'A closed Epic cannot accept work on its child issues.',
    (facts) => thenRerun(`Ask the owner to reopen Epic #${epicNumber(facts)}.`)],
  [/^Epic #\d+ is not open/, 'epic-closed', 'A closed Epic cannot accept pair work.',
    (facts) => thenRerun(`Ask the owner to reopen Epic #${pairEpic(facts)}.`)],
  [/^Issue #\d+ must have type Epic/, 'epic-type', 'The pair must reference an Epic issue.',
    (facts) => thenRerun(`Run \`node scripts/agent/token.mjs exec -- gh issue edit ${pairEpic(facts)} --type Epic\`.`)],
  [/^Epic #\d+ was authored/, 'epic-author', 'Only a trusted Epic authorizes pair work.',
    () => 'Ask a trusted author to recreate the Epic, then close this PR and open a new one from the branch that names it.'],
  [/^Epic #\d+ needs its own valid accepted label/, 'epic-acceptance', 'The Epic itself needs owner acceptance.',
    (facts) => thenRerun(`Ask the owner to apply the accepted label to Epic #${pairEpic(facts)}.`)],
  [/^Epic #\d+ body is invalid/, 'epic-body', 'The Epic body violates the issue contract.',
    (facts) => thenRerun(`Edit Epic #${pairEpic(facts)} to fix the exact body error quoted in WHAT.`)],
  [/^Epic #\d+ has no owner-approved plan/, 'epic-plan', 'An unlisted Epic needs an owner-approved merged plan.', planNext],
  [/^Epic #\d+ has open plan PR/, 'epic-plan', 'An unlisted Epic cannot have another open plan PR.',
    (facts) => thenJudged(facts, `Ask the owner to approve the current head of plan PR #${numberOr(facts.gate?.epicPlan?.openPlanPr, 'N')}, then merge it into epic/${epicNumber(facts)}.`)],
  [/^Base epic\/\d+ has no open /, 'open-epic-prs', 'An unlisted Epic branch needs an open landing or plan PR.',
    (facts) => thenRerun(`Open the draft landing or plan PR for ${quote(facts.pr.baseRef)}.`)],
  [/^Landing PR #\d+ is missing recorded owner exceptions:/, 'owner-exceptions',
    'An issue/L landing needs current-head owner size and integrity exceptions.',
    (facts) => `Ask the owner to approve the current head of PR #${prNumber(facts)} in a new review with the line \`size-exception: LINES/FILES\` and a line \`integrity-exception: PATH\` for every refused file. An edited review does not count. `
      + 'The size and integrity refusals of this result give the values. Where there is none, write the changed lines and files of the PR, and `none` as PATH.'],
  [/^Issue #\d+ has \d+ sub-issues;/, 'grouping-issue', 'A grouping issue cannot be closed by a task PR.',
    () => 'Close this PR and claim one leaf sub-issue on its own issue/N branch instead.'],
];

export function matchErrorRow(error) {
  return ERROR_ROWS.find(([pattern]) => pattern.test(error)) ?? null;
}

function requiredPrUrl(facts) {
  const prUrl = facts.gate?.prUrl;
  if (typeof prUrl !== 'string' || prUrl.trim() === '') {
    throw new TypeError('evaluateMetadata requires facts.gate.prUrl');
  }
  return prUrl;
}

function itemForError(kind, facts, prUrl) {
  const issueUrl = facts.gate?.issueUrl;
  return ISSUE_KINDS.has(kind) && typeof issueUrl === 'string' && issueUrl.trim() !== '' ? issueUrl : prUrl;
}

export function errorToFailure(error, facts) {
  const prUrl = requiredPrUrl(facts);
  const row = matchErrorRow(error);
  if (!row) {
    return createFailure({ kind: 'metadata-error', what: error,
      why: 'PR metadata failed a required Gate rule.',
      next: thenRerun('Repair the metadata error in WHAT on the PR or its linked issue.'), item: prUrl });
  }
  const [, kind, why, next] = row;
  return createFailure({ kind, what: error, why, next: next(facts), item: itemForError(kind, facts, prUrl) });
}

const legacySet = (config) => new Set(config.legacyEpics ?? []);

function epicStateErrors(epic, facts) {
  const state = facts.gate?.epicState;
  if (state === 'open') return [];
  if (state === 'closed') return [`Epic #${epic} is not open`];
  return [`Epic #${epic} state could not be read`];
}

function epicPlanErrors(epic, facts) {
  const plan = facts.gate?.epicPlan;
  if (!plan || plan.epic !== epic || typeof plan.approved !== 'boolean'
    || (plan.openPlanPr !== null && !isPrNumber(plan.openPlanPr))) {
    return [`Epic #${epic} plan approval could not be read`];
  }
  const errors = [];
  if (!plan.approved) errors.push(`Epic #${epic} has no owner-approved plan`);
  // A sync PR only brings main into the Epic branch, so an open plan PR never holds it back.
  if (plan.openPlanPr !== null && facts.pair?.kind !== 'sync') errors.push(`Epic #${epic} has open plan PR #${plan.openPlanPr}`);
  return errors;
}

function hasTouchesLanding(issue, epic) {
  if (!ISSUE_TYPES.includes(issue.type)) return false;
  const touches = parseSections(normalizeIssueBody(issue.type, issue.body)).byName.Touches ?? '';
  return touches.split('\n').some((line) => {
    const cleaned = line.trim().replace(/^[-*][ \t]+/, '').replace(/^`(.*)`$/, '$1').trim();
    return cleaned === `lands epic/${epic}`;
  });
}

function isLegacyTaskLanding(facts, epic, config) {
  const { issue, pr } = facts;
  return Boolean(issue && legacySet(config).has(epic)
    && facts.gate?.epicBranchExists === true && pr.headRef === `issue/${issue.number}` && pr.baseRef === 'main'
    && hasTouchesLanding(issue, epic));
}

const GATE_POLICY = {
  honoursNoIssue: false,
  issueAcceptanceErrors(issue, facts, config) {
    if (isHotfixLane(issue, config) || isStandaloneTask(issue)) return [];
    const epic = nearestEpic(issue);
    if (!epic) return [noAcceptedAncestorError(issue)];
    const stateErrors = epicStateErrors(epic.number, facts);
    if (stateErrors.length > 0) return stateErrors;
    if (legacySet(config).has(epic.number)) {
      return hasLabel(epic.validLabels, ACCEPTED_LABEL) ? [] : [noAcceptedAncestorError(issue)];
    }
    return epicPlanErrors(epic.number, facts);
  },
  pairAcceptanceErrors(epic, facts, config) {
    if (legacySet(config).has(epic.number)) {
      return hasLabel(epic.validLabels, ACCEPTED_LABEL)
        ? [] : [`Epic #${epic.number} needs its own valid accepted label, applied by the owner`];
    }
    return epicPlanErrors(epic.number, facts);
  },
  epicBaseErrors(facts, config) {
    const { issue, pr } = facts;
    const epic = nearestEpic(issue);
    if (!epic) return [];
    if (typeof facts.gate?.epicBranchExists !== 'boolean') {
      return [`Branch epic/${epic.number} existence could not be read`];
    }
    if (isLegacyTaskLanding(facts, epic.number, config)) {
      const exceptions = facts.gate?.ownerExceptions;
      if (!Array.isArray(exceptions)) return [`Owner exceptions for landing PR #${pr.number} could not be read`];
      const missing = REQUIRED_LANDING_EXCEPTIONS.filter((item) => !exceptions.includes(item));
      return missing.length > 0
        ? [`Landing PR #${pr.number} is missing recorded owner exceptions: ${missing.join(', ')}`] : [];
    }
    const expected = facts.gate.epicBranchExists ? `epic/${epic.number}` : 'main';
    if (pr.baseRef === expected) return [];
    return [`Issue #${issue.number} belongs to an Epic; base must be ${quote(expected)}, not ${quote(pr.baseRef)}. Retarget with gh pr edit ${pr.number} --base ${expected}`];
  },
  openEpicPrErrors(facts, config) {
    const match = EPIC_HEAD.exec(facts.pr.baseRef ?? '');
    const epic = match ? Number(match[1]) : null;
    if (epic === null || legacySet(config).has(epic)) return [];
    const open = facts.gate?.openEpicPrs;
    if (!Array.isArray(open) || !open.every(isPrNumber)) return [`Open epic or plan PRs for epic/${epic} could not be read`];
    if (open.length === 0 && facts.pair?.kind !== 'plan') {
      return [`Base epic/${epic} has no open epic/${epic} or plan/${epic} PR`];
    }
    return [];
  },
  groupingIssueErrors(facts) {
    if (!facts.issue || !/^issue\/\d+$/.test(facts.pr.headRef ?? '')) return [];
    const count = facts.issue.subIssueCount;
    if (!Number.isInteger(count) || count < 0) return [`Issue #${facts.issue.number} sub-issue count could not be read`];
    return count > 0 ? [`Issue #${facts.issue.number} has ${count} sub-issues; grouping issues cannot be closed by a PR`] : [];
  },
};

// Read outside the policy: an exempt PR never asks it, and its merge can still close a baselined issue.
function baselineErrors({ issue, pair, baselinedRefs = [] }) {
  const linked = issue?.adoption === 'baselined' ? [issue.number] : [];
  const errors = [...new Set([...linked, ...baselinedRefs])].map((number) => `Issue #${number} is in the adoption baseline`);
  const epic = [nearestEpic(issue), pair?.issue].find((found) => found?.baselined || found?.adoption === 'baselined');
  return epic ? [...errors, `Epic #${epic.number} is in the adoption baseline`] : errors;
}

// Drops every repair that would edit or relabel what is baselined.
function withoutBaselinedRepairs(failures) {
  const has = (kind) => failures.some((failure) => failure.kind === kind);
  if (has('issue-baselined')) return failures.filter(({ kind }) => kind === 'issue-baselined' || !ISSUE_KINDS.has(kind));
  if (!has('epic-baselined')) return failures;
  return failures.filter(({ kind }) => kind === 'epic-baselined' || (kind !== 'issue-acceptance' && !kind.startsWith('epic-')));
}

function resolveLanding(facts, config, details) {
  const match = EPIC_HEAD.exec(facts.pr?.headRef ?? '');
  if (match) return { epic: Number(match[1]), task: null };
  if (details.startsWith('Exempt:') || !facts.issue) return null;
  const epic = nearestEpic(facts.issue);
  return epic && isLegacyTaskLanding(facts, epic.number, config)
    ? { epic: epic.number, task: facts.issue.number } : null;
}

export function evaluateMetadata(facts, config) {
  if (facts.eventName === MERGE_GROUP_EVENT) {
    return { name: 'metadata', conclusion: 'skip', failures: [], warnings: [], details: '', actions: [], landing: null };
  }
  requiredPrUrl(facts);
  const legacy = evaluateWithPolicy(facts, config, GATE_POLICY);
  const baseline = baselineErrors(facts);
  const failures = withoutBaselinedRepairs([...baseline, ...legacy.errors].map((error) => errorToFailure(error, facts)));
  // A refused PR must not read as exempt.
  const details = baseline.length > 0 && legacy.details.startsWith('Exempt:') ? '' : legacy.details;
  const result = gateResult('metadata', { failures, warnings: legacy.warnings, details });
  return { ...result, actions: legacy.actions, landing: resolveLanding(facts, config, legacy.details) };
}
