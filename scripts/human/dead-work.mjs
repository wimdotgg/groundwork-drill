import { requireGateFolder } from '../lib/gate-folder.mjs';
import { leaseState, parseClaimCommit, parseFooter } from '../lib/issue-model.mjs';
import { hasMarker, hasMarkerLine } from '../lib/markdown.mjs';
import { isTrustedAuthor, normalizeLabel, sameLogin } from '../lib/trust.mjs';
import { checksOf, hiddenApps, hoursSince, judge, lastPush, loginOf, newestOf, rulesReader } from './work-facts.mjs';

requireGateFolder();
const { evaluateApprovals } = await import('../gate/approvals.mjs');

/** @typedef {{ number: number, title: string, html_url: string, user: { login: string } }} Subject */
/**
 * `subject.title` is raw GitHub text and not fenced: whoever prints a row fences it first.
 * `since` null means the age is unknown. `urls` are the issue and PR that the row stands for.
 * @typedef {{ kind: string, number: number, since: string|null, subject: Subject, subjectKind: 'issue'|'pull-request', urls: string[],
 *   evidence: string, next: string, by?: 'owner' }} Row
 */

const WRAPPER = 'node scripts/agent/token.mjs exec --';
const KINDS = ['stale-draft', 'branch-without-pr', 'stalled-pr', 'stalled-green-child', 'approved-landing'];
const LANE_BRANCH = /^(issue|epic)\/(\d+)$/;
const EPIC_BRANCH = /^epic\/\d+$/;
// Seen with and without the prefix that the query names.
const ISSUE_REF = /^(?:issue\/)?(\d+)$/;

const claimStep = (number) => `${WRAPPER} node scripts/agent/claim.mjs ${number} --session SESSION_ID --agent MODEL/HARNESS`;
const resumeStep = (number) => `${WRAPPER} node scripts/agent/resume.mjs ${number} --session SESSION_ID`;
const asksQuestion = (labels) => labels.some(({ name }) => normalizeLabel(name) === 'needs-decision');
const isAgent = (author, config) => sameLogin(loginOf(author), config.accounts.agent);
const isStale = (time, { now, config }) => hoursSince(time, now) >= config.staleHours;
export { WRAPPER, asksQuestion, claimStep, isStale, resumeStep };

// When the approval counts, the newest owner decision is an approval, so that one gives the age.
function approvedAt({ url, author, headRefOid, reviews }, { accounts: { owner, agent } }) {
  // This only lists a landing as waiting: Gate decides whether the approval counts, so the commit GitHub names is enough here.
  const decisions = reviews.nodes.map((review) => ({ author: loginOf(review.author) || null, state: review.state,
    commitId: review.commit?.oid ?? null, givenFor: review.commit ? [review.commit.oid] : null, submittedAt: review.submittedAt }));
  const { conclusion } = evaluateApprovals({
    needed: [{ kind: 'protected', item: 'landing' }], prUrl: url, headSha: headRefOid, pr: { author: loginOf(author) },
    owner, agent, reviews: decisions, cleanBaseUpdateFrom: [], baseChangedAt: null,
  });
  if (conclusion !== 'pass') return null;
  return newestOf(decisions.filter((review) => sameLogin(review.author, owner) && review.state === 'APPROVED').map(({ submittedAt }) => submittedAt));
}

// The age known before the checks and the last push are read; null means the PR cannot be dead work.
function knownSince(pull, { defaultBranch, config }) {
  if (pull.lane === 'epic') return !pull.isDraft && pull.baseRefName === defaultBranch ? approvedAt(pull, config) : null;
  if (pull.isDraft) return pull.agentAt ?? pull.createdAt;
  return newestOf([pull.timelineItems.nodes[0]?.createdAt ?? pull.createdAt, pull.agentAt]);
}

// The author writes the footer, so only a trusted one gets a session printed.
function sessionOf({ author, body }, config) {
  const footer = isTrustedAuthor({ login: loginOf(author), kind: 'pull-request' }, config) ? parseFooter(body) : null;
  return `session ${footer?.session ?? 'unknown'}`;
}

