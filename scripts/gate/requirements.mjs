// Says which rules a PR must pass, which items need the owner and which recorded exceptions count. Pure.
import { isReleasePull } from '../ci/pr-metadata.mjs';
import { isTrustedAuthor, resolveActor, sameLogin } from '../lib/trust.mjs';
import { approvalProblem } from './approvals.mjs';
import { gateResult } from './evaluate.mjs';
import { isList, isNullOr, isSha, isText, isTime, requirePrUrl } from './facts.mjs';
import { RERUN_STEP, createFailure, quote, retargetStep, thenPushed } from './guidance.mjs';
import { CODE, SEEN, viewLines } from './visibility.mjs';

const DEPENDABOT = 'dependabot[bot]';
const EPIC_BASE = /^epic\/([1-9]\d*)$/;
const PLAN_FILE = /^docs\/plans\/([1-9]\d*)\.md$/;
const PLAN_WRITERS = ['plan', 'sync'];
const KINDS = ['main', 'dependabot', 'release', 'child'];
const REVIEWED_KINDS = ['main', 'dependabot'];
const COMMON_EVALUATORS = ['base', 'metadata', 'approvals', 'checks', 'size', 'integrity'];
export const MAX_LISTED_COMMITS = 250;
const MINOR_UPDATES = ['patch', 'minor'];
const FIXED_PATHS = ['/.github/', '/.groundwork/', '/docs/plans/', 'AGENTS.md', 'CODEOWNERS'];
const SEGMENT = String.raw`(?!\.{1,2}(?:/|$))(?:[^/*?\[\]{}\\!]|\*(?!\*))+`;
const SUPPORTED_PATTERN = new RegExp(`^/?${SEGMENT}(?:/${SEGMENT})*/?$`);
const REGEX_SPECIAL = /[\\.+^$()|]/g;
const EVERY_PATH = /(?:)/;
const EXCEPTION_LINES = { size: /^size-exception: (\d+\/\d+)[ \t]*$/, integrity: /^integrity-exception: (\S(?:.*\S)?)[ \t]*$/ };
const RAW_TAG = /<\/?[a-z]/i;
const UNDECIDED_STATES = ['COMMENTED', 'PENDING'];

export const isReleaseApp = (login, config) => sameLogin(login, resolveActor('app:release', config));

export function pullKind(pull, config) {
  const { author, baseRef } = pull;
  if (!isText(author)) return 'unknown';
  if (isReleaseApp(author, config)) return releaseAppKind(pull, config);
  if (sameLogin(author, DEPENDABOT)) return 'dependabot';
  if (EPIC_BASE.test(baseRef)) return 'child';
  return baseRef === 'main' ? 'main' : 'unknown';
}

export function requiredEvaluators({ kind, landing }) {
  const review = REVIEWED_KINDS.includes(kind) ? ['review'] : [];
  return [...COMMON_EVALUATORS, ...review, ...(landing === null ? [] : ['landing'])];
}

// The sweep syncs an Epic branch as the release App. It is a child like any other sync, so the metadata rule measures what it brings.
const isKeeperSync = ({ headRef, headRepo, baseRef, repo }) => sameLogin(headRepo, repo)
  && EPIC_BASE.test(baseRef) && headRef === `sync/${epicOf(baseRef)}`;

function releaseAppKind(pull, config) {
  if (isReleasePull(pull, config)) return 'release';
  return isKeeperSync(pull) ? 'child' : 'unknown';
}

const isChangedFile = (file) => isText(file?.filename) && isNullOr(file.previousFilename, isText);
const epicOf = (baseRef) => EPIC_BASE.exec(baseRef)?.[1];
const namesOf = ({ filename, previousFilename }) => [filename, previousFilename].filter((name) => name !== null);

function dependabotBaseProblems({ kind, pr, prUrl }) {
  if (kind !== 'dependabot' || pr.baseRef === 'main') return [];
  return [{
    kind: 'base-dependabot',
    what: `Dependabot PR targets ${quote(pr.baseRef)}, not main`,
    why: 'Dependency updates go to main, also when they close a Chore of an Epic.',
    next: retargetStep(prUrl, 'main'),
  }];
}

function writesPlans({ pair, pr }) {
  return PLAN_WRITERS.some((writer) => pair?.kind === writer && pr.headRef === `${writer}/${epicOf(pr.baseRef)}`);
}

