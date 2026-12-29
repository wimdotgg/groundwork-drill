import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, repoRoot, CONFIG_DIR } from '../lib/config.mjs';
import { apiPath, createClient, currentRepo, repoFromEnv } from '../lib/github.mjs';
import {
  DEFAULT_BASE, findNearestEpic, footerRefusal, isValidSessionId, parseFooter, resolveIssueType,
} from '../lib/issue-model.mjs';
import {
  addMarker, fillTemplate, findFooterBreak, hasMarker, hasMarkerLine, parseSections, parseStateSection, replaceSection, templateSection,
} from '../lib/markdown.mjs';
import { normalizeLabel, sameLogin } from '../lib/trust.mjs';
import './token.mjs'; // exits on an unsupported Node before the script runs

/** @typedef {import('../lib/github.mjs').GitHubClient} GitHubClient */
/** @typedef {{ client: GitHubClient, repo: { owner: string, repo: string }, config: { accounts: { agent: string }, issueTypeLabels?: Record<string, string> }, handoverTemplate: string }} ReleaseContext */

const EXIT_REFUSED = 1;
const EXIT_HELD_BY_OTHER = 3;
const REPO_PATH = '/repos/{owner}/{repo}';
const SESSION_VARIABLE = 'GROUNDWORK_SESSION';
const RELEASED_MARKER = 'released';
const NEEDS_DECISION_LABEL = 'needs-decision';
const HANDOVER_MARKER = 'handover';
const HANDOVER_TEMPLATE_FILE = 'templates/handover-comment.md';
const ALLOWED_FLAGS = ['--decision', '--merged', '--json'];
const CONVERT_TO_DRAFT = 'mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { id } } }';
const DECISION_FILE = (number) => new RegExp(`^docs/decisions/${number}-[A-Za-z0-9._-]+\\.md$`);
const USAGE = 'usage: release.mjs <N> --decision|--merged [--session <id>] [--json]';

export class ReleaseRefusal extends Error {
  /**
   * @param {string} message one line
   * @param {{ exitCode?: number, session?: string|null }} [fields]
   */
  constructor(message, { exitCode = EXIT_REFUSED, session } = {}) {
    super(message);
    this.name = 'ReleaseRefusal';
    this.exitCode = exitCode;
    this.session = session;
  }
}

const newestFirst = (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at);

const isOwnHead = (pull, repoRef) => String(pull.head?.repo?.full_name ?? '').toLowerCase() === `${repoRef.owner}/${repoRef.repo}`.toLowerCase();

// A PR of a fork is returned only when this repository has none, so that the caller can refuse it.
function preferOwnHead(pulls, repoRef) {
  const own = pulls.filter((pull) => isOwnHead(pull, repoRef));
  return own.length > 0 ? own : pulls;
}

async function findPull(client, repoRef, number) {
  const pulls = await client.paginate(apiPath(`${REPO_PATH}/pulls`, repoRef), {
    query: { head: `${repoRef.owner}:issue/${number}`, state: 'all' },
  });
  const candidates = preferOwnHead(pulls.filter((pull) => pull.head?.ref === `issue/${number}`), repoRef).sort(newestFirst);
  return candidates.find((candidate) => candidate.state === 'open') ?? candidates[0] ?? null;
}

async function findEpicPull(client, repoRef, number) {
  const head = `epic/${number}`;
  const pulls = await client.paginate(apiPath(`${REPO_PATH}/pulls`, repoRef), { query: { head: `${repoRef.owner}:${head}`, state: 'all' } });
  const candidates = preferOwnHead(pulls.filter((pull) => pull.head?.ref === head && pull.base?.ref === DEFAULT_BASE), repoRef).sort(newestFirst);
  return candidates.find((candidate) => candidate.state === 'open') ?? candidates.find((candidate) => candidate.merged_at) ?? candidates[0] ?? null;
}

/** Puts the marker above the `---` footer break so the footer stays the last line. */
function markBeforeFooter(body, marker) {
  const lines = body.replace(/\r\n/g, '\n').trimEnd().split('\n');
  const breakIndex = findFooterBreak(lines);
  if (breakIndex === -1) return addMarker(body, marker);
  const head = addMarker(lines.slice(0, breakIndex).join('\n'), marker);
  return `${head}\n${lines.slice(breakIndex).join('\n')}\n`;
}

