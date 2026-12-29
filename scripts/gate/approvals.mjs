import { viewGap } from '../lib/approval-view.mjs';
import { sameLogin } from '../lib/trust.mjs';
import { gateResult } from './evaluate.mjs';
import { isList, isNullOr, isSha, isText, isTime, requirePrUrl } from './facts.mjs';
import { RERUN_STEP, configStep, createFailure, quote } from './guidance.mjs';

const NAME = 'approvals';
// Probe-dependent (A9): not observed yet whether an approval may survive a base change, so none does.
const BASE_CHANGE_KEEPS_EVIDENCE = false;
const UNDECIDED_STATES = ['COMMENTED', 'PENDING'];
const UNREAD = {
  why: 'The reviews, head, accounts, author or last base change could not be read, and Gate never passes on missing evidence.',
  next: RERUN_STEP,
};
const UNLISTED_COMMITS = {
  why: 'GitHub lists at most 250 commits of a PR, so nobody can tell who wrote the others.',
  next: 'Close this PR and open a new one for a new issue, with the same change in fewer than 250 commits.',
};

const VIEW_PROBLEMS = {
  unread: (sha, commitId) => `Which commits the owner had in view could not be read from the branch activity; GitHub names ${quote(commitId)}.`,
  uncomputed: (sha) => `The owner had ${quote(sha)} in view, and whether only clean base updates lead from it to the head could not be computed.`,
  unkept: (sha) => `The owner had ${quote(sha)} in view, not the current head. Only a clean base update keeps an approval.`,
};
const NEEDED_KINDS = ['protected', 'adoption', 'major-update', 'size', 'integrity'];
const isNeeded = (entry) => NEEDED_KINDS.includes(entry?.kind) && isText(entry.item);
const isReview = (review) => ['author', 'state', 'commitId'].every((key) => isNullOr(review?.[key], isText));

// Reviews submitted at the same time cannot be ordered, so all of them are returned.
function newestDecisions(reviews, owner) {
  const decisions = reviews.filter((review) => sameLogin(review.author, owner) && !UNDECIDED_STATES.includes(review.state));
  // An unreadable time could belong to the newest review, so then the reviews are unread (null).
  if (!decisions.every((review) => isTime(review.submittedAt))) return null;
  const newest = Math.max(...decisions.map((review) => Date.parse(review.submittedAt)));
  return decisions.filter((review) => Date.parse(review.submittedAt) === newest);
}

function approveStep(prUrl, headSha) {
  return `Ask the owner to open ${prUrl}/files and choose Submit review, Approve, Submit review on head ${quote(headSha)}.`;
}

/** Why an owner decision does not count for the head, or null when it does. Exception lines count under the same condition. */
export function approvalProblem(decision, facts, keepsBaseChange = BASE_CHANGE_KEEPS_EVIDENCE) {
  const { baseChangedAt } = facts;
  if (decision.state !== 'APPROVED') return `The newest owner review is ${quote(decision.state)}, which voids any earlier approval.`;
  // An unread base change compares as false, so it voids too.
  if (!keepsBaseChange && baseChangedAt !== null && !(Date.parse(decision.submittedAt) > Date.parse(baseChangedAt))) {
    return `The owner approved before the base of this PR changed at ${quote(baseChangedAt)}.`;
  }
  // GitHub's commit_id decides nothing here: it moves with a push. givenFor holds what the owner had in view.
  const gap = viewGap(decision.givenFor, facts);
  return gap && VIEW_PROBLEMS[gap.problem](gap.sha, decision.commitId);
}

// An approval covers the whole PR, so one reason applies to every needed item.
function refusal(input, keepsBaseChange) {
  const { pr, prUrl, headSha, reviews, owner, agent, baseChangedAt } = input;
  if (!isSha(headSha) || ![pr?.author, owner, agent].every(isText) || !isList(reviews, isReview)) return UNREAD;
  // A null base change says the base never changed.
  if (!isNullOr(baseChangedAt, isTime)) return UNREAD;
  if (sameLogin(owner, agent)) {
    return {
      why: 'The owner and agent accounts are the same login, so the agent could approve itself.',
      next: configStep('sets `accounts.owner` and `accounts.agent` in `.github/groundwork/config.json` to different logins'),
    };
  }
  if (sameLogin(pr.author, owner)) {
    return { why: 'The PR author is the owner, and a self-approval does not count.', next: 'Close this PR and have the agent account open the same change as a new PR.' };
  }
  const decisions = newestDecisions(reviews, owner);
  if (!decisions) return UNREAD;
  const next = approveStep(prUrl, headSha);
  if (decisions.length === 0) return { why: 'No approval by the owner is recorded; reviews by other accounts do not count.', next };
  const why = decisions.map((decision) => approvalProblem(decision, input, keepsBaseChange)).find(Boolean);
  return why ? { why, next } : null;
}

export function evaluateApprovals(input, baseChangeKeepsEvidence = BASE_CHANGE_KEEPS_EVIDENCE) {
  const { needed, hasUnlistedCommits, prUrl } = input;
  requirePrUrl(prUrl, 'evaluateApprovals');
  if (!isList(needed, isNeeded)) {
    const what = 'The items that need owner approval are unknown';
    return gateResult(NAME, { failures: [createFailure({ kind: 'approval-unread', what, ...(hasUnlistedCommits ? UNLISTED_COMMITS : UNREAD), item: prUrl })] });
  }
  const reason = refusal(input, baseChangeKeepsEvidence === true);
  const failures = reason ? needed.map(({ kind, item }) => createFailure({
    kind: `approval-${kind}`, what: `No current owner approval for ${kind} ${quote(item)}`, ...reason, item: prUrl,
  })) : [];
  return gateResult(NAME, { failures, details: `${needed.length} items need owner approval.` });
}
