import { GitHubError, apiPath, createClient, currentRepo } from '../lib/github.mjs';
import { loadConfig, loadHotspots, repoRoot } from '../lib/config.mjs';
import {
  DEFAULT_BASE, STANDALONE_TYPES, deriveStatus, isHotfixLane, leaseState, loadIssueFacts, normalizeIssueBody, resolveBase,
  validateTaskBody,
} from '../lib/issue-model.mjs';
import { parseSections } from '../lib/markdown.mjs';
import { isTrustedAuthor, normalizeLabel, validLabels } from '../lib/trust.mjs';
import './token.mjs'; // exits on an unsupported Node before the script runs

/** @typedef {import('../lib/issue-model.mjs').IssueFacts} IssueFacts */
/** @typedef {{ kind: 'takeover'|'fresh', number: number, pr: number|null, epic: number|null, base: string|null,
 *   title: string, reason: string }} Pick */
/** @typedef {{ number: number, code: string, reason: string }} Skip */
/** @typedef {{ pick: Pick, key: number[], touches: string, base: string }} Ranked   touches: the `## Touches` text, for hotspot exclusion */
/** @typedef {import('../lib/config.mjs').Hotspot} Hotspot */
/** @typedef {{ hotspot: Hotspot, pr: number, landing?: string }} HeldHotspot */
/** @typedef {{ number: number, epic: number|null, base: string, position: number, skipEntry?: Skip }} Candidate */

const REPO_PATH = '/repos/{owner}/{repo}';
const USAGE = 'usage: next.mjs [--json]';
const NO_PRIORITY = 4;
const PRIORITY_LABEL = /^priority:p([0-3])$/;
const TASK_SIZES = ['size:s', 'size:m'];
const LOAD_CONCURRENCY = 4;
const GROUPING_REASON = 'grouping issue; claim one of its sub-issues';

const hasLabel = (labels, name) => labels.some((label) => normalizeLabel(label) === name);
const labelName = (label) => (typeof label === 'string' ? label : label?.name);

function priorityRank(labels) {
  const ranks = labels.map((label) => PRIORITY_LABEL.exec(normalizeLabel(label))).filter(Boolean).map((match) => Number(match[1]));
  return ranks.length === 0 ? NO_PRIORITY : Math.min(...ranks);
}

function ineligibleReason({ type, author }, config) {
  if (type === 'Epic') return { code: 'epic', reason: 'epics are planned, never claimed' };
  if (isTrustedAuthor({ login: author, kind: 'issue' }, config)) return null;
  return { code: 'untrusted-author', reason: `${author} is not a trusted author` };
}

async function listIssues(client, repoRef, query) {
  const issues = await client.paginate(apiPath(`${REPO_PATH}/issues`, repoRef), { query: { state: 'open', ...query } });
  return issues.filter((issue) => !issue.pull_request);
}

// Epics, untrusted authors and blocked tasks are skipped from the list payload, so their facts are never loaded.
function candidateFrom(issue, { epic, position, base }, config) {
  const ineligible = ineligibleReason({ type: issue.type?.name, author: issue.user?.login }, config);
  const candidate = { number: issue.number, epic, position, base };
  if (ineligible) return { ...candidate, skipEntry: { number: issue.number, ...ineligible } };
  const openBlockers = issue.issue_dependencies_summary?.blocked_by ?? 0;
  if (typeof openBlockers !== 'number' || !(openBlockers > 0)) return candidate;
  const reason = `${openBlockers} open blocker${openBlockers === 1 ? '' : 's'}`;
  return { ...candidate, skipEntry: { number: issue.number, code: 'blocked', reason } };
}

// Depth-first, so the counter follows the order of sub-issues under the parent (6.2). An issue that has
// sub-issues is a grouping issue: it is walked while the depth limit allows, never offered as a task.
async function collectChildren({ client, repoRef, config }, { parent, depth }, state) {
  const children = await client.paginate(apiPath(`${REPO_PATH}/issues/{number}/sub_issues`, { ...repoRef, number: parent }));
  for (const child of children) {
    if (child.state === 'closed') continue;
    const isGrouping = child.sub_issues_summary?.total > 0 && child.type?.name !== 'Epic';
    if (isGrouping && depth + 1 < config.limits.hierarchyDepthWithIntermediate) {
      await collectChildren({ client, repoRef, config }, { parent: child.number, depth: depth + 1 }, state);
      continue;
    }
    state.position += 1;
    if (isGrouping) {
      const skipEntry = { number: child.number, code: 'needs-format', reason: 'sub-issues below the depth limit' };
      state.found.push({ number: child.number, epic: state.epic, base: state.base, position: state.position, skipEntry });
      continue;
    }
    state.found.push(candidateFrom(child, { epic: state.epic, position: state.position, base: state.base }, config));
  }
}

