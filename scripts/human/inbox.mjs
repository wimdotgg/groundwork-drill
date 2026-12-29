import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { adoptionStateOf, loadAdoption } from '../lib/adoption.mjs';
import { GitHubError, apiPath, createClient, currentRepo } from '../lib/github.mjs';
import { loadConfig, repoRoot } from '../lib/config.mjs';
import { IssueTypeError, countedBody, deriveStatus, epicPlanOf, loadIssueFacts, resolveIssueType } from '../lib/issue-model.mjs';
import { requireGateFolder } from '../lib/gate-folder.mjs';
import { findClosingRefs, parseSections, stripCommentsAndFences } from '../lib/markdown.mjs';
import { isTrustedAuthor, normalizeLabel, resolveActor, sameLogin, untrustedBlock, validLabels } from '../lib/trust.mjs';
import { WRAPPER } from './dead-work.mjs';
import { hoursSince, readOverview } from './work-facts.mjs';
import '../agent/token.mjs'; // exits on an unsupported Node before the script runs

requireGateFolder();
const { readGateResult } = await import('../gate/gate-result.mjs');
const { TITLES } = await import('../gate/post.mjs');

/** @typedef {{ title: string, url: string, detail?: string }} InboxItem */
/** @typedef {{ kind: string, message: string, next: string, by: string }} Notice */
/** @typedef {{ key: string, heading: string, items: InboxItem[], unreadable?: string }} Section */

const REPO_PATH = '/repos/{owner}/{repo}';
const UNREADABLE_STATUSES = [403, 404];
const APPROVED = 'APPROVED';
const USAGE = 'usage: inbox.mjs [--json]';
const CODEOWNERS_PATH = '.github/CODEOWNERS';
const ALERT_AUTHOR = 'github-actions[bot]';
const RELEASE_LABEL_PREFIX = 'autorelease:';
const APPROVAL_ENVIRONMENTS = ['production', 'admin'];
const ISSUE_BRANCH = /^refs\/heads\/issue\/(\d+)$/;
const CROSS_REFERENCED = 'cross-referenced';
const FORM_CONTEXT_HEADING = /^###[ \t]+Context[ \t]*$/;
const ANY_HEADING = /^#{1,3}[ \t]/;
const EMPTY_INBOX = 'inbox empty: nothing waits on you';
const SWEEP = 'gate-sweep.yml';
const SHADOW_GATE = 'Gate (shadow)';
const NEXT_PREFIX = 'NEXT: ';
// A sweep that a finished Gate starts (`workflow_run`) judges no head again, so it does not show that the full sweep works.
const FULL_SWEEP_EVENTS = ['schedule', 'workflow_dispatch'];
// GitHub starts an hourly schedule many hours late, so a shorter limit would report a sweep that works.
const SWEEP_LIMIT_HOURS = 24;
const START_SWEEP = `${WRAPPER} gh workflow run ${SWEEP} --ref main`;
const NO_RESULT = `No result. A full sweep posts the cause and the repair step. Start one: \`${START_SWEEP}\`.`;
const UNFINISHED = '; an older Gate check is unfinished and may block the PR; if the PR stays blocked, a new commit frees it';
const MAX_LINE_LENGTH = 200;
export const UNREACHABLE = 'github-unreachable';

const labelName = (label) => (typeof label === 'string' ? label : label?.name);
const labelNames = (item) => (item.labels ?? []).map(labelName).filter(Boolean);
const hasLabel = (labels, name) => labels.some((label) => normalizeLabel(label) === name);
const sameRepository = (fullName, { owner, repo }) => String(fullName ?? '').toLowerCase() === `${owner}/${repo}`.toLowerCase();

// Titles come from whoever opened the item: an untrusted author's text is fenced, never shown as plain text.
export function itemFor(item, { kind, config }) {
  const heading = `#${item.number} ${String(item.title).replace(/\s+/g, ' ')}`;
  const login = item.user?.login ?? '';
  const title = isTrustedAuthor({ login, kind }, config) ? heading : untrustedBlock(heading, login);
  return { title, url: item.html_url };
}