function describePull(node, { issues, defaultBranch, config }) {
  const [, lane, digits] = LANE_BRANCH.exec(node.headRefName) ?? [];
  const agentAt = newestOf(node.comments.nodes.filter(({ author }) => isAgent(author, config)).map(({ createdAt }) => createdAt));
  const pull = {
    ...node, lane, task: Number(digits), issue: issues.get(Number(digits)), agentAt,
    session: sessionOf(node, config),
    isReleased: node.isDraft && hasMarkerLine(node.body, 'released'),
  };
  return { ...pull, since: knownSince(pull, { defaultBranch, config }) };
}

function leaseExpired({ agentAt, createdAt }, { config, now }) {
  const lease = { draft: true, released: false, lastAgentCommentAt: agentAt, createdAt };
  return leaseState(lease, { config, now }).expired;
}

function isCandidate(pull, context) {
  if (!pull.lane || pull.isReleased || pull.isInMergeQueue) return false;
  if (asksQuestion(pull.labels.nodes) || asksQuestion(pull.issue?.labels ?? [])) return false;
  return pull.since !== null && isStale(pull.since, context) && (!pull.isDraft || leaseExpired(pull, context));
}

function openBranches({ branches, pulls, issues }) {
  const withPull = new Set(pulls.map(({ headRefName }) => headRefName));
  return branches.map(({ name, target }) => ({ number: Number(ISSUE_REF.exec(name)?.[1]), target }))
    .map((branch) => ({ ...branch, issue: issues.get(branch.number) }))
    .filter(({ number, issue }) => issue && !asksQuestion(issue.labels) && !withPull.has(`issue/${number}`));
}

/** The open pull requests of this repository, and the ones and the claimed branches that may be dead work once their details are read. */
export function surveyWork({ openIssues, overview }, { config, now }) {
  const issues = new Map(openIssues.map((issue) => [issue.number, issue]));
  const pulls = overview.pulls.filter(({ isCrossRepository }) => !isCrossRepository)
    .map((node) => describePull(node, { issues, defaultBranch: overview.defaultBranch, config }));
  const candidates = pulls.filter((pull) => isCandidate(pull, { config, now }));
  return { pulls, candidates, branches: openBranches({ branches: overview.branches, pulls, issues }) };
}

function branchRow({ number, issue, target }, details, context) {
  if (details[`h${number}`].nodes.some(({ isCrossRepository }) => !isCrossRepository)) return null;
  const commit = parseClaimCommit(target.message);
  const claim = commit?.number === number ? commit : null;
  const pointers = details[`i${number}`].comments.nodes.filter(({ author, body }) => isAgent(author, context.config) && hasMarker(body, 'claim'));
  const since = newestOf(pointers.map(({ createdAt }) => createdAt)) ?? (claim ? target.committedDate : null);
  if (since && !isStale(since, context)) return null;
  const next = `fill .github/groundwork/templates/pull-request.md (Closes #${number}, State, your own Agent footer) into a file, then `
    + `${WRAPPER} gh pr create --draft --head issue/${number} --base <base> --title "<title>" --body-file <file> && ${claimStep(number)}`;
  const evidence = `session ${claim?.session ?? 'unknown'}`;
  return { kind: 'branch-without-pr', number, since, subject: issue, subjectKind: 'issue', urls: [issue.html_url], evidence, next };
}

function syncStep(epic, pulls) {
  const open = pulls.find(({ headRefName, baseRefName }) => headRefName === `sync/${epic}` && baseRefName === `epic/${epic}`);
  if (open) return `finish the open sync PR #${open.number}, then ${WRAPPER} gh pr merge ${open.number} --merge`;
  return `git fetch origin && git switch -c sync/${epic} origin/epic/${epic} && ${WRAPPER} git merge origin/main && `
    + `${WRAPPER} git push origin sync/${epic} && ${WRAPPER} gh pr create --head sync/${epic} --base epic/${epic} --title "<title>" --body-file <file>, `
    + `then ${WRAPPER} gh pr merge <PR> --merge`;
}

const unreadStep = (number) => `the App of a required check could not be read, so nothing is known to be broken: ${WRAPPER} gh pr checks ${number}`;

function landingStep({ number, task }, { problems, unread, isGreen, needsSync }, pulls) {
  if (needsSync) return syncStep(task, pulls);
  if (unread.length > 0 && problems.length === 0) return unreadStep(number);
  if (isGreen) return `${WRAPPER} gh pr merge ${number} --auto --squash --subject "<title> (#${number})" --body "<release notes or empty>"`;
  return `${WRAPPER} gh pr checks ${number}, then repair through a child of #${task}`;
}

