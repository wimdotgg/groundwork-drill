import { PICKED_UP_MARKER, PICK_UP_STEP, UNADOPTED, adoptionStateOf, hasPickUpMarker } from './adoption.mjs';
import { ISSUE_TYPES } from './config.mjs';
import { loadEpicPlan } from './epic-plan.mjs';
import { GitHubError, apiPath } from './github.mjs';
import { criterionIds, findFooterBreak, hasMarker, hasMarkerLine, parseSections, stripCommentsAndFences, unclosedComment } from './markdown.mjs';
import { normalizeLabel, sameLogin, validLabels } from './trust.mjs';

/** @typedef {'Epic'|'Feature'|'Bug'|'Chore'|'Spike'} IssueType */
/** @typedef {'done'|'needs-decision'|'queued'|'in-review'|'claimed'|'orphaned'|'proposed'|'blocked'|'ready'} Status */
/** @typedef {{ number: number, state: 'open'|'closed', merged: boolean, draft: boolean, inMergeQueue: boolean,
 *   released: boolean, headRepo: string, createdAt: string, lastAgentCommentAt: string|null, labels: string[] }} PullFacts */
/** @typedef {import('./epic-plan.mjs').EpicPlan} EpicPlan */
/** @typedef {{ number: number, title: string, type: string|null, state: 'open'|'closed', stateReason: string|null,
 *   author: string, body: string, labels: string[], validLabels: string[], subIssueCount: number|null,
 *   ancestors: Array<{ number: number, type: string|null, state: 'open'|'closed', validLabels: string[], criterionIds?: string[], baselined?: true }>,
 *   adoption?: 'baselined'|'picked-up', retainedAncestors?: IssueFacts['ancestors'],
 *   epicPlan?: { epic: number } & EpicPlan,
 *   blockedBy: Array<{ number: number, state: 'open'|'closed' }>,
 *   branch: { exists: boolean, sha: string|null }, claimCommentAt: string|null, claimCommitAt: string|null, pr: PullFacts|null }} IssueFacts
 *   ancestors are nearest first. epicPlan is there only when the nearest Epic is not in `legacyEpics` and not baselined.
 *   A picked-up issue without an Epic ancestor is standalone: ancestors is empty and retainedAncestors holds its parent chain.
 *   claimCommentAt: server created_at of the newest issue comment by the agent account carrying marker `claim` (6.3)
 *   claimCommitAt: committer date of the ref head when `parseClaimCommit` accepts its message for this issue (claim or takeover commit), else null */

export { ISSUE_TYPES };
export const DEFAULT_BASE = 'main';

const TASK_HEADINGS = [
  'Outcome', 'Serves', 'Scope', 'Touches', 'Acceptance criteria', 'Verification plan', 'Risk', 'Context',
];

/** @type {Record<IssueType, string[]>} */
export const REQUIRED_HEADINGS = {
  Epic: ['Goal', 'Success criteria', 'Constraints', 'Plan', 'Decisions', 'Open questions'],
  Feature: TASK_HEADINGS,
  Bug: [...TASK_HEADINGS, 'Reproduction', 'Expected vs actual'],
  Chore: TASK_HEADINGS,
  Spike: ['Question', 'Serves', 'Timebox', 'Output'],
};

/** @type {Record<IssueType, { types: string[], scope: string|null }>} */
export const TITLE_TYPES = {
  Epic: { types: [], scope: null },
  Feature: { types: ['feat'], scope: null },
  Bug: { types: ['fix'], scope: null },
  Chore: { types: ['build', 'chore', 'ci', 'docs', 'refactor', 'style', 'test', 'perf', 'revert'], scope: null },
  Spike: { types: ['docs'], scope: 'spike' },
};

const COMMIT_TYPES = ['build', 'chore', 'ci', 'docs', 'feat', 'fix', 'perf', 'refactor', 'revert', 'style', 'test'];
const TITLE_PATTERN = new RegExp(`^(${COMMIT_TYPES.join('|')})(?:\\(([^()\\s]+)\\))?(!)?:[ \\t]+(\\S.*)$`);
const NO_RESPONSE = '_No response_';
const CRITERION_PREFIX = { Epic: 'E', Feature: 'AC', Bug: 'AC', Chore: 'AC' };
const CRITERIA_HEADING = {
  Epic: 'Success criteria', Feature: 'Acceptance criteria', Bug: 'Acceptance criteria', Chore: 'Acceptance criteria',
};
const EPIC_ID = /^E\d+$/;
const MS_PER_MINUTE = 60_000;

