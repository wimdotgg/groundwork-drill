import { isValidAgent, isValidSessionId } from '../lib/issue-model.mjs';
import { sameLogin } from '../lib/trust.mjs';
import { gateResult } from './evaluate.mjs';
import { isList, isNullOr, isSha, isText, isTime, requirePrUrl } from './facts.mjs';
import { RERUN_STEP, createFailure, quote } from './guidance.mjs';

// Safe because Gate recomputes each update itself (scripts/gate/clean-update.mjs).
const CLEAN_BASE_UPDATE_KEEPS_EVIDENCE = true;
// Probe-dependent (A9): not observed yet, so every base change needs a fresh review (B13).
const BASE_CHANGE_KEEPS_EVIDENCE = false;

const REVIEWER_FORMAT = 'Reviewer: MODEL/HARNESS · session SESSION_ID';
const REVIEWER_LINE = /^Reviewer: (\S+) · session (\S+)$/;
const REVIEWED_KINDS = ['main', 'dependabot'];
const FOOTERS = ['ok', 'none', 'unreadable'];
const NOT_SESSION_CHARACTERS = /[^A-Za-z0-9._-]+/;
const EXEMPT_KINDS = {
  release: 'release PR: no second-agent review; the owner approval rule decides it',
  child: 'child PR into an epic branch: checks only, no second-agent review',
};

function postReview(prUrl) {
  const command = `node scripts/agent/token.mjs exec -- gh pr review ${prUrl} --comment --body-file review.md`;
  return `from a session other than the author's, run \`${command}\` with \`${REVIEWER_FORMAT}\` as the first line of review.md`;
}

// Most problems are repaired the same way: post a new comment review.
const posting = (what, why, lead) => ({ prUrl }) => ({ what, why, next: `${lead} ${postReview(prUrl)}.` });

function staleReason({ cleanBaseUpdateFrom, cleanUpdateStop }) {
  const rule = 'A review covers its own commit and the clean updates from the base that Gate can recompute.';
  const { commit, reason } = cleanUpdateStop ?? {};
  if (!isSha(commit) || !isText(reason)) return `${rule} Gate could not compute the update.`;
  const outcome = Array.isArray(cleanBaseUpdateFrom) ? 'The chain of clean updates ends at' : 'Gate could not compute them; it stopped at';
  return `${rule} ${outcome} ${quote(commit)}: ${quote(reason)}.`;
}

const PROBLEMS = {
  unread: () => ({
    what: 'The review facts could not be read',
    why: 'Gate never passes on a missing head, reviewer account, agent footer, review list, base-change time or base-update list.',
    next: RERUN_STEP,
  }),
  kind: ({ prKind }) => ({
    what: `Unknown PR kind ${quote(prKind)}`,
    why: 'Gate cannot tell whether this PR is exempt from the second-agent review.',
    next: 'Fix the PR kind that scripts/gate/main.mjs passes to the review evaluator.',
  }),
  footer: () => ({
    what: 'The PR body has no agent footer',
    why: 'Without the author session, a self-review cannot be ruled out.',
    next: "Put `Agent: MODEL/HARNESS · session SESSION_ID` with the author's session under a `---` line in the PR body.",
  }),
  'unreadable-footer': ({ prUrl }) => ({
    kind: 'review-footer',
    what: 'The agent footer of the PR body is ambiguous or malformed',
    why: 'Gate cannot tell which session wrote the PR, so a self-review cannot be ruled out.',
    next: 'Keep exactly one footer, as the last lines, outside comments and fences: the one of the session in the newest claim or takeover comment '
      + `on the PR (without such a comment, the session that opened it), with \`node scripts/agent/token.mjs exec -- gh pr edit ${prUrl} --body-file body.md\`.`,
  }),
  missing: posting('No second-agent review on this PR',
    'This PR needs a comment review by the agent App from another session.', 'For the first review,'),
  'wrong-author': posting('The reviewer line comes from an account other than the agent App',
    'Only reviews posted by the agent App count.', 'To post it as the agent App,'),
  pending: posting('The newest agent review is still pending',
    'A pending review is a draft that nobody submitted.', 'Leave the draft unsubmitted and post a new comment review:'),
  dismissed: posting('The newest agent review was dismissed',
    'A dismissed review no longer counts.', 'To replace the dismissed review,'),
  verdict: posting('The newest agent review is not a comment review',
    'Agents never approve or request changes; only a comment review counts.', 'To post a comment review,'),
  malformed: posting('The newest agent review has no valid reviewer line',
    `The first or last non-empty line must be exactly \`${REVIEWER_FORMAT}\`.`, 'To fix the identity line,'),
  conflict: (facts) => ({ kind: 'review-malformed', ...posting('The newest agent review has two different reviewer lines',
    'Gate cannot tell which session reviewed when the first and last lines disagree.', 'To post it with one reviewer line,')(facts) }),
  'wrong-session': (facts) => posting(`The newest agent review comes from the author session ${quote(facts.session)}`,
    'A self-review never counts.', 'For an independent review,')(facts),
  stale: (facts) => posting(`The newest agent review is not of the current head ${quote(facts.headSha)}`,
    staleReason(facts), 'To review the current head,')(facts),
  'base-changed': (facts) => ({ kind: 'review-stale', ...posting('The newest agent review is not newer than the last base change',
    'A base change alters what the PR merges into, so earlier evidence is void.', 'For a fresh review against the new base,')(facts) }),
};

function edgeLines(body) {
  const lines = String(body ?? '').split(/\r\n?|\n/).map((line) => line.trim()).filter(Boolean);
  return [lines.at(0) ?? '', lines.at(-1) ?? ''];
}