/** Returns the plan files among the changed files that this PR may not change, or null when it may change them all. */
function planGuard({ kind, pair, pr }) {
  // docs/plans/README.md is no plan, so any task may edit it.
  if (kind === 'child') return writesPlans({ pair, pr }) ? null : (files) => files.flatMap(namesOf).filter((name) => PLAN_FILE.test(name));
  // A landing brings the plan of its Epic.
  if (kind !== 'main' || EPIC_BASE.test(pr.headRef)) return null;
  // The exact revert of a landing removes its plan file; the path is protected, so the owner still approves it.
  return (files) => files.filter((file) => file.status !== 'removed').flatMap(namesOf).filter((name) => PLAN_FILE.test(name));
}

function planProblems({ kind, pair, pr, files }) {
  const barredPlans = planGuard({ kind, pair, pr });
  if (barredPlans === null) return [];
  if (!isList(files, isChangedFile)) {
    return [{ kind: 'base-unread', what: 'The changed files could not be read', why: 'Gate never passes on missing evidence.', next: RERUN_STEP }];
  }
  return barredPlans(files).map((name) => ({
    kind: 'base-plan',
    what: `A PR into ${quote(pr.baseRef)} changes plan file ${quote(name)}`,
    why: 'Only plan/E edits a plan file, and sync/E brings it from main.',
    next: thenPushed(`Restore that file as ${quote(pr.baseRef)} has it and push, or change the plan through ${quote(`plan/${epicOf(pr.baseRef) ?? PLAN_FILE.exec(name)[1]}`)}.`),
  }));
}

function kindProblems({ kind, isRetargeted, isReleaseApp: byReleaseApp, pr, prUrl }) {
  if (KINDS.includes(kind)) return [];
  if (byReleaseApp) return [{
    kind: 'base-release',
    what: `The release App opened a PR from ${quote(pr.headRef)} into ${quote(pr.baseRef)}`,
    why: 'It is trusted only for release PRs, from a release-please branch of this repository into main, and for sync PRs, from sync/N of this repository into epic/N.',
    next: `Close it with \`node scripts/agent/token.mjs exec -- gh pr close ${prUrl}\`.`,
  }];
  if (isRetargeted) return [];
  return [{
    kind: 'base-kind',
    what: `Gate has no rules for a PR into ${quote(pr.baseRef)}`,
    why: 'Only release, Dependabot, epic child and main PRs are accepted.',
    next: retargetStep(prUrl, 'main'),
  }];
}

export function evaluateBase(input) {
  const { prUrl } = input;
  requirePrUrl(prUrl, 'evaluateBase');
  const problems = [kindProblems, dependabotBaseProblems, planProblems].flatMap((rule) => rule(input));
  return gateResult('base', { failures: problems.map((problem) => createFailure({ ...problem, item: prUrl })) });
}

// A form this does not support protects every file, and owners are not read: over-protecting is the safe side.
function pathMatcher(pattern) {
  if (!SUPPORTED_PATTERN.test(pattern)) return EVERY_PATH;
  const body = pattern.replace(/^\/|\/$/g, '').replace(REGEX_SPECIAL, '\\$&').replaceAll('*', '[^/]*');
  const start = pattern.startsWith('/') ? '^' : '(?:^|/)';
  const end = pattern.endsWith('/') ? '/' : '(?:/|$)';
  return new RegExp(`${start}${body}${end}`, 'i');
}

const codeownerPatterns = (codeowners) => codeowners.split(/\r\n?|\n/)
  .map((line) => line.trim().split(/\s+/)[0])
  .filter((pattern) => pattern !== '' && !pattern.startsWith('#'));

const need = (kind, item) => ({ kind, item });

function protectedNeeds({ files, codeowners }, config) {
  const matchers = [...FIXED_PATHS, ...codeownerPatterns(codeowners), ...config.protected].map(pathMatcher);
  const names = new Set(files.flatMap(namesOf));
  return [...names].filter((name) => matchers.some((matcher) => matcher.test(name))).map((name) => need('protected', name));
}

function adoptionNeeds(commitAuthors, config) {
  const outside = commitAuthors.filter((login) => !isTrustedAuthor({ login, kind: 'pull-request' }, config));
  const names = new Set(outside.map((login) => (isText(login) ? login : 'unknown author')));
  return [...names].map((name) => need('adoption', name));
}