function landingState(pull, verdict, pulls) {
  if (!verdict.isGreen && verdict.problems.length + verdict.unread.length === 0) return null;
  const evidence = [pull.session, ...(verdict.isGreen ? ['green'] : [...verdict.problems, ...verdict.unread])].join('; ');
  return { kind: 'approved-landing', evidence, next: landingStep(pull, verdict, pulls) };
}

function brokenState({ number, task, session }, problems) {
  const next = `${WRAPPER} gh pr ready ${number} --undo && ${claimStep(task)} && ${resumeStep(task)}, then repair the PR`;
  return { kind: 'stalled-pr', evidence: [session, ...problems].join('; '), next };
}

function greenState({ number, task, session, headRefOid }) {
  const next = `${WRAPPER} gh pr merge ${number} --squash --match-head-commit ${headRefOid} && `
    + `${WRAPPER} node scripts/agent/release.mjs ${task} --merged --session SESSION_ID`;
  return { kind: 'stalled-green-child', evidence: `${session}; head ${headRefOid}`, next };
}

function readyState(pull, { problems, unread, isGreen }, context) {
  if (problems.length + unread.length > 0 && !leaseExpired(pull, context)) return null;
  if (problems.length > 0) return brokenState(pull, [...problems, ...unread]);
  if (unread.length > 0) return { kind: 'stalled-pr', evidence: [pull.session, ...unread].join('; '), next: unreadStep(pull.number) };
  return isGreen && EPIC_BRANCH.test(pull.baseRefName) ? greenState(pull) : null;
}

// The last push costs a request, so it is read only for a PR that every other fact already calls dead work.
async function stalledState(pull, verdict, context) {
  const state = readyState(pull, verdict, context);
  const checkedAt = newestOf([pull.since, pull.checks.newestAt]);
  if (!state || !isStale(checkedAt, context)) return null;
  const since = newestOf([checkedAt, await lastPush(pull, context)]);
  return isStale(since, context) ? { ...state, since } : null;
}

async function stateOf(pull, { details, pulls }, context) {
  if (pull.checks.isRunning) return null;
  if (pull.isDraft) return { kind: 'stale-draft', evidence: pull.session, next: `${claimStep(pull.task)} && ${resumeStep(pull.task)}` };
  const rules = await context.rulesOf(pull.baseRefName);
  const verdict = judge(pull.number, details, { ...rules, apps: await hiddenApps(pull, details, { ...context, required: rules.required }) });
  if (!verdict) return null;
  return pull.lane === 'epic' ? landingState(pull, verdict, pulls) : stalledState(pull, verdict, context);
}

async function pullRow(candidate, work, context) {
  const pull = { ...candidate, checks: checksOf(candidate.number, work.details) };
  const { number, title, url, author, since, task, issue } = pull;
  const state = await stateOf(pull, work, context);
  if (!state) return null;
  const subject = { number, title, html_url: url, user: { login: loginOf(author) } };
  const row = { number, since, subject, subjectKind: 'pull-request', urls: [url], ...state };
  if (!issue) return { ...row, evidence: 'issue closed', next: `reopen #${task} or close PR #${number}`, by: 'owner' };
  return pull.lane === 'epic' ? row : { ...row, urls: [url, issue.html_url] };
}

/**
 * @param {object} work the survey, with `details` as `readDetails` returns them
 * @returns {Promise<Row[]>} unordered
 */
export async function deadWorkRows(work, source) {
  const context = { ...source, rulesOf: rulesReader(source) };
  const pullRows = await Promise.all(work.candidates.map((pull) => pullRow(pull, work, context)));
  return [...pullRows, ...work.branches.map((branch) => branchRow(branch, work.details, context))].filter(Boolean);
}

const timeOf = ({ since }) => (since ? Date.parse(since) : 0);
const byAge = (a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || timeOf(a) - timeOf(b) || a.number - b.number;

/** Orders by kind, unknown age, age and number, and drops a row whose issue or PR is in `shown`; adds the rest to `shown`. */
export function arrange(rows, shown) {
  return rows.toSorted(byAge).filter(({ urls }) => {
    if (urls.some((url) => shown.has(url))) return false;
    urls.forEach((url) => shown.add(url));
    return true;
  });
}