async function epicPriority({ client, repoRef, config }, epic) {
  const timeline = await client.paginate(apiPath(`${REPO_PATH}/issues/{number}/timeline`, { ...repoRef, number: epic.number }));
  const labels = (epic.labels ?? []).map(labelName).filter(Boolean);
  return priorityRank(validLabels({ labels, timeline }, config));
}

function isOutsideEpicCandidate(issue) {
  const type = issue.type?.name;
  const standalone = issue.parent_issue_url == null && STANDALONE_TYPES.includes(type);
  const hotfix = type === 'Bug' && hasLabel((issue.labels ?? []).map(labelName).filter(Boolean), 'priority:p0');
  return standalone || hotfix;
}

/** Open sub-issues of every open Epic, then eligible standalone tasks and hotfixes not reached by a walk. */
async function findCandidates(context) {
  const { client, repoRef, config } = context;
  const candidates = [];
  const epicRanks = new Map();
  const bases = [];
  for (const epic of await listIssues(client, repoRef, { type: 'Epic' })) {
    const base = (await resolveBase(client, repoRef, epic.number)).name;
    bases.push({ epic: epic.number, base });
    epicRanks.set(epic.number, await epicPriority(context, epic));
    await collectChildren(context, { parent: epic.number, depth: 1 }, {
      epic: epic.number, base, position: 0, found: candidates,
    });
  }
  const seen = new Set(candidates.map((candidate) => candidate.number));
  for (const issue of await listIssues(client, repoRef, {})) {
    if (seen.has(issue.number) || !isOutsideEpicCandidate(issue)) continue;
    const candidate = candidateFrom(issue, { epic: null, position: issue.number, base: DEFAULT_BASE }, config);
    if (issue.sub_issues_summary?.total > 0 && !candidate.skipEntry) {
      candidate.skipEntry = { number: issue.number, code: 'grouping', reason: GROUPING_REASON };
    }
    candidates.push(candidate);
  }
  return { candidates, epicRanks, bases };
}

function skipReasonForFresh(facts) {
  const body = validateTaskBody({ type: facts.type, body: facts.body, ancestors: facts.ancestors });
  if (hasLabel(facts.labels, 'needs-format')) return { code: 'needs-format', reason: 'needs-format label' };
  if (!body.ok) return { code: 'needs-format', reason: body.errors[0] };
  const sizeCount = TASK_SIZES.filter((size) => hasLabel(facts.validLabels, size)).length;
  if (sizeCount !== 1 || hasLabel(facts.validLabels, 'size:l')) return { code: 'size', reason: 'needs exactly one of size:S or size:M' };
  return null;
}

function takeoverReason(facts, { config, now }) {
  const { pr } = facts;
  if (!pr || pr.state !== 'open' || !pr.draft) return null;
  const lease = leaseState(pr, { config, now, claimCommentAt: facts.claimCommentAt, claimCommitAt: facts.claimCommitAt });
  if (lease.released) return `PR #${pr.number} carries the released marker`;
  return lease.expired ? `lease on PR #${pr.number} expired` : null;
}

const withoutClaim = (facts) => ({ ...facts, branch: { exists: false, sha: null }, pr: null });
const groupingRefusal = (facts) => facts.subIssueCount > 0
  ? { code: 'grouping', reason: GROUPING_REASON } : null;
const unknownGroupingRefusal = (facts) => facts.subIssueCount === null || facts.subIssueCount === undefined
  ? { code: 'grouping', reason: 'unknown sub-issue count; cannot tell whether this is a grouping issue' } : null;

/** A takeover must still meet everything except the claim itself. */
function unmetWithoutClaim(facts, context) {
  const grouping = groupingRefusal(facts);
  if (grouping) return grouping;
  const { status, reason } = deriveStatus(withoutClaim(facts), context);
  if (status !== 'ready') return { code: status, reason };
  return unknownGroupingRefusal(facts);
}

/**
 * The Definition of Ready for an unclaimed task, shared with `claim`.
 * @param {IssueFacts} facts
 * @param {{ config: object, now: Date }} context
 * @returns {{ code: string, reason: string }|null} null when ready
 */