async function releaseDecision(context, number, session) {
  const { client, repo } = context;
  const pull = await findPull(client, repo, number);
  if (!pull || !isOwnHead(pull, repo)) throw new ReleaseRefusal(`no pull request for issue/${number}`);
  const holder = parseFooter(pull.body)?.session ?? null;
  if (holder === null) throw new ReleaseRefusal(footerRefusal(pull.body, pull.number));
  if (holder !== session) {
    throw new ReleaseRefusal(`PR #${pull.number} footer names session ${holder}, not ${session}`, { exitCode: EXIT_HELD_BY_OTHER, session: holder });
  }
  if (pull.state !== 'open') throw new ReleaseRefusal(`PR #${pull.number} is not open`);
  const issuePath = apiPath(`${REPO_PATH}/issues/{number}`, { ...repo, number });
  const issue = (await client.request('GET', issuePath)).data;
  if (!issue.labels?.some((label) => normalizeLabel(label.name) === NEEDS_DECISION_LABEL)) {
    throw new ReleaseRefusal(`issue #${number} has no \`${NEEDS_DECISION_LABEL}\` label: explain the question in a comment on the issue, apply \`${NEEDS_DECISION_LABEL}\` to it, then rerun`);
  }
  const convert = pull.draft !== true;
  if (convert) await client.graphql(CONVERT_TO_DRAFT, { id: pull.node_id });
  if (hasMarkerLine(pull.body ?? '', RELEASED_MARKER)) return convert;
  const marked = markBeforeFooter(pull.body ?? '', RELEASED_MARKER);
  const body = hasMarkerLine(marked, RELEASED_MARKER) ? marked : `<!-- groundwork:${RELEASED_MARKER} -->\n${pull.body ?? ''}`;
  await client.request('PATCH', apiPath(`${REPO_PATH}/pulls/{number}`, { ...repo, number: pull.number }), { body: { body } });
  return true;
}

function singleLine(text) {
  return text.replace(/\s*\n\s*/g, ' ').trim();
}

function renderHandover(context, { number, pull, session }) {
  const sections = parseSections(pull.body ?? '').sections;
  const stateSection = sections.find((section) => section.name === 'State');
  if (!stateSection) throw new ReleaseRefusal(`PR #${pull.number} has no ## State section`);
  const { fields } = parseStateSection(stateSection);
  const { text, unfilled } = fillTemplate(context.handoverTemplate, {
    issue: number,
    pr: pull.number,
    done: fields.Done && singleLine(fields.Done),
    'follow-ups': fields.Open && singleLine(fields.Open),
    gotchas: fields.Gotchas && singleLine(fields.Gotchas),
    session,
  });
  if (unfilled.length > 0) throw new ReleaseRefusal(`handover not filled: ${unfilled.join(' ')}`);
  return text.trimEnd();
}

async function hasHandover(context, number) {
  const { client, repo, config } = context;
  const commentsPath = apiPath(`${REPO_PATH}/issues/{number}/comments`, { ...repo, number });
  const comments = await client.paginate(commentsPath);
  return comments.some((comment) => sameLogin(comment.user?.login, config.accounts.agent)
    && hasMarker(comment.body ?? '', HANDOVER_MARKER));
}

async function postHandover(context, handover, number) {
  const commentsPath = apiPath(`${REPO_PATH}/issues/{number}/comments`, { ...context.repo, number });
  await context.client.request('POST', commentsPath, { body: { body: handover } });
  return true;
}

async function findDecisionFile(client, repo, { number, pullNumber }) {
  const files = await client.paginate(apiPath(`${REPO_PATH}/pulls/{pullNumber}/files`, { ...repo, pullNumber }));
  const match = files.map((file) => file.filename).find((name) => DECISION_FILE(number).test(name));
  if (!match) throw new ReleaseRefusal(`PR #${pullNumber} has no docs/decisions/${number}-<slug>.md`);
  return match;
}

async function planSpikeDecision(context, { number, pull, epicNumber }) {
  const { client, repo } = context;
  if (epicNumber === null) {
    await findDecisionFile(client, repo, { number, pullNumber: pull.number });
    return null;
  }
  const epicPath = apiPath(`${REPO_PATH}/issues/{number}`, { ...repo, number: epicNumber });
  const epic = (await client.request('GET', epicPath)).data;
  const decisionFile = await findDecisionFile(client, repo, { number, pullNumber: pull.number });
  const decisions = templateSection(epic.body ?? '', 'Decisions') ?? '';
  if (decisions.includes(decisionFile)) return null;
  const url = `https://github.com/${repo.owner}/${repo.repo}/blob/${pull.merge_commit_sha}/${decisionFile}`;
  const line = `- ${pull.merged_at.slice(0, 10)}: Spike #${number} decided in [${decisionFile}](${url}) (PR #${pull.number}).`;
  const body = replaceSection(epic.body ?? '', 'Decisions', decisions === '' ? line : `${decisions}\n${line}`);
  return { body, epicPath };
}