function majorNeeds({ kind, updateType }, config) {
  if (kind !== 'dependabot' || config.dependency.majorApproval === 'off' || MINOR_UPDATES.includes(updateType)) return [];
  return [need('major-update', `${isText(updateType) ? updateType : 'unclassified'} dependency update`)];
}

const hasReadFiles = ({ files, changedFiles, codeowners }) => isList(files, isChangedFile)
  && Number.isSafeInteger(changedFiles) && files.length >= changedFiles && typeof codeowners === 'string';

// An empty list is one that was not looked up: a PR always has a commit.
const hasReadAuthors = ({ commitAuthors }) => isList(commitAuthors, (login) => typeof login === 'string')
  && commitAuthors.length > 0 && commitAuthors.length < MAX_LISTED_COMMITS;

export function neededApprovals(facts, config) {
  const { kind, pair, landing } = facts;
  if (!KINDS.includes(kind) || pair === undefined || landing === undefined) return undefined;
  // A plan PR is the one child the owner approves, for its plan file.
  if (kind === 'child' && pair?.kind !== 'plan') return [];
  if (!hasReadFiles(facts)) return undefined;
  if (kind === 'child') return protectedNeeds(facts, config);
  // A landing needs the owner anyway, so unread commit authors cannot let it pass without them.
  const authorsRead = hasReadAuthors(facts);
  if (!authorsRead && landing === null) return undefined;
  return [
    ...protectedNeeds(facts, config),
    ...(kind === 'release' ? [need('protected', 'release PR')] : []),
    ...(landing === null ? [] : [need('protected', 'Epic landing')]),
    ...adoptionNeeds(authorsRead ? facts.commitAuthors : [], config),
    ...majorNeeds(facts, config),
  ];
}

const isReview = (review) => ['author', 'state', 'commitId'].every((key) => isNullOr(review?.[key], isText))
  && typeof (review.body ?? '') === 'string';

// Reviews submitted at the same time cannot be ordered, so all of them are returned; null means unread.
function newestDecisions(reviews, owner) {
  const decisions = reviews.filter((review) => sameLogin(review.author, owner) && !UNDECIDED_STATES.includes(review.state));
  if (!decisions.every((review) => isTime(review.submittedAt))) return null;
  const newest = Math.max(...decisions.map((review) => Date.parse(review.submittedAt)));
  return decisions.filter((review) => Date.parse(review.submittedAt) === newest);
}

/** Keeps the text of a nested or unclosed comment, so a tag in it still counts. */
function withoutComments(line) {
  const [before, ...parts] = line.split('<!--');
  return before + parts.map((part) => (part.includes('-->') ? part.slice(part.indexOf('-->') + 3) : part)).join('');
}

/** The lines a reader sees whole, as the reviewer's own plain text. */
function ownLines(body) {
  const lines = [];
  for (const { line, view } of viewLines(body)) {
    if (view === SEEN) lines.push(line);
    // What follows a raw HTML tag may stand in a quote or be struck through, which the views do not tell.
    else if (view !== CODE && RAW_TAG.test(withoutComments(line))) break;
  }
  return lines;
}

// Every tied review has to name an item, because any of them may be the newest.
// Somebody else may have written the lines of an edited review, so it names none; its approval stands.
function namedItems(reviews, pattern) {
  const [first = [], ...others] = reviews.map((review) => ownLines(review.isUnedited === true ? review.body ?? '' : '').flatMap((line) => pattern.exec(line)?.[1] ?? []));
  return [...new Set(first)].filter((item) => others.every((items) => items.includes(item)));
}

export function recordedExceptions({ reviews, headSha, number, owner, cleanBaseUpdateFrom, baseChangedAt }) {
  if (!isSha(headSha) || !Number.isInteger(number) || !isText(owner) || !isList(reviews, isReview)) return null;
  const decisions = newestDecisions(reviews, owner);
  if (!decisions) return null;
  const countsForHead = decisions.every((review) => approvalProblem(review, { headSha, cleanBaseUpdateFrom, baseChangedAt }) === null);
  const exceptionFor = (pattern) => {
    const items = countsForHead ? namedItems(decisions, pattern) : [];
    return items.length === 0 ? null : { grantedBy: decisions[0].author, commitId: headSha, headSha, prNumber: number, items };
  };
  const size = exceptionFor(EXCEPTION_LINES.size);
  const integrity = exceptionFor(EXCEPTION_LINES.integrity);
  const names = Object.entries({ size, integrity }).filter(([, exception]) => exception).map(([name]) => name);
  return { size, integrity, names };
}