export function unmetReadiness(facts, context) {
  const ineligible = ineligibleReason({ type: facts.type, author: facts.author }, context.config);
  if (ineligible) return ineligible;
  const grouping = groupingRefusal(facts);
  if (grouping) return grouping;
  const { status, reason } = deriveStatus(facts, context);
  if (status !== 'ready') return { code: status, reason };
  return unknownGroupingRefusal(facts) ?? skipReasonForFresh(facts);
}

function rankKey(candidate, hotfix, takeover) {
  const { facts, epic, position, epicRank } = candidate;
  if (hotfix) return [takeover ? 0 : 1, 0, 0, epic ?? 0, position];
  const rank = epic === null ? priorityRank(facts.validLabels) : epicRank;
  return [takeover ? 0 : 1, 1, rank, epic ?? Number.MAX_SAFE_INTEGER, position];
}

/**
 * @param {{ facts: IssueFacts, epic: number|null, position: number, epicRank: number }} candidate
 * @param {{ config: object, now: Date }} context
 * @returns {{ ranked: Ranked }|{ skipEntry: Skip }}
 */
export function classify({ facts, epic, position, epicRank, base }, context) {
  const skip = (code, reason) => ({ skipEntry: { number: facts.number, code, reason } });
  const ineligible = ineligibleReason({ type: facts.type, author: facts.author }, context.config);
  if (ineligible) return skip(ineligible.code, ineligible.reason);
  const hotfix = isHotfixLane(facts, context.config);
  if (epic === null && !hotfix && facts.ancestors.length > 0) return skip('proposed', 'p0 Bug with a parent outside an open epic');
  const { status, reason } = deriveStatus(facts, context);
  if (status === 'claimed' && hasLabel(facts.pr?.labels ?? [], 'needs-decision')) {
    return skip('needs-decision', `PR #${facts.pr.number} carries needs-decision`);
  }
  const takeover = status === 'claimed' ? takeoverReason(facts, context) : null;
  const unmet = takeover ? unmetWithoutClaim(facts, context) : unmetReadiness(facts, context);
  if (unmet) return skip(unmet.code, unmet.reason);
  const pick = {
    kind: takeover ? 'takeover' : 'fresh', number: facts.number, pr: facts.pr?.number ?? null, epic,
    base: takeover ? null : base, title: facts.title, reason: takeover ?? reason,
  };
  const key = rankKey({ facts, epic, position, epicRank }, hotfix, takeover);
  const touches = parseSections(normalizeIssueBody(facts.type, facts.body)).byName.Touches ?? '';
  return { ranked: { pick, key, touches, base } };
}

function compareKeys(a, b) {
  const index = a.key.findIndex((part, position) => part !== b.key[position]);
  return index === -1 ? 0 : a.key[index] - b.key[index];
}

export const isUnder = (file, hotspotPath) => {
  const base = hotspotPath.replace(/\/+$/, '');
  return file === base || file.startsWith(`${base}/`);
};
export const namesHotspot = (touches, hotspot) => [hotspot.name, ...hotspot.paths].some((term) => touches.includes(term));

const epicLanding = (pr, repoName) => pr.base?.ref === DEFAULT_BASE && pr.head?.repo?.full_name?.toLowerCase() === repoName
  && /^epic\/[1-9]\d*$/.test(pr.head?.ref) ? pr.head.ref : null;

/**
 * One PR list plus one files listing per open PR, only when hotspots exist.
 * @param {{ client: import('../lib/github.mjs').GitHubClient, repoRef: { owner: string, repo: string } }} context
 * @param {Hotspot[]} hotspots
 * @returns {Promise<HeldHotspot[]>}
 */
export async function findHeldHotspots({ client, repoRef }, hotspots) {
  if (hotspots.length === 0) return [];
  const prs = await client.paginate(apiPath(`${REPO_PATH}/pulls`, repoRef), { query: { state: 'open' } });
  const held = [];
  const repoName = `${repoRef.owner}/${repoRef.repo}`.toLowerCase();
  for (const pr of prs) {
    const landing = epicLanding(pr, repoName);
    const files = await client.paginate(apiPath(`${REPO_PATH}/pulls/{number}/files`, { ...repoRef, number: pr.number }));
    for (const hotspot of hotspots) {
      if (files.some(({ filename }) => hotspot.paths.some((path) => isUnder(filename, path)))) held.push({ hotspot, pr: pr.number, ...(landing ? { landing } : {}) });
    }
  }
  return held;
}