async function appendSpikeDecision(context, plan) {
  if (plan === null) return false;
  await context.client.request('PATCH', plan.epicPath, { body: { body: plan.body } });
  return true;
}

function validateHeadRepository(pull, repo, { number, branch = `issue/${number}`, action = 'close' }) {
  const fullName = pull.head?.repo?.full_name;
  const expected = `${repo.owner}/${repo.repo}`;
  if (String(fullName ?? '').toLowerCase() === expected.toLowerCase()) return;
  throw new ReleaseRefusal(`PR #${pull.number} head repository ${fullName ?? 'none'} is not ${expected}; nothing was changed; only a PR from ${branch} in this repository can ${action} #${number}`);
}

function validateIssueIdentity(issue, repo, number) {
  if (issue.number !== number) {
    throw new ReleaseRefusal(`issue read for #${number} returned #${issue.number}; verify the issue and repository, then rerun`);
  }
  const expectedRepository = `/repos/${repo.owner}/${repo.repo}`.toLowerCase();
  if (!String(issue.repository_url ?? '').toLowerCase().endsWith(expectedRepository)) throw new ReleaseRefusal(`issue #${number} repository ${issue.repository_url ?? 'none'} is not ${repo.owner}/${repo.repo}; nothing was changed; verify the issue repository, then rerun`);
  if (!['open', 'closed'].includes(issue.state)) throw new ReleaseRefusal(`issue #${number} state ${issue.state ?? 'none'} is neither open nor closed; nothing was changed; verify the issue state, then rerun`);
  if (issue.type === undefined) {
    throw new ReleaseRefusal(`issue #${number} type could not be read; restore the issue type, then rerun`);
  }
}

function validateIssueForClose(context, issue, number) {
  validateIssueIdentity(issue, context.repo, number);
  if (resolveIssueType(issue, context.config) === 'Epic') {
    throw new ReleaseRefusal(`issue #${number} is an Epic; only the owner closes an Epic, so release a child issue instead`);
  }
}

async function planMergedRelease(context, { number, pull }) {
  const { client, repo, config } = context;
  const issuePath = apiPath(`${REPO_PATH}/issues/{number}`, { ...repo, number });
  const issue = (await client.request('GET', issuePath)).data;
  const base = pull.base?.ref ?? 'unknown';
  const isChildBase = base !== DEFAULT_BASE;
  if (isChildBase) {
    validateIssueForClose(context, issue, number);
  }
  const isSpike = resolveIssueType(issue, config) === 'Spike';
  const epicNumber = isChildBase || isSpike ? await findNearestEpic(client, repo, issue, config) : null;
  const expectedBase = epicNumber === null ? DEFAULT_BASE : `epic/${epicNumber}`;
  if (isChildBase && base !== expectedBase) {
    throw new ReleaseRefusal(`PR #${pull.number} base ${base} does not match expected ${expectedBase}; nothing was changed; check the parent link of #${number} and which branch PR #${pull.number} was merged into, then ask the owner if both are right`);
  }
  const spikePlan = isSpike ? await planSpikeDecision(context, { number, pull, epicNumber }) : null;
  const handoverExists = await hasHandover(context, number);
  const wasReopened = isChildBase && issue.state === 'open' && (handoverExists || issue.state_reason === 'reopened');
  if (wasReopened) throw new ReleaseRefusal(`issue #${number} was reopened; nothing was changed; finish any remaining work, close it by hand, then rerun`);
  return { close: isChildBase && issue.state === 'open', handoverExists, issuePath, spikePlan };
}

async function releaseMergedEpic(context, { number, session, issue }) {
  const { client, repo } = context;
  if (resolveIssueType(issue, context.config) !== 'Epic') throw new ReleaseRefusal(`no pull request for issue/${number}`);
  const pull = await findEpicPull(client, repo, number);
  if (!pull) throw new ReleaseRefusal(`no landing pull request for Epic #${number}; merge epic/${number} to main, then rerun release --merged`);
  if (pull.state === 'open') throw new ReleaseRefusal(`PR #${pull.number} is open; merge epic/${number} to main, then rerun release --merged`);
  if (!pull.merged_at) throw new ReleaseRefusal(`PR #${pull.number} is closed unmerged; reopen and merge epic/${number} to main, then rerun release --merged`);
  validateHeadRepository(pull, repo, { number, branch: `epic/${number}`, action: 'release' });
  validateIssueIdentity(issue, repo, number);
  if (await hasHandover(context, number)) return false;
  const followUps = issue.state === 'closed' ? 'the Epic is already closed; the owner posts or checks the acceptance comment'
    : 'the owner posts or checks the acceptance comment and closes the Epic as completed';
  const { text, unfilled } = fillTemplate(context.handoverTemplate, {
    issue: number, pr: pull.number, done: `landed as squash ${pull.merge_commit_sha} on main`,
    'follow-ups': followUps, gotchas: 'none', session,
  });
  if (unfilled.length > 0) throw new ReleaseRefusal(`handover not filled: ${unfilled.join(' ')}`);
  return postHandover(context, text.trimEnd(), number);
}