function reviewerSession(body) {
  const match = edgeLines(body)
    .map((line) => REVIEWER_LINE.exec(line))
    .find((found) => found && isValidAgent(found[1]) && isValidSessionId(found[2]));
  return match?.[2] ?? null;
}

// A malformed line that names the author still marks a self-review, so it voids a valid line at the other end.
function lineProblem(body, session) {
  const claims = edgeLines(body).filter((line) => line.startsWith('Reviewer:'));
  if (claims.some((line) => line.split(NOT_SESSION_CHARACTERS).includes(session))) return 'wrong-session';
  if (new Set(claims).size > 1) return 'conflict';
  return reviewerSession(body) === null ? 'malformed' : null;
}

function headProblem(review, { headSha, keptCommits, keepsCleanUpdate }) {
  if (review.commitId === headSha) return null;
  // Without its commit, a review that a clean base update keeps cannot be told from a stale one.
  if (keptCommits === null || (keepsCleanUpdate && !isSha(review.commitId))) return 'unread';
  return keptCommits.includes(review.commitId) ? null : 'stale';
}

function baseProblem(review, voidedAt) {
  if (voidedAt === null) return null;
  return Date.parse(review.submittedAt) > Date.parse(voidedAt) ? null : 'base-changed';
}

/** Why an agent review does not count, or null when it does. */
function problemOf(review, context) {
  if (review.state === 'PENDING') return 'pending';
  if (review.state === 'DISMISSED') return 'dismissed';
  if (review.state !== 'COMMENTED') return 'verdict';
  return lineProblem(review.body, context.session) ?? headProblem(review, context) ?? baseProblem(review, context.voidedAt);
}

function newestOf(reviews) {
  // A pending review has no submission time, so it counts as the oldest.
  const submitted = (review) => Date.parse(review.submittedAt) || 0;
  return reviews.reduce((newest, review) => (submitted(review) >= submitted(newest) ? review : newest));
}

function problemAmong(reviews, { agent, ...context }) {
  // A thread reply is a comment review with an empty body; it says nothing about why no review counts.
  const isReply = (review) => review.state === 'COMMENTED' && String(review.body ?? '').trim() === '';
  const byAgent = reviews.filter((review) => sameLogin(review.author, agent) && !isReply(review));
  if (byAgent.length === 0) return reviews.some((review) => reviewerSession(review.body) !== null) ? 'wrong-author' : 'missing';
  if (byAgent.some((review) => problemOf(review, context) === null)) return null;
  return problemOf(newestOf(byAgent), context);
}

function keptCommitsOf(cleanBaseUpdateFrom, keepsEvidence) {
  if (!keepsEvidence || (cleanBaseUpdateFrom ?? null) === null) return [];
  return isList(cleanBaseUpdateFrom, isSha) ? cleanBaseUpdateFrom : null;
}

const hasReadTime = ({ submittedAt = null, state }) => (submittedAt === null ? state === 'PENDING' : isTime(submittedAt));
const isOptionalText = (value) => typeof (value ?? '') === 'string';
const isReview = (review) => typeof review === 'object' && review !== null && !Array.isArray(review)
  && [review.author, review.body, review.state].every(isOptionalText) && hasReadTime(review);

function footerProblem({ footer, session, prKind }) {
  if (!FOOTERS.includes(footer)) return 'unread';
  const sessionFits = footer === 'ok' ? isText(session) && isValidSessionId(session) : session === null;
  if (!sessionFits) return 'unread';
  if (footer === 'unreadable') return 'unreadable-footer';
  // Only a Dependabot PR may lack a footer: it has no author session to exclude.
  return footer === 'none' && prKind !== 'dependabot' ? 'footer' : null;
}

function problemWith(facts, keeps) {
  const { headSha, reviews, session, agent, prKind, cleanBaseUpdateFrom, baseChangedAt } = facts;
  if (!REVIEWED_KINDS.includes(prKind)) return 'kind';
  if (!isSha(headSha) || !isText(agent) || !isList(reviews, isReview) || !isNullOr(baseChangedAt, isTime)) return 'unread';
  const footerReason = footerProblem(facts);
  if (footerReason !== null) return footerReason;
  const keptCommits = keptCommitsOf(cleanBaseUpdateFrom, keeps.cleanUpdate);
  const voidedAt = keeps.baseChange ? null : baseChangedAt;
  return problemAmong(reviews, { headSha, session, agent, keptCommits, keepsCleanUpdate: keeps.cleanUpdate, voidedAt });
}

export function evaluateReview(facts, keepsAfterUpdate = CLEAN_BASE_UPDATE_KEEPS_EVIDENCE, keepsAfterBaseChange = BASE_CHANGE_KEEPS_EVIDENCE) {
  const { prKind, prUrl } = facts;
  requirePrUrl(prUrl, 'evaluateReview');
  if (typeof prKind === 'string' && Object.hasOwn(EXEMPT_KINDS, prKind)) {
    return { name: 'review', conclusion: 'skip', failures: [], warnings: [], details: EXEMPT_KINDS[prKind] };
  }
  const problem = problemWith(facts, { cleanUpdate: keepsAfterUpdate === true, baseChange: keepsAfterBaseChange === true });
  if (problem === null) return gateResult('review', { details: 'a second-agent review counts for the current head' });
  const failure = createFailure({ kind: `review-${problem}`, ...PROBLEMS[problem](facts), item: prUrl });
  return gateResult('review', { failures: [failure] });
}