/** One line of someone else's text without control and format characters, cut to a length that fits a list. */
export const plainLine = (line) => [...line.replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').trim()].slice(0, MAX_LINE_LENGTH).join('');

// Only 403 and 404 mean "this token cannot read it"; any other failure is a real error and stops the run.
const isUnreadable = (error) => error instanceof GitHubError && UNREADABLE_STATUSES.includes(error.status);

const isOverdue = (run, { now }) => hoursSince(run.created_at, now) >= SWEEP_LIMIT_HOURS;

function cancelledProblem(runs, source) {
  const oldest = runs.at(-1);
  if (!oldest) return 'no full sweep has run';
  return isOverdue(oldest, source) ? `every full sweep of the last ${hoursSince(oldest.created_at, source.now)}h was cancelled: ${runs[0].html_url}` : null;
}

function sweepProblem(run, source) {
  if (run.status === 'completed' && run.conclusion !== 'success') return `the newest full sweep ended in ${run.conclusion}: ${run.html_url}`;
  return isOverdue(run, source) ? `the newest full sweep is ${hoursSince(run.created_at, source.now)}h old: ${run.html_url}` : null;
}

async function readFullSweeps({ client, repoRef }, branch) {
  const path = apiPath(`${REPO_PATH}/actions/workflows/${SWEEP}/runs`, repoRef);
  const answers = await Promise.all(FULL_SWEEP_EVENTS.map((event) => client.request('GET', path, { query: { branch, event, per_page: 100 } })));
  return answers.flatMap(({ data }) => data.workflow_runs).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

async function readSweep(source) {
  const { defaultBranch, hasSweep } = await source.overview();
  if (!hasSweep) return { problem: null, isGateOn: false };
  try {
    const runs = await readFullSweeps(source, defaultBranch);
    // GitHub cancels a waiting sweep job when an event judgement of the same head replaces it, so that says nothing about the sweep.
    const run = runs.find(({ conclusion }) => conclusion !== 'cancelled');
    if (!run) return { problem: cancelledProblem(runs, source), isGateOn: false };
    // A sweep is skipped while GATE_MODE is unset: Gate is off, not broken.
    const isGateOn = run.conclusion !== 'skipped';
    return { problem: isGateOn ? sweepProblem(run, source) : null, isGateOn };
  } catch (error) {
    if (!isUnreadable(error)) throw error;
    return { problem: `the full sweeps are unreadable (${error.message})`, isGateOn: false };
  }
}

export async function sweepNotices(source) {
  const { problem } = await source.sweep();
  const next = `Inspect .github/workflows/${SWEEP} and its newest run, then start a full sweep: \`${START_SWEEP}\`.`;
  return problem ? [{ kind: 'sweep-down', message: `${SWEEP}: ${problem}`, next, by: 'agent' }] : [];
}

export function unreachableNotice(reason) {
  const next = 'Check the network and https://www.githubstatus.com, then rerun `node scripts/gw.mjs status`.';
  return { kind: UNREACHABLE, message: reason, next, by: 'agent' };
}

function describeGate(result) {
  if (!result) return `Gate: ${NO_RESULT}`;
  const state = `${result.name === SHADOW_GATE ? SHADOW_GATE : 'Gate'}: ${plainLine(result.title ?? 'result without a title')}`;
  const next = result.summary.split(/\r?\n/).find((line) => line.startsWith(NEXT_PREFIX));
  const step = result.title === TITLES.fail && next ? `; ${plainLine(next.slice(NEXT_PREFIX.length))}` : '';
  return `${state}${step}${result.hasUnfinished && result.title !== TITLES.pending ? UNFINISHED : ''}`;
}

async function judgedPull(number, { overview, sweep }) {
  try {
    const { isGateOn } = await sweep();
    return isGateOn ? (await overview()).pulls.find((candidate) => candidate.number === number) : null;
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    // Not swallowed: sweepNotices awaits the same memoized reads and reports the outage. Here it would only cost the PR its row.
    return null;
  }
}

async function gateDetail({ number }, context) {
  const { client, repoRef, config } = context;
  const pull = await judgedPull(number, context);
  if (!pull) return null;
  try {
    const target = { headSha: pull.headRefOid, baseRef: pull.baseRefName, modes: ['active', 'shadow'] };
    return describeGate(await readGateResult({ client, repo: repoRef, config }, target));
  } catch (error) {
    if (!isUnreadable(error)) throw error;
    return 'Gate: unreadable';
  }
}

async function pullItem(pull, context, ownDetail) {
  const detail = [ownDetail, await gateDetail(pull, context)].filter(Boolean).join('; ');
  return { ...itemFor(pull, { kind: 'pull-request', config: context.config }), ...(detail && { detail }) };
}

const isReleasePull = (pull) => labelNames(pull).some((label) => normalizeLabel(label).startsWith(RELEASE_LABEL_PREFIX));

/**
 * CODEOWNERS patterns as written (a leading slash anchors, a trailing slash marks a directory).
 * @param {string} codeowners
 * @returns {string[]}
 */
export function parseProtectedPatterns(codeowners) {
  return codeowners.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => line.split(/\s+/)[0]);
}

// Gitignore-style: a pattern with a slash before its last character is anchored to the root, otherwise it
// matches a path segment at any depth. A match on a directory covers every file below it.
function matchesPattern(parts, pattern) {
  const directoryOnly = pattern.endsWith('/');
  const glob = pattern.replace(/^\//, '').replace(/\/$/, '');
  const anchored = pattern.replace(/\/$/, '').includes('/');
  return parts.some((_, index) => {
    const isDirectory = index < parts.length - 1;
    if (directoryOnly && !isDirectory) return false;
    return path.posix.matchesGlob(anchored ? parts.slice(0, index + 1).join('/') : parts[index], glob);
  });
}

export function isProtectedPath(file, patterns) {
  const parts = file.split('/');
  return patterns.some((pattern) => matchesPattern(parts, pattern));
}

// Conflicting type labels may hide an Epic, so they are listed; a native type outside the five stays out.
function epicCandidates(issue, config) {
  try {
    return resolveIssueType(issue, config) === 'Epic' ? [{ epic: issue }] : [];
  } catch (error) {
    if (!(error instanceof IssueTypeError)) throw error;
    return issue.type ? [] : [{ epic: issue, conflict: { detail: error.message } }];
  }
}

async function proposedEpics({ openIssues, client, repoRef, config, adoption }) {
  const items = [];
  const found = (await openIssues()).flatMap((issue) => epicCandidates(issue, config));
  const baseline = found.length > 0 ? await adoption() : null;
  // A baselined Epic waits for nobody until it is picked up.
  for (const { epic, conflict } of found.filter((candidate) => adoptionStateOf(baseline, candidate.epic) !== 'baselined')) {
    const plan = conflict ? null : await epicPlanOf(client, repoRef, epic.number, { config });
    if (plan) {
      const detail = plan.next ?? plan.reviewStep;
      if (detail) items.push({ ...itemFor(epic, { kind: 'issue', config }), detail });
      continue;
    }
    const timeline = await client.paginate(apiPath(`${REPO_PATH}/issues/{number}/timeline`, { ...repoRef, number: epic.number }));
    if (conflict || !hasLabel(validLabels({ labels: labelNames(epic), timeline }, config), 'accepted')) items.push({ ...itemFor(epic, { kind: 'issue', config }), ...conflict });
  }
  return items;
}

async function needsDecision(context) {
  const { openIssues, openPulls, config } = context;
  const issues = (await openIssues()).filter((issue) => hasLabel(labelNames(issue), 'needs-decision'));
  const pulls = (await openPulls()).filter((pull) => hasLabel(labelNames(pull), 'needs-decision'));
  const pullItems = await Promise.all(pulls.map((pull) => pullItem(pull, context, 'PR')));
  return [...issues.map((issue) => itemFor(issue, { kind: 'issue', config })), ...pullItems];
}

async function isApprovedOnHead(pull, { client, repoRef, config }) {
  const reviews = await client.paginate(apiPath(`${REPO_PATH}/pulls/{number}/reviews`, { ...repoRef, number: pull.number }));
  return reviews.some((review) => review.state === APPROVED && review.commit_id === pull.head?.sha
    && sameLogin(review.user?.login, config.accounts.owner));
}

async function touchesProtectedPath(pull, { client, repoRef }, patterns) {
  const files = await client.paginate(apiPath(`${REPO_PATH}/pulls/{number}/files`, { ...repoRef, number: pull.number }));
  return files.some(({ filename }) => isProtectedPath(filename, patterns));
}

function targetsDefaultBranch(pull) {
  if (!pull.base?.ref) throw new GitHubError(`PR #${pull.number} base.ref is missing; refresh the PR data and rerun inbox`);
  if (!pull.base.repo?.default_branch) {
    throw new GitHubError(`PR #${pull.number} base.repo.default_branch is missing; refresh the PR data and rerun inbox`);
  }
  return pull.base.ref === pull.base.repo.default_branch;
}

// GitHub reads CODEOWNERS from the base branch; this reads the working copy.
async function protectedPulls(context) {
  const { openPulls, repoRef, root } = context;
  const patterns = parseProtectedPatterns(await readFile(path.join(root, CODEOWNERS_PATH), 'utf8'));
  const items = [];
  for (const pull of await openPulls()) {
    if (pull.draft || isReleasePull(pull) || !sameRepository(pull.head?.repo?.full_name, repoRef)) continue;
    if (!targetsDefaultBranch(pull)) continue;
    if (!await touchesProtectedPath(pull, context, patterns)) continue;
    if (!await isApprovedOnHead(pull, context)) items.push(await pullItem(pull, context));
  }
  return items;
}

async function releasePulls(context) {
  return Promise.all((await context.openPulls()).filter(isReleasePull).map((pull) => pullItem(pull, context)));
}

async function pendingApprovals({ client, repoRef }) {
  const query = { status: 'waiting' };
  const runs = await client.paginate(apiPath(`${REPO_PATH}/actions/runs`, repoRef), { query, itemsKey: 'workflow_runs' });
  const items = [];
  for (const run of runs) {
    const pending = await client.paginate(apiPath(`${REPO_PATH}/actions/runs/{id}/pending_deployments`, { ...repoRef, id: run.id }));
    const environments = pending.map((entry) => entry.environment?.name).filter((name) => APPROVAL_ENVIRONMENTS.includes(name));
    if (environments.length > 0) items.push({ title: `${run.name} #${run.id}`, url: run.html_url, detail: environments.join(', ') });
  }
  return items;
}

async function alertIssues({ openIssues, config }) {
  const alerts = (await openIssues()).filter((issue) => sameLogin(issue.user?.login, ALERT_AUTHOR));
  return alerts.map((issue) => itemFor(issue, { kind: 'issue', config }));
}

async function orphanDetail(number, { client, repoRef, config, now, adoption }) {
  try {
    const facts = await loadIssueFacts(client, { ...repoRef, number }, { config, adoption: await adoption() });
    return deriveStatus(facts, { config, now }).status === 'orphaned' ? `delete branch issue/${number}` : null;
  } catch (error) {
    if (!(error instanceof IssueTypeError)) throw error;
    return error.message;
  }
}

async function orphanedClaims({ openIssues, openPulls, client, repoRef, config, now, adoption }) {
  const refs = await client.paginate(apiPath(`${REPO_PATH}/git/matching-refs/heads/issue/`, repoRef));
  const issuesByNumber = new Map((await openIssues()).map((issue) => [issue.number, issue]));
  const withOpenPull = new Set((await openPulls())
    .filter((pull) => sameRepository(pull.head?.repo?.full_name, repoRef))
    .map((pull) => pull.head?.ref));
  const claimed = refs.map(({ ref }) => ISSUE_BRANCH.exec(ref)?.[1]).filter(Boolean).map(Number)
    .filter((number) => issuesByNumber.has(number) && !withOpenPull.has(`issue/${number}`));
  const items = [];
  for (const number of claimed) {
    const detail = await orphanDetail(number, { client, repoRef, config, now, adoption });
    if (detail) items.push({ ...itemFor(issuesByNumber.get(number), { kind: 'issue', config }), detail });
  }
  return items;
}

// Web-form bodies (4.3) use `### Context`; parseSections only reads `##`, so that fallback scans the stripped text itself.
function contextSection(body) {
  const { byName } = parseSections(body);
  if (byName.Context !== undefined) return byName.Context;
  const lines = stripCommentsAndFences(body).split('\n');
  const start = lines.findIndex((line) => FORM_CONTEXT_HEADING.test(line));
  if (start === -1) return '';
  const length = lines.slice(start + 1).findIndex((line) => ANY_HEADING.test(line));
  return lines.slice(start + 1, length === -1 ? undefined : start + 1 + length).join('\n');
}

const namesReport = (body, number) => new RegExp(`Reported in #${number}(?!\\d)`).test(contextSection(countedBody(body)));

function isLinkedTask(source, { number, repoRef, config }) {
  if (source.pull_request || !sameRepository(source.repository?.full_name, repoRef)) return false;
  if (!isTrustedAuthor({ login: source.user?.login ?? '', kind: 'issue' }, config)) return false;
  return namesReport(source.body, number);
}

async function hasLinkedTask(report, { client, repoRef, config }) {
  const timeline = await client.paginate(apiPath(`${REPO_PATH}/issues/{number}/timeline`, { ...repoRef, number: report.number }));
  return timeline.some((event) => event.event === CROSS_REFERENCED && event.source?.issue
    && isLinkedTask(event.source.issue, { number: report.number, repoRef, config }));
}

// The sweep opened it for a dependency update. Once no open PR closes it any more, somebody has to look at it.
// Like the sweep, it takes only a single reference to an issue of this repository for a link.
async function isUpdateIssue({ number, user }, { openPulls, repoRef, config }) {
  if (!sameLogin(user?.login, resolveActor('app:release', config))) return false;
  return (await openPulls()).some((pull) => {
    const [ref, ...others] = findClosingRefs(pull.body ?? '');
    const isHere = ref?.owner === null || sameRepository(`${ref?.owner}/${ref?.repo}`, repoRef);
    return sameLogin(pull.user?.login, 'dependabot[bot]') && ref?.number === number && others.length === 0 && isHere;
  });
}

async function untrustedReports({ openIssues, openPulls, client, repoRef, config }) {
  const reports = (await openIssues()).filter((issue) => !isTrustedAuthor({ login: issue.user?.login ?? '', kind: 'issue' }, config)
    && !sameLogin(issue.user?.login, ALERT_AUTHOR));
  const items = [];
  for (const report of reports) {
    if (await isUpdateIssue(report, { openPulls, repoRef, config })) continue;
    if (await hasLinkedTask(report, { client, repoRef, config })) continue;
    items.push({ ...itemFor(report, { kind: 'issue', config }), detail: `opened ${String(report.created_at).slice(0, 10)}` });
  }
  return items;
}

const SECTIONS = [
  { key: 'proposed-epics', heading: 'Epics to accept', load: proposedEpics },
  { key: 'needs-decision', heading: 'Needs decision', load: needsDecision },
  { key: 'protected-pulls', heading: 'Protected-path PRs awaiting you', load: protectedPulls },
  { key: 'release-pull', heading: 'Release PR', load: releasePulls },
  { key: 'pending-approvals', heading: 'Pending production and admin approvals', load: pendingApprovals },
  { key: 'alert-issues', heading: 'Alert issues', load: alertIssues },
  { key: 'orphaned-claims', heading: 'Orphaned claims', load: orphanedClaims },
  { key: 'untrusted-reports', heading: 'Untrusted reports to triage', load: untrustedReports },
];

function memoize(load) {
  let pending = null;
  return () => {
    pending ??= load();
    return pending;
  };
}

async function loadSection({ key, heading, load }, context) {
  try {
    return { key, heading, items: await load(context) };
  } catch (error) {
    if (!isUnreadable(error)) throw error;
    return { key, heading, items: [], unreadable: error.message.split(/\r?\n/)[0] };
  }
}

const listOpen = ({ client, repoRef }, resource) => client.paginate(apiPath(`${REPO_PATH}/${resource}`, repoRef), { query: { state: 'open' } });
const openIssueReader = (source) => memoize(async () => (await listOpen(source, 'issues')).filter((issue) => !issue.pull_request));

/** The reads that the sections, the notices and gw status share; each is made at most once. */
export function createSource(context) {
  const source = { ...context, openIssues: openIssueReader(context), overview: memoize(() => readOverview(context)) };
  return { ...source, sweep: memoize(() => readSweep(source)) };
}

/**
 * Each section loads on its own: a read the token cannot make marks that section unreadable and never drops it.
 * @param {{ client: import('../lib/github.mjs').GitHubClient, repoRef: { owner: string, repo: string }, config: object, root: string,
 *   now?: Date, openIssues?: () => Promise<object[]> }} input the readers of `createSource` share their reads with the caller
 * @returns {Promise<Section[]>}
 */
export async function collectInbox({ now = new Date(), ...input }) {
  const openPulls = memoize(() => listOpen(input, 'pulls'));
  const adoption = memoize(() => loadAdoption(input.client, input.repoRef));
  const context = { ...createSource({ ...input, now }), ...input, openPulls, adoption };
  // Waits for every section, so that the reported failure does not depend on which request ended first.
  const loads = await Promise.allSettled(SECTIONS.map((section) => loadSection(section, context)));
  const failure = loads.find(({ status }) => status === 'rejected');
  if (failure) throw failure.reason;
  return loads.map(({ value }) => value);
}

/** @returns {Promise<{ sections: Section[], notices: Notice[] }>} */
export async function collectReport(context) {
  const source = createSource(context);
  const sections = await collectInbox(source);
  return { sections, notices: await sweepNotices(source) };
}

const isEmpty = (sections, notices) => notices.length === 0 && sections.every((section) => section.items.length === 0 && !section.unreadable);

const formatItem = ({ title, url, detail }) => `  ${title}${detail ? ` [${detail}]` : ''}\n    ${url}`;

function formatSection({ heading, items, unreadable }) {
  if (unreadable) return [`${heading}: unreadable (${unreadable})`];
  return [`${heading} (${items.length})`, ...items.map(formatItem)];
}

const formatNotice = ({ kind, message, next, by }) => `  ${kind}: ${message}\n    next (${by}): ${next}`;
export const formatNotices = (notices) => (notices.length > 0 ? ['Notices', ...notices.map(formatNotice)] : []);

/**
 * @param {Section[]} sections
 * @param {{ json: boolean, notices?: Notice[] }} options
 * @returns {string}
 */
export function formatOutput(sections, { json, notices }) {
  const empty = isEmpty(sections, notices ?? []);
  if (json) return JSON.stringify({ ok: true, empty, notices, sections });
  if (empty) return EMPTY_INBOX;
  const shown = sections.filter((section) => section.items.length > 0 || section.unreadable);
  return [...formatNotices(notices ?? []), ...shown.flatMap(formatSection)].join('\n');
}

export function parseArgs(argv) {
  if (argv.some((arg) => arg !== '--json')) throw new GitHubError(USAGE);
  return { json: argv.includes('--json') };
}

function reportOutage(reason, { json }) {
  const notices = [unreachableNotice(reason)];
  console.log(json ? JSON.stringify({ ok: false, reason, notices }) : formatNotices(notices).join('\n'));
  console.error(reason);
  process.exitCode = 1;
}

async function main(argv) {
  const { json } = parseArgs(argv);
  const root = repoRoot(import.meta.url);
  const config = await loadConfig({ root });
  try {
    const client = createClient({ env: process.env });
    const { sections, notices } = await collectReport({ client, repoRef: await currentRepo(), config, root, now: new Date() });
    console.log(formatOutput(sections, { json, notices }));
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    reportOutage(error.message, { json });
  }
}

if (import.meta.main) {
  const json = process.argv.slice(2).includes('--json');
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    const reason = error instanceof Error ? error.message.split(/\r?\n/)[0] : 'inbox: failed';
    if (json) console.log(JSON.stringify({ ok: false, reason }));
    console.error(reason);
    process.exitCode = 1;
  }
}