async function releaseMerged(context, number, session) {
  const { client, repo } = context;
  const pull = await findPull(client, repo, number);
  if (!pull || !isOwnHead(pull, repo)) {
    const issue = (await client.request('GET', apiPath(`${REPO_PATH}/issues/{number}`, { ...repo, number }))).data;
    if (!pull || resolveIssueType(issue, context.config) === 'Epic') return releaseMergedEpic(context, { number, session, issue });
  }
  validateHeadRepository(pull, repo, { number, action: pull.base?.ref === DEFAULT_BASE ? 'release' : 'close' });
  if (!pull.merged_at) throw new ReleaseRefusal(`PR #${pull.number} is not merged`);
  const handover = renderHandover(context, { number, pull, session });
  const { close, handoverExists, issuePath, spikePlan } = await planMergedRelease(context, { number, pull });
  if (close) await client.request('PATCH', issuePath, { body: { state: 'closed', state_reason: 'completed' } });
  const posted = !handoverExists && await postHandover(context, handover, number);
  const appended = await appendSpikeDecision(context, spikePlan);
  return close || posted || appended;
}

/**
 * @param {ReleaseContext} context
 * @param {{ number: number, mode: 'decision'|'merged', session: string }} request
 * @throws {ReleaseRefusal|GitHubError}
 */
export async function release(context, { number, mode, session }) {
  const changed = mode === 'decision'
    ? await releaseDecision(context, number, session)
    : await releaseMerged(context, number, session);
  return { ok: true, number, mode, changed };
}

/**
 * @param {string[]} argv
 * @param {Record<string, string|undefined>} env
 * @returns {{ number: number, mode: 'decision'|'merged', session: string, json: boolean }}
 * @throws {ReleaseRefusal}
 */
export function parseArguments(argv, env) {
  const flags = new Set();
  const positional = [];
  let session = env[SESSION_VARIABLE];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--session') {
      session = argv[index + 1];
      if (session === undefined || session.startsWith('--')) throw new ReleaseRefusal('--session needs a value');
      index += 1;
    } else if (argument.startsWith('--')) {
      if (!ALLOWED_FLAGS.includes(argument)) throw new ReleaseRefusal(`unknown flag ${argument}; ${USAGE}`);
      flags.add(argument);
    } else {
      positional.push(argument);
    }
  }
  const number = Number(positional[0]);
  if (positional.length !== 1 || !Number.isInteger(number) || number <= 0) throw new ReleaseRefusal(USAGE);
  if (flags.has('--decision') === flags.has('--merged')) throw new ReleaseRefusal(`choose exactly one of --decision or --merged; ${USAGE}`);
  if (!session) throw new ReleaseRefusal('session id required');
  if (!isValidSessionId(session)) throw new ReleaseRefusal(`invalid session id: ${session}`);
  return { number, mode: flags.has('--decision') ? 'decision' : 'merged', session, json: flags.has('--json') };
}

function report({ json, exitCode, payload }) {
  if (json) console.log(JSON.stringify(payload));
  else if (payload.ok) console.log(`#${payload.number} ${payload.mode}: ${payload.changed ? 'done' : 'already done'}`);
  if (!payload.ok) console.error(payload.reason);
  return exitCode;
}

async function main(argv, env) {
  const json = argv.includes('--json');
  try {
    const request = parseArguments(argv, env);
    const root = repoRoot(import.meta.url);
    const config = await loadConfig({ root });
    const handoverTemplate = await readFile(path.join(root, CONFIG_DIR, HANDOVER_TEMPLATE_FILE), 'utf8');
    const repo = env.GITHUB_REPOSITORY ? repoFromEnv(env) : await currentRepo();
    const result = await release({ client: createClient({ env }), repo, config, handoverTemplate }, request);
    return report({ json, exitCode: 0, payload: result });
  } catch (error) {
    const reason = error.message.split(/\r?\n/)[0];
    const payload = { ok: false, reason, ...(error.session === undefined ? {} : { session: error.session }) };
    return report({ json, exitCode: error.exitCode ?? EXIT_REFUSED, payload });
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2), process.env);