/**
 * @param {string} title
 * @returns {{ type: string, scope: string|null, breaking: boolean, summary: string }|null}
 */
export function parseConventionalTitle(title) {
  const match = TITLE_PATTERN.exec(String(title ?? '').trim());
  if (!match) return null;
  return { type: match[1], scope: match[2] ?? null, breaking: match[3] === '!', summary: match[4].trim() };
}

const ORIGINAL_HEADING = 'Original text';
const ORIGINAL_LINE = new RegExp(`^## ${ORIGINAL_HEADING}[ \\t]*$`, 'm');

/** In a picked-up body the old text, from its \`## Original text\` line on, counts for nothing. */
export function countedBody(body) {
  const text = String(body ?? '');
  const old = hasPickUpMarker(text) ? text.search(ORIGINAL_LINE) : -1;
  return old === -1 ? text : text.slice(0, old);
}

// Web forms render answers as `### <label>`. A body with no `## <required heading>` is form output:
// promote only the required `###` headings, so answer text keeps its own headings.
export function normalizeIssueBody(type, body) {
  const required = REQUIRED_HEADINGS[type];
  const text = countedBody(body);
  const hasLevelTwo = required.some((heading) => new RegExp(`^##[ \\t]+${heading}[ \\t]*$`, 'm').test(text));
  if (hasLevelTwo) return text;
  return text.replace(/^###([ \t]+)(.+?)[ \t]*$/gm, (line, space, name) => (required.includes(name) ? `##${space}${name}` : line));
}

/** The pick-up: the marker goes first, and unless the original passes as it is, every required heading goes above it.
 * The original stays the end of the body byte for byte. \`passes\` judges the marked original, as readers will see it. */
export function wrapOriginalBody({ type, original, sections = {}, passes = (body) => validateIssueSyntax({ type, body }).ok }) {
  if (hasPickUpMarker(original)) return original;
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const marked = `${PICKED_UP_MARKER}${eol}${original}`;
  if (passes(marked)) return marked;
  const added = [...REQUIRED_HEADINGS[type], ORIGINAL_HEADING];
  const block = (heading) => [`## ${heading}`, '', ...(sections[heading] ? [sections[heading], ''] : [])].join('\n');
  return `${PICKED_UP_MARKER}\n${added.map(block).join('\n')}\n`.replace(/\r?\n/g, eol) + original;
}

function sectionContent(byName, name) {
  const content = byName[name] ?? '';
  return content === NO_RESPONSE ? '' : content;
}

function checkCriteria(type, byName) {
  const prefix = CRITERION_PREFIX[type];
  if (!prefix) return [];
  const heading = CRITERIA_HEADING[type];
  const ids = criterionIds(sectionContent(byName, heading), prefix);
  if (ids.length === 0) return [`${heading} needs at least one ${prefix} criterion`];
  const duplicated = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  return duplicated.map((id) => `${heading}: duplicate criterion ${id}`);
}

function checkServes(type, byName) {
  const serves = sectionContent(byName, 'Serves');
  if (serves === '') return type === 'Bug' ? [] : ['Serves must name at least one epic criterion (E<n>)'];
  const invalid = serves.split(/[\s,]+/).filter((token) => token !== '' && !EPIC_ID.test(token));
  return invalid.length === 0 ? [] : [`Serves lists only E<n> IDs; found ${invalid.join(', ')}`];
}

function checkSyntaxServes(type, byName) {
  if (sectionContent(byName, 'Serves') === '') return [];
  return checkServes(type, byName);
}

function validateIssue({ type, body }, servesCheck) {
  if (!type) return { ok: false, errors: ['Issue type is missing'] };
  if (!ISSUE_TYPES.includes(type)) return { ok: false, errors: [`Unknown issue type ${type}`] };
  const normalized = normalizeIssueBody(type, body), hidden = unclosedComment(normalized);
  const { sections, byName, duplicates } = parseSections(normalized);
  const present = new Set(sections.map((section) => section.name));
  const errors = [];
  for (const heading of REQUIRED_HEADINGS[type]) {
    const suffix = hidden?.sections.includes(heading)
      ? `: the unclosed comment on line ${hidden.line} hides it; close the comment with --> before that heading.` : '';
    if (!present.has(heading)) errors.push(`Missing section ## ${heading}${suffix}`);
    if (duplicates.includes(heading)) errors.push(`Section ## ${heading} appears more than once`);
  }
  if (errors.length > 0) return { ok: false, errors };
  errors.push(...checkCriteria(type, byName));
  if (type !== 'Epic') errors.push(...servesCheck(type, byName));
  return { ok: errors.length === 0, errors };
}

/**
 * @param {{ type: IssueType|null, body: string }} issue
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateIssueBody(issue) {
  return validateIssue(issue, checkServes);
}

/**
 * For callers without parent data. Readiness and merge checks need `validateTaskBody`.
 * @param {{ type: IssueType|null, body: string }} issue
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateIssueSyntax(issue) {
  return validateIssue(issue, checkSyntaxServes);
}

/** Readiness and merge checks allow empty Serves only for a standalone task. */
export function validateTaskBody({ type, body, ancestors }) {
  const syntax = validateIssueSyntax({ type, body });
  if (!syntax.ok || ancestors.length === 0) return syntax;
  return validateServesAncestry({ type, body, ancestors });
}

/**
 * @param {{ type: IssueType, body: string,
 *   ancestors: Array<{ number: number, type: string|null, criterionIds?: string[] }> }} issue
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateServesAncestry({ type, body, ancestors }) {
  const epic = ancestors.find((ancestor) => ancestor.type === 'Epic');
  if (!epic) return { ok: false, errors: ['Serves requires an Epic ancestor'] };
  const { byName } = parseSections(normalizeIssueBody(type, body));
  const tokens = sectionContent(byName, 'Serves').split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0) {
    return { ok: false, errors: [`Serves must name at least one criterion of Epic #${epic.number} (E<n>)`] };
  }
  const invalid = tokens.filter((token) => !EPIC_ID.test(token));
  if (invalid.length > 0) {
    return { ok: false, errors: [`Serves for Epic #${epic.number} lists only E<n> IDs; found ${invalid.join(', ')}`] };
  }
  const known = new Set(epic.criterionIds ?? []);
  const unknown = [...new Set(tokens.filter((token) => !known.has(token)))];
  if (unknown.length > 0) {
    return { ok: false, errors: [`Serves for Epic #${epic.number} has unknown criterion IDs: ${unknown.join(', ')}`] };
  }
  return { ok: true, errors: [] };
}

const hasLabel = (labels, name) => labels.some((label) => normalizeLabel(label) === normalizeLabel(name));

const SESSION_ID = /^[A-Za-z0-9._-]+$/;
const AGENT_ID = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const FOOTER_LINE = /^Agent: (\S+) · session (\S+)$/;
const CLAIM_COMMIT = /^chore\(claim\): #(\d+)( takeover)? \[session ([A-Za-z0-9._-]+)\]$/;

/**
 * Session ids appear in commit subjects, State headers (split on `·`, parenthesised) and PR footers.
 * @param {string} session
 * @returns {boolean}
 */
export function isValidSessionId(session) {
  return SESSION_ID.test(String(session ?? ''));
}

/**
 * Exactly `<model>/<harness>`, as written in the State header and the PR footer: two segments of session id
 * characters joined by one `/`, so it cannot break the header's parenthesised, `·` separated group.
 * @param {string} agent
 * @returns {boolean}
 */
export function isValidAgent(agent) {
  return AGENT_ID.test(String(agent ?? ''));
}

const MARKER_LINE = /^<!-- groundwork:\S+ -->$/;
const SENTINEL = /^\0(\d+)$/;

function footersIn(lines) {
  const footers = [];
  let underBreak = false;
  for (const line of lines) {
    const text = line.trim();
    if (line === '---') {
      underBreak = true;
      continue;
    }
    if (text === '' || MARKER_LINE.test(text)) continue;
    const match = FOOTER_LINE.exec(text);
    if (underBreak && match && isValidAgent(match[1])) footers.push({ agent: match[1], session: match[2] });
    underBreak = underBreak && match !== null && isValidAgent(match?.[1]);
  }
  return footers;
}

export function footerAnalysis(body) {
  const text = String(body ?? '').replaceAll('\0', '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  // Sentinels locate where an unclosed comment or fence starts in one scan.
  const marked = `${lines.map((line, index) => `\0${index}\n${line}`).join('\n')}\n\0${lines.length}`;
  const stripped = stripCommentsAndFences(marked).split('\n');
  const sentinels = stripped.map((line) => SENTINEL.exec(line)).filter(Boolean).map((match) => Number(match[1]));
  const tailStart = sentinels.at(-1) === lines.length ? -1 : sentinels.at(-1);
  const visibleLines = stripped.filter((line) => !SENTINEL.test(line));
  const visible = footersIn(visibleLines);
  const hidden = footersIn(tailStart === -1 ? [] : lines.slice(tailStart).map((line) => line.trim()));
  const comment = tailStart === -1 ? null : unclosedComment(text);
  const footer = visible.length === 1 && hidden.length === 0 && findFooterBreak(visibleLines) !== -1 ? visible[0] : null;
  const sessions = [...visible, ...hidden].map((found) => found.session);
  return { footer, visible: visible.length, hidden: hidden.length, sessions, tailStart, kind: comment ? 'comment' : 'fence' };
}

/** @returns {string[]} every session a footer names, visible before hidden: an unreadable footer must still hold its task */
export function footerSessions(body) {
  return footerAnalysis(body).sessions;
}

/**
 * The single visible session footer at the end of the body; hidden footer text never supplies a session.
 * @param {string|null|undefined} body
 * @returns {{ agent: string, session: string } | null}
 */
export function parseFooter(body) {
  return footerAnalysis(body).footer;
}

/**
 * One-line diagnosis and repair for a body that parseFooter refuses.
 * @param {string|null|undefined} body
 * @param {number} number
 * @returns {string|null}
 */
export function footerRefusal(body, number) {
  const analysis = footerAnalysis(body);
  if (analysis.footer) return null;
  const latest = `keep the footer of the session named in the newest claim or takeover comment on the PR, or of the session that opened the PR when it has no such comment; repair with \`node scripts/agent/token.mjs exec -- gh pr edit ${number} --body-file <file>\`; then rerun the command`;
  if (analysis.visible > 1) {
    return `PR #${number} has ${analysis.visible} visible Agent footers; keep one, as the last lines; ${latest}`;
  }
  if (analysis.hidden > 0) {
    const closer = analysis.kind === 'comment' ? '-->' : 'the closing fence';
    const repair = `close it with ${closer} and keep one footer; ${latest}`;
    if (analysis.visible === 1) {
      return `PR #${number} has a second Agent footer hidden by an unclosed ${analysis.kind} starting on body line ${analysis.tailStart + 1}; ${repair}`;
    }
    return `PR #${number} has Agent footer text only in an unclosed ${analysis.kind} starting on body line ${analysis.tailStart + 1}; ${repair}`;
  }
  return `PR #${number} has no Agent footer at its end outside comments and fences; end the body with a line --- and a line Agent: <model>/<harness> · session <id>; ${latest}`;
}

/**
 * Subject of the empty commit that claims a task (6.3) or takes it over (6.4). `session` must
 * pass `isValidSessionId`; the message is the whole commit message, with no body.
 * @param {{ number: number, session: string, kind?: 'claim'|'takeover' }} claim
 * @returns {string}
 */
export function claimCommitMessage({ number, session, kind = 'claim' }) {
  const takeover = kind === 'takeover' ? ' takeover' : '';
  return `chore(claim): #${number}${takeover} [session ${session}]`;
}

/**
 * Inverse of `claimCommitMessage`. Only the first line is read, so a body is allowed.
 * @param {string} message
 * @returns {{ number: number, session: string, kind: 'claim'|'takeover' }|null}
 */
export function parseClaimCommit(message) {
  const subject = String(message ?? '').split(/\r?\n/)[0];
  const match = CLAIM_COMMIT.exec(subject);
  if (!match) return null;
  return { number: Number(match[1]), session: match[3], kind: match[2] ? 'takeover' : 'claim' };
}

/**
 * Bug, no parent, valid `priority:p0`.
 * @param {IssueFacts} facts
 * @param {object} _config part of the 13.1 signature; the rule needs no config value
 * @returns {boolean}
 */
export function isHotfixLane(facts, _config) {
  return facts.type === 'Bug' && facts.ancestors.length === 0 && hasLabel(facts.validLabels, 'priority:p0');
}

// An unparseable timestamp gives NaN; treat it as expired so a bad value never holds a claim.
function isExpired(since, now, limitMinutes) {
  const minutes = (new Date(now).getTime() - new Date(since).getTime()) / MS_PER_MINUTE;
  return !Number.isFinite(minutes) || minutes > limitMinutes;
}

/**
 * @param {PullFacts|null} pr
 * @param {{ config: { limits: { draftLeaseMinutes: number, claimWithoutPrMinutes: number } }, now: Date|string,
 *   claimCommentAt: string|null, claimCommitAt: string|null }} context
 * @returns {{ expired: boolean, released: boolean, since: string|null }}
 */
export function leaseState(pr, { config, now, claimCommentAt, claimCommitAt }) {
  if (!pr) {
    const claimedAt = claimCommentAt ?? claimCommitAt ?? null;
    if (claimedAt === null) return { expired: true, released: false, since: null };
    return { expired: isExpired(claimedAt, now, config.limits.claimWithoutPrMinutes), released: false, since: claimedAt };
  }
  if (!pr.draft) return { expired: false, released: pr.released, since: null };
  const since = pr.lastAgentCommentAt ?? pr.createdAt;
  return { expired: isExpired(since, now, config.limits.draftLeaseMinutes), released: pr.released, since };
}

function claimStatus(facts, { config, now }) {
  const { pr } = facts;
  if (pr && pr.state !== 'open') {
    const outcome = pr.merged ? 'merged' : 'closed unmerged';
    return { status: 'orphaned', reason: `PR #${pr.number} was ${outcome}; delete issue/${facts.number}` };
  }
  if (pr) return { status: 'claimed', reason: `issue/${facts.number} has PR #${pr.number}` };
  const lease = leaseState(null, { config, now, claimCommentAt: facts.claimCommentAt, claimCommitAt: facts.claimCommitAt });
  if (lease.expired) return { status: 'orphaned', reason: `issue/${facts.number} has no PR and its claim window passed` };
  return { status: 'claimed', reason: `issue/${facts.number} has no PR yet, within the claim window` };
}

/** @type {IssueType[]} */
export const STANDALONE_TYPES = ['Feature', 'Bug', 'Chore', 'Spike'];

function smallSizeLabels(labels) {
  return labels.map(normalizeLabel).filter((label) => label === 'size:s' || label === 'size:m');
}

export function isStandaloneTask(facts) {
  const sizes = smallSizeLabels(facts.validLabels);
  return STANDALONE_TYPES.includes(facts.type) && facts.ancestors.length === 0 && facts.subIssueCount === 0
    && sizes.length === 1 && !hasLabel(facts.validLabels, 'size:L');
}

function standaloneRefusal(facts) {
  if (facts.subIssueCount > 0) return 'standalone task has sub-issues; claim one of its sub-issues';
  if (hasLabel(facts.validLabels, 'size:L')) return 'standalone task has size:L; split it first';
  const sizes = smallSizeLabels(facts.validLabels);
  if (sizes.length !== 1) return `standalone task needs ${sizes.length === 0 ? 'size:S or size:M' : 'exactly one of size:S or size:M'}`;
  if (facts.subIssueCount === null || facts.subIssueCount === undefined) return 'standalone task has an unknown sub-issue count';
  return 'no accepted ancestor';
}

export const isLegacyEpic = (epic, config) => (config.legacyEpics ?? []).includes(epic);
const nearestEpic = (issue) => [issue, ...issue.ancestors].find(({ type }) => type === 'Epic');
// The Epic is an ancestor entry or the judged issue itself.
const isBaselinedEpic = (epic) => epic.baselined === true || epic.adoption === 'baselined';

function epicAcceptance(epic, { type, epicPlan }, config) {
  if (epic.state === 'closed') return { accepted: false, reason: `Epic #${epic.number} is closed` };
  if (isBaselinedEpic(epic)) return { accepted: false, reason: `Epic #${epic.number} is in the adoption baseline and must be picked up. ${PICK_UP_STEP}` };
  if (isLegacyEpic(epic.number, config)) {
    const accepted = hasLabel(epic.validLabels, 'accepted');
    if (type === 'Epic') return { accepted, reason: accepted ? 'accepted epic' : 'epic without accepted' };
    return { accepted, reason: accepted ? 'accepted ancestor' : 'no accepted ancestor' };
  }
  const next = epicPlan?.epic === epic.number ? epicPlan.next : 'its plan was not read; rerun';
  if (next === null) return { accepted: true, reason: 'approved plan' };
  return { accepted: false, reason: `Epic #${epic.number} has no approved plan: ${next}` };
}

function acceptance(facts, config) {
  const epic = nearestEpic(facts);
  if (epic) return epicAcceptance(epic, facts, config);
  if (isHotfixLane(facts, config)) return { accepted: true, reason: 'hotfix lane' };
  if (isStandaloneTask(facts)) return { accepted: true, reason: 'standalone task' };
  const detail = facts.ancestors.length === 0 && STANDALONE_TYPES.includes(facts.type) ? `; ${standaloneRefusal(facts)}` : '';
  return { accepted: false, reason: `no accepted ancestor${detail}` };
}

/**
 * First matching row of the 4.4 table.
 * @param {IssueFacts} facts
 * @param {{ config: object, now: Date|string }} context
 * @returns {{ status: Status, reason: string }}
 */
export function deriveStatus(facts, { config, now }) {
  if (facts.state === 'closed') return { status: 'done', reason: 'issue is closed' };
  if (facts.adoption === 'baselined') return { status: 'proposed', reason: `in the adoption baseline. ${PICK_UP_STEP}` };
  if (hasLabel(facts.validLabels, 'needs-decision')) return { status: 'needs-decision', reason: 'needs-decision label' };
  if (facts.pr?.inMergeQueue) return { status: 'queued', reason: `PR #${facts.pr.number} is in the merge queue` };
  if (facts.pr && facts.pr.state === 'open' && !facts.pr.draft) {
    return { status: 'in-review', reason: `PR #${facts.pr.number} is ready for review` };
  }
  if (facts.branch.exists) return claimStatus(facts, { config, now });
  const result = acceptance(facts, config);
  if (!result.accepted) return { status: 'proposed', reason: result.reason };
  const openBlockers = facts.blockedBy.filter((blocker) => blocker.state === 'open');
  if (openBlockers.length > 0) {
    return { status: 'blocked', reason: `blocked by ${openBlockers.map((blocker) => `#${blocker.number}`).join(', ')}` };
  }
  return { status: 'ready', reason: result.reason };
}

const NOT_FOUND = 404;
const REPO_PATH = '/repos/{owner}/{repo}';
const MERGE_QUEUE_QUERY = 'query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) '
  + '{ pullRequest(number: $number) { isInMergeQueue } } }';

const newestFirst = (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
const labelName = (label) => (typeof label === 'string' ? label : label?.name);
const openOrClosed = (state) => (state === 'closed' ? 'closed' : 'open');

function newestCreatedAt(comments, predicate) {
  const matching = comments.filter(predicate).sort(newestFirst);
  return matching.length === 0 ? null : matching[0].created_at;
}

async function loadLabels(client, repoRef, issue, config) {
  const timelinePath = apiPath(`${REPO_PATH}/issues/{number}/timeline`, { ...repoRef, number: issue.number });
  const timeline = await client.paginate(timelinePath);
  const labels = (issue.labels ?? []).map(labelName).filter(Boolean);
  return { labels, valid: validLabels({ labels, timeline }, config) };
}

function assertSameRepository(parent, { owner, repo }) {
  const expectedSuffix = `/repos/${owner}/${repo}`.toLowerCase();
  if (!String(parent.repository_url ?? '').toLowerCase().endsWith(expectedSuffix)) {
    throw new GitHubError(`parent #${parent.number} is not in ${owner}/${repo}`);
  }
}

async function readParent(client, repoRef, child) {
  const path = apiPath(`${REPO_PATH}/issues/{number}/parent`, { ...repoRef, number: child.number });
  const response = await client.request('GET', path, { okStatuses: [NOT_FOUND] });
  if (response.status !== NOT_FOUND) {
    assertSameRepository(response.data, repoRef);
    return response.data;
  }
  if (child.parent_issue_url != null) throw new GitHubError(`parent of #${child.number} exists but cannot be read`);
  return null;
}

export class IssueTypeError extends GitHubError { name = 'IssueTypeError'; }

/** The native type, else the type of the one label that `issueTypeLabels` maps; labels match exactly. */
export function resolveIssueType(issue, config) {
  const mapping = config.issueTypeLabels ?? {};
  const configured = Object.keys(mapping).join(', ');
  const native = issue.type?.name ?? null;
  if (ISSUE_TYPES.includes(native) || configured === '') return native;
  if (native !== null) {
    throw new IssueTypeError(`issue #${issue.number} has native type "${native}"; configured labels: ${configured}; set one of ${ISSUE_TYPES.join(', ')}, then rerun`);
  }
  const matched = (issue.labels ?? []).map(labelName).filter((label) => Object.hasOwn(mapping, label));
  if (matched.length > 1) {
    throw new IssueTypeError(`issue #${issue.number} has type labels ${matched.join(', ')}; configured labels: ${configured}; keep exactly one, then rerun`);
  }
  return matched.length === 1 ? mapping[matched[0]] : null;
}

// A baselined issue stays untouched, so a type that cannot be resolved must not hide that it is baselined.
function resolveFactType(issue, config, state) {
  try {
    return resolveIssueType(issue, config);
  } catch (error) {
    if (state !== 'baselined' || !(error instanceof IssueTypeError)) throw error;
    return null;
  }
}

/** @returns {Promise<number|null>} the nearest Epic in the raw issue's parent chain
 * An unreadable parent must never count as absent: that would put a child on main. */
export async function findNearestEpic(client, repoRef, issue, config) {
  const seen = new Set([issue.number]);
  let child = issue;
  for (;;) {
    const parent = await readParent(client, repoRef, child);
    if (parent === null) return null;
    if (parent.type === undefined) {
      throw new GitHubError(`parent #${parent.number} issue type could not be read; no base was chosen; rerun`);
    }
    if (resolveIssueType(parent, config) === 'Epic') return parent.number;
    if (seen.has(parent.number)) throw new GitHubError(`issue #${issue.number} has a parent cycle at #${parent.number}`);
    seen.add(parent.number);
    child = parent;
  }
}

function baseReadFailure(branch, error) {
  const message = `base branch ${branch} could not be read: ${error.message}; `
    + 'check the agent App token can read the branch, then rerun; no base was chosen';
  return new GitHubError(message, {
    status: error.status, method: error.method, path: error.path, apiMessage: error.apiMessage,
  });
}

async function readBaseRef(client, path, { branch, okStatuses = [] }) {
  try {
    const response = await client.request('GET', path, { okStatuses });
    if (response.status === NOT_FOUND || typeof response.data?.object?.sha === 'string') return response;
    throw new GitHubError(`GET ${path}: response has no string object.sha`, {
      status: response.status, method: 'GET', path,
    });
  } catch (error) {
    throw baseReadFailure(branch, error);
  }
}

/** Resolve the nearest Epic branch or main after its 404.
 * An unreadable branch must never count as absent: that would put a child on main. */
export async function resolveBase(client, repoRef, epic) {
  if (epic !== null) {
    const branch = `epic/${epic}`;
    const path = apiPath(`${REPO_PATH}/git/ref/heads/epic/{epic}`, { ...repoRef, epic });
    const response = await readBaseRef(client, path, { branch, okStatuses: [NOT_FOUND] });
    if (response.status !== NOT_FOUND) return { name: branch, sha: response.data.object.sha };
  }
  const path = apiPath(`${REPO_PATH}/git/ref/heads/${DEFAULT_BASE}`, repoRef);
  const response = await readBaseRef(client, path, { branch: DEFAULT_BASE });
  return { name: DEFAULT_BASE, sha: response.data.object.sha };
}

/** The parent chain, nearest first; GET requests only. */
export async function loadAncestors(client, repoRef, issue, { config, adoption }) {
  const ancestors = [];
  const seen = new Set([issue.number]);
  let child = issue;
  for (;;) {
    const parent = await readParent(client, repoRef, child);
    if (parent === null) return ancestors;
    if (seen.has(parent.number)) throw new GitHubError(`issue #${issue.number} has a parent cycle at #${parent.number}`);
    seen.add(parent.number);
    const { valid } = await loadLabels(client, repoRef, parent, config);
    const type = resolveIssueType(parent, config);
    const ancestor = { number: parent.number, type, state: openOrClosed(parent.state), validLabels: valid };
    if (type === 'Epic') {
      const { byName } = parseSections(normalizeIssueBody(type, parent.body ?? ''));
      ancestor.criterionIds = criterionIds(sectionContent(byName, 'Success criteria'), 'E');
    }
    if (adoptionStateOf(adoption, parent) === 'baselined') ancestor.baselined = true;
    ancestors.push(ancestor);
    child = parent;
  }
}

async function loadBranch(client, repoRef, number) {
  const refPath = apiPath(`${REPO_PATH}/git/ref/heads/issue/{number}`, { ...repoRef, number });
  const response = await client.request('GET', refPath, { okStatuses: [NOT_FOUND] });
  if (response.status === NOT_FOUND) return { exists: false, sha: null };
  return { exists: true, sha: response.data.object.sha };
}

async function loadClaimCommitAt(client, repoRef, number, sha) {
  const response = await client.request('GET', apiPath(`${REPO_PATH}/git/commits/{sha}`, { ...repoRef, sha }));
  const claim = parseClaimCommit(response.data.message);
  return claim?.number === number ? response.data.committer?.date ?? null : null;
}

async function isInMergeQueue(client, { owner, repo }, number) {
  const data = await client.graphql(MERGE_QUEUE_QUERY, { owner, repo, number });
  const pullRequest = data.repository?.pullRequest;
  if (!pullRequest) throw new GitHubError(`pull request #${number} not found for the merge queue read`);
  return pullRequest.isInMergeQueue === true;
}

async function loadPullFacts(client, repoRef, number, config) {
  const pulls = await client.paginate(apiPath(`${REPO_PATH}/pulls`, repoRef), {
    query: { head: `${repoRef.owner}:issue/${number}`, state: 'all' },
  });
  const candidates = pulls.filter((pull) => pull.head?.ref === `issue/${number}`
    && sameLogin(pull.head?.repo?.full_name, `${repoRef.owner}/${repoRef.repo}`)).sort(newestFirst);
  const newest = candidates.find((pull) => pull.state === 'open') ?? candidates[0];
  if (!newest) return null;
  const commentsPath = apiPath(`${REPO_PATH}/issues/{number}/comments`, { ...repoRef, number: newest.number });
  const comments = await client.paginate(commentsPath);
  const state = openOrClosed(newest.state);
  return {
    number: newest.number,
    state,
    merged: Boolean(newest.merged_at) || newest.merged === true,
    draft: newest.draft === true,
    inMergeQueue: state === 'open' && await isInMergeQueue(client, repoRef, newest.number),
    released: hasMarkerLine(newest.body ?? '', 'released'),
    headRepo: newest.head?.repo?.full_name ?? '',
    labels: (newest.labels ?? []).map(labelName).filter(Boolean),
    createdAt: newest.created_at,
    lastAgentCommentAt: newestCreatedAt(comments, (comment) => sameLogin(comment.user?.login, config.accounts.agent)),
  };
}

/** One read per Epic while callers share `plans`; null for an Epic in `legacyEpics`. */
export async function epicPlanOf(client, repoRef, epic, { config, plans = new Map() }) {
  if (isLegacyEpic(epic, config)) return null;
  if (!plans.has(epic)) plans.set(epic, loadEpicPlan(client, repoRef, epic, { config }));
  return plans.get(epic);
}

/**
 * @param {import('./github.mjs').GitHubClient} client
 * @param {{ owner: string, repo: string, number: number }} target
 * @param {{ config: { accounts: { owner: string, agent: string }, legacyEpics?: number[] }, plans?: Map<number, Promise<EpicPlan>>,
 *   adoption?: import('./adoption.mjs').Adoption }} context
 * @returns {Promise<IssueFacts>}
 * @throws {GitHubError}
 */
export async function loadIssueFacts(client, { owner, repo, number }, { config, plans, adoption = UNADOPTED }) {
  const repoRef = { owner, repo };
  const issue = (await client.request('GET', apiPath(`${REPO_PATH}/issues/{number}`, { ...repoRef, number }))).data;
  const { labels, valid } = await loadLabels(client, repoRef, issue, config);
  const chain = await loadAncestors(client, repoRef, issue, { config, adoption });
  const state = adoptionStateOf(adoption, issue);
  // Decided here alone, so that no consumer repeats the rule.
  const retains = state === 'picked-up' && !chain.some((ancestor) => ancestor.type === 'Epic');
  const ancestors = retains ? [] : chain;
  const blockers = await client.paginate(apiPath(`${REPO_PATH}/issues/{number}/dependencies/blocked_by`, { ...repoRef, number }));
  const branch = await loadBranch(client, repoRef, number);
  const issueComments = await client.paginate(apiPath(`${REPO_PATH}/issues/{number}/comments`, { ...repoRef, number }));
  const claimCommentAt = newestCreatedAt(
    issueComments,
    (comment) => sameLogin(comment.user?.login, config.accounts.agent) && hasMarker(comment.body ?? '', 'claim'),
  );
  const type = resolveFactType(issue, config, state);
  const epic = nearestEpic({ number, type, ancestors, adoption: state });
  const plan = epic && !isBaselinedEpic(epic) ? await epicPlanOf(client, repoRef, epic.number, { config, plans }) : null;
  return {
    number: issue.number,
    title: issue.title ?? '',
    type,
    state: openOrClosed(issue.state),
    stateReason: issue.state_reason ?? null,
    author: issue.user?.login ?? '',
    body: issue.body ?? '',
    labels,
    validLabels: valid,
    subIssueCount: typeof issue.sub_issues_summary?.total === 'number' ? issue.sub_issues_summary.total : null,
    ancestors,
    ...(retains ? { retainedAncestors: chain } : {}),
    ...(state ? { adoption: state } : {}),
    blockedBy: blockers.map((blocker) => ({ number: blocker.number, state: openOrClosed(blocker.state) })),
    branch,
    claimCommentAt,
    claimCommitAt: branch.exists ? await loadClaimCommitAt(client, repoRef, number, branch.sha) : null,
    pr: await loadPullFacts(client, repoRef, number, config),
    ...(plan ? { epicPlan: { epic: epic.number, ...plan } } : {}),
  };
}