function hotspotSkip({ pick, touches, base }, held) {
  const holding = held.find(({ hotspot, pr, landing }) => pr !== pick.pr && (!landing || landing !== base) && namesHotspot(touches, hotspot));
  if (!holding) return null;
  return { number: pick.number, code: 'hotspot', reason: `hotspot ${holding.hotspot.name} is held by PR #${holding.pr}` };
}

/**
 * Skips an entry whose `## Touches` names a hotspot held by another open PR; a takeover is not held by its own PR.
 * @param {Ranked[]} ranked
 * @param {Skip[]} skipped
 * @param {HeldHotspot[]} [held]
 * @returns {{ next: Pick|null, skipped: Skip[] }}
 */
export function chooseNext(ranked, skipped, held = []) {
  const hotspotSkips = ranked.map((entry) => hotspotSkip(entry, held)).filter(Boolean);
  const blocked = new Set(hotspotSkips.map((entry) => entry.number));
  const free = ranked.find((entry) => !blocked.has(entry.pick.number));
  return { next: free?.pick ?? null, skipped: [...skipped, ...hotspotSkips] };
}

async function classifyCandidate(context, epicRanks, candidate) {
  if (candidate.skipEntry) return { skipEntry: candidate.skipEntry };
  const { client, repoRef, config } = context;
  const facts = await loadIssueFacts(client, { ...repoRef, number: candidate.number }, { config });
  const epicRank = candidate.epic === null ? NO_PRIORITY : epicRanks.get(candidate.epic);
  return classify({ facts, epic: candidate.epic, position: candidate.position, epicRank, base: candidate.base }, context);
}

/**
 * @param {{ client: import('../lib/github.mjs').GitHubClient, repoRef: { owner: string, repo: string },
 *   config: object, now: Date }} context
 * @returns {Promise<{ ranked: Ranked[], skipped: Skip[], bases: { epic: number, base: string }[] }>}
 */
export async function rankCandidates(context) {
  const { candidates, epicRanks, bases } = await findCandidates(context);
  const results = [];
  for (let start = 0; start < candidates.length; start += LOAD_CONCURRENCY) {
    const chunk = candidates.slice(start, start + LOAD_CONCURRENCY);
    results.push(...await Promise.all(chunk.map((candidate) => classifyCandidate(context, epicRanks, candidate))));
  }
  return {
    ranked: results.filter((result) => result.ranked).map((result) => result.ranked).sort(compareKeys),
    skipped: results.filter((result) => result.skipEntry).map((result) => result.skipEntry),
    bases,
  };
}

/**
 * @param {{ next: Pick|null, skipped: Skip[], bases: { epic: number, base: string }[] }} result
 * @param {{ json: boolean }} options
 * @returns {string}
 */
export function formatOutput({ next, skipped, bases = [] }, { json }) {
  if (json) return JSON.stringify({ ok: true, next, skipped, bases });
  const lines = next
    ? [`${next.kind} #${next.number}${next.pr ? ` (PR #${next.pr})` : ''}: ${next.title} [${next.reason}]`
      + `${next.base ? `, base ${next.base}` : ''}`]
    : ['nothing ready'];
  return [...lines, ...skipped.map((entry) => `skipped #${entry.number} ${entry.code}: ${entry.reason}`)].join('\n');
}

export function parseArgs(argv) {
  if (argv.some((arg) => arg !== '--json')) throw new GitHubError(USAGE);
  return { json: argv.includes('--json') };
}

async function main(argv) {
  const { json } = parseArgs(argv);
  const config = await loadConfig({ root: repoRoot(import.meta.url) });
  const client = createClient({ env: process.env });
  const repoRef = await currentRepo();
  const { ranked, skipped, bases } = await rankCandidates({ client, repoRef, config, now: new Date() });
  const held = await findHeldHotspots({ client, repoRef }, await loadHotspots({ root: repoRoot(import.meta.url) }));
  console.log(formatOutput({ ...chooseNext(ranked, skipped, held), bases }, { json }));
}

if (import.meta.main) {
  const json = process.argv.slice(2).includes('--json');
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    const reason = error instanceof Error ? error.message.split(/\r?\n/)[0] : 'next: failed';
    if (json) console.log(JSON.stringify({ ok: false, reason }));
    console.error(reason);
    process.exitCode = 1;
  }
}
