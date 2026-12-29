import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { adoptionStateOf, isFromBeforeAdoption, readAdoption } from '../lib/adoption.mjs';
import { readActivity } from '../lib/approval-view.mjs';
import { runValidator } from '../lib/ci.mjs';
import { CONFIG_DIR } from '../lib/config.mjs';
import { GitHubError, apiPath } from '../lib/github.mjs';
import {
  ISSUE_TYPES, TITLE_TYPES, findNearestEpic, isHotfixLane, isStandaloneTask, loadIssueFacts, normalizeIssueBody,
  parseConventionalTitle, resolveBase, validateIssueBody, validateTaskBody,
} from '../lib/issue-model.mjs';
import {
  criterionIds, findClosingRefs, firstHiddenLine, parseSections, parseTable, stripCommentsAndFences, unclosedComment,
} from '../lib/markdown.mjs';
import {
  isTrustedAuthor, latestLabeledEvent, normalizeLabel, resolveActor, sameLogin, validLabels,
} from '../lib/trust.mjs';

/** @typedef {import('../lib/ci.mjs').ValidatorContext} ValidatorContext */
/** @typedef {import('../lib/ci.mjs').ValidatorResult} ValidatorResult */
/** @typedef {import('../lib/issue-model.mjs').IssueFacts} IssueFacts */
/** @typedef {{ filename: string, previousFilename: string|null, status: string, additions: number, deletions: number, patch: string|null }} PrFile */
/** @typedef {{ number: number, title: string, body: string, draft: boolean, author: string, headRef: string,
 *   headRepo: string, headSha: string, baseRef: string|null, labels: string[], validLabels: string[], keepsBranch?: true }} PrFacts   headRepo is owner/name;
 *   keepsBranch: from before the adoption, by a trusted author, so its branch needs no issue/N */
/** @typedef {{ eventName: string, action?: string|null, repo: string, pr: PrFacts|null, closingRefs: Array<{ keyword: string, owner: string|null, repo: string|null, number: number }>,
 *   issue: IssueFacts|null, pair: object|null, expectedBase: string|null, noIssueLabeledAt: string|null, headArrivedAt: string|null, files: PrFile[], stateTemplate: string|null,
 *   commitAuthors: string[], commitMessages: string[], renamedBy: string[] }} PrMetadataFacts
 *   repo is owner/name. issue: the single same-repository closing reference's issue, else null; files: only for Spike issues and plan PRs, else [];
 *   pair: the Epic pair with its issue, planExists and sync measurement, null for other heads; expectedBase: nearest Epic's base, null without one;
 *   headArrivedAt: the newest arrival on the PR branch (repository activity timestamp; its SHA must be the head), or a later head_ref_force_pushed,
 *   reopened, base_ref_changed or automatic_base_change_succeeded event (timeline and issue events), read only when no-issue is present on a PR from this repository;
 *   commitAuthors, commitMessages and commitShas: one entry per PR commit in the same order, read only for Dependabot PRs; the login is empty when unknown or not proven;
 *   renamedBy: actor of every `renamed` timeline event; action: the payload action, absent in older facts */

export const name = 'pr-metadata';

const PULL_REQUEST_EVENT = 'pull_request';
const MERGE_GROUP_EVENT = 'merge_group';
const NO_ISSUE_LABEL = 'no-issue';
const SYNCHRONIZE_ACTION = 'synchronize';
const REOPENED_ACTION = 'reopened';
// Actions that void no-issue: protected-labels removes the label on them, and the gate refuses it on their runs.
const NO_ISSUE_VOIDING_ACTIONS = new Set([SYNCHRONIZE_ACTION, REOPENED_ACTION]);
const DEPENDENCIES_LABEL = 'dependencies';
const AUTOMATED_LABEL = 'automated';
const NEEDS_FORMAT_LABEL = 'needs-format';
const ACCEPTED_LABEL = 'accepted';
const DEPENDABOT_ACTOR = 'dependabot[bot]';
const RELEASE_ACTOR = 'app:release';
const RELEASE_BRANCH_PREFIX = 'release-please--';
const NOT_FOUND = 404;
const SPIKE_TYPE = 'Spike';
const CRITERION_PREFIX = 'AC';
const CRITERIA_TYPES = ['Feature', 'Bug', 'Chore'];
const CRITERIA_HEADING = 'Acceptance criteria';
const NO_RESPONSE = '_No response_';
const MAX_QUOTED_LENGTH = 200;
const TEMPLATE_PATH = ['templates', 'state-section.md'];
const DEPENDABOT_REQUIRED_ISSUE_TYPE = 'Chore';
const ISSUE_PATH = '/repos/{owner}/{repo}/issues/{number}';
const PULL_PATH = '/repos/{owner}/{repo}/pulls/{number}';
const TIMELINE_PATH = '/repos/{owner}/{repo}/issues/{number}/timeline';
const ISSUE_EVENTS_PATH = '/repos/{owner}/{repo}/issues/{number}/events';
const FILES_PATH = '/repos/{owner}/{repo}/pulls/{number}/files';
const COMMITS_PATH = '/repos/{owner}/{repo}/pulls/{number}/commits';
const ACTIVITY_PATH = '/repos/{owner}/{repo}/activity';
// Repository activity types that put a commit on a branch; branch_deletion is the only other type.
const ARRIVAL_ACTIVITY_TYPES = new Set(['push', 'force_push', 'branch_creation', 'pr_merge', 'merge_queue_merge']);
// Events that void an earlier label even when the head SHA is unchanged. GitHub documents base_ref_changed and
// automatic_base_change_succeeded as issue events only, so they are read from both endpoints.
const FORCE_PUSH_EVENT = 'head_ref_force_pushed';
const REOPENED_EVENT = 'reopened';
const BASE_CHANGED_EVENT = 'base_ref_changed';
const AUTOMATIC_BASE_CHANGE_EVENT = 'automatic_base_change_succeeded';
const VOIDING_EVENTS = [FORCE_PUSH_EVENT, REOPENED_EVENT, BASE_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_EVENT];
const RENAMED_EVENT = 'renamed';
const BRANCH_PATTERN = /^issue\/\d+$/;
const PAIR_PATTERN = /^(plan|sync|epic)\/([1-9]\d*)$/;
const PLAN_PATH = (epic) => `docs/plans/${epic}.md`;
const UPDATE_PAIR = /\bfrom\s+(\S+)\s+to\s+(\S+)/gi;
const LINK_SYNTAX = /\[([^\]]*)\]\([^)]*\)/g;
const HTML_TAG = /<\/?[A-Za-z][^<>]*>/g;
const VERSION = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+][0-9A-Za-z.+-]*)?$/;
const VERSION_DECORATION = /^[`'"*([]+|[`'"*,.;:)\]]+$/g;
const UPDATE_RANK = { patch: 0, minor: 1, major: 2 };
const MAX_LISTED_COMMITS = 250;
const TRAILER_HEADER = 'updated-dependencies:';
const TRAILER_KEYS = new Set(['dependency-name', 'dependency-version', 'dependency-type', 'update-type', 'dependency-group']);
const TRAILER_FIELD = /^(?:- |  )([a-z-]+): (.*)$/;
const TRAILER_ENTRY = /^(?:-\s*)?["']?(?:dependency-name|update-type)["']?\s*:/i;
const TRAILER_UPDATE_TYPE = /^version-update:semver-(major|minor|patch)$/;
const EVIDENCE_HEADER = /^evidence/i;
const HTML_ENTITY = /&#?\w+;/g;
const HIDDEN_CHARACTERS = /[​-‍⁠﻿]/g;
export const MEANINGFUL_CHARACTER = /[\p{L}\p{N}]/u;
// Cells that look filled but carry no evidence; compared case-insensitively after trimming punctuation.
const FILLER_EVIDENCE = ['tbd', 'todo', 'n/a', 'none', 'pending'];
export const PLACEHOLDER_TOKEN = /<[^<>\n]+>/g;
const STATE_SECTION = 'State';
const STATE_FIELD_LINE = /^[\s>*_~`+-]*([A-Za-z][A-Za-z ]*?)[\s*_~`]*:[\s*_~`]*(.*)$/;
const RELEASE_TYPE_RANK = { feat: 2, fix: 1 };
const RELEASE_NOTES = 'Release notes';
const FORBIDDEN_NOTES_HEADINGS = ['Evidence', 'State', 'Review log', 'Executed checks', 'Unexecuted checks', 'Summary', 'Risk and rollback'];
const COMMIT_MARKERS = /BEGIN_COMMIT_OVERRIDE|END_COMMIT_OVERRIDE|BEGIN_NESTED_COMMIT|END_NESTED_COMMIT/;
const MERGE_METHOD_TEXT = { merge: 'merge commit; never squash or rebase.', squash: 'squash.' };

function emptyFacts(eventName) {
  return {
    eventName,
    action: null,
    repo: '',
    pr: null,
    closingRefs: [],
    issue: null,
    noIssueLabeledAt: null,
    headArrivedAt: null,
    files: [],
    stateTemplate: null,
    commitAuthors: [],
    commitMessages: [],
    renamedBy: [],
  };
}

export function hasLabel(labels, label) {
  return labels.some((candidate) => normalizeLabel(candidate) === label);
}

function isDependabotAuthor(login, config) {
  return sameLogin(login, resolveActor(DEPENDABOT_ACTOR, config));
}

/** The release App is exempt only for what release-please opens: a PR into main from its own branch in this repository. */
export function isReleasePull({ author, headRef, headRepo, baseRef, repo }, config) {
  return sameLogin(author, resolveActor(RELEASE_ACTOR, config)) && sameLogin(headRepo, repo)
    && baseRef === 'main' && String(headRef).startsWith(RELEASE_BRANCH_PREFIX);
}

function isSameRepository(ref, repoName) {
  return ref.owner === null || sameLogin(`${ref.owner}/${ref.repo}`, repoName);
}

function requirePull(payload) {
  const pull = payload?.pull_request;
  if (!Number.isInteger(pull?.number)) throw new Error('pull_request.number is missing from the event payload');
  if (!pull.head?.sha || !pull.head?.ref) throw new Error('pull_request.head is missing from the event payload');
  return pull;
}

async function loadClosedIssue(ctx, closingRefs) {
  const repoName = `${ctx.repo.owner}/${ctx.repo.repo}`;
  if (closingRefs.length !== 1 || !isSameRepository(closingRefs[0], repoName)) return null;
  try {
    return await loadIssueFacts(ctx.client, { ...ctx.repo, number: closingRefs[0].number }, { config: ctx.config, adoption: ctx.adoption });
  } catch (error) {
    // A reference to a missing issue is a content problem for evaluate, not a crash.
    if (error instanceof GitHubError && error.status === NOT_FOUND) return null;
    throw error;
  }
}

function eventTimes(events, eventName) {
  return events.filter((item) => item.event === eventName).map((item) => new Date(item.created_at).getTime()).filter(Number.isFinite);
}

// Server-side arrival of the head in this PR: the newest arrival on the PR branch (repository activity, server time),
// pushed later by a force push, a reopen or a base change. Stateless, so it holds on every event type. Activity is per
// branch, not per PR, so the timeline events cover what a repeated SHA would hide. The newest entry must be the head: an
// older entry for the same SHA would hide a push the listing has not caught up with, or a branch that moved on. The
// run's own push is an activity entry, so none found means the data is wrong: throw rather than guess.
async function loadHeadArrival(ctx, { number, headRef, headSha }, timeline) {
  const issueEvents = await ctx.client.paginate(apiPath(ISSUE_EVENTS_PATH, { ...ctx.repo, number }));
  const activities = await ctx.client.paginate(apiPath(ACTIVITY_PATH, ctx.repo), { query: { ref: `refs/heads/${headRef}` } });
  const arrivals = activities
    .filter((activity) => ARRIVAL_ACTIVITY_TYPES.has(activity.activity_type))
    .map((activity) => ({ after: activity.after, time: new Date(activity.timestamp).getTime() }))
    .filter((arrival) => Number.isFinite(arrival.time));
  if (arrivals.length === 0) throw new Error(`no push of head ${headSha} to ${headRef} found in the repository activity for PR #${number}`);
  const newestTime = Math.max(...arrivals.map((arrival) => arrival.time));
  const movedOn = arrivals.find((arrival) => arrival.time === newestTime && arrival.after !== headSha);
  if (movedOn) throw new Error(`the newest arrival on ${headRef} is ${movedOn.after}, not head ${headSha} (listing lag or moved branch) for PR #${number}; re-run later`);
  const voidingTimes = VOIDING_EVENTS.flatMap((eventName) => [...eventTimes(timeline, eventName), ...eventTimes(issueEvents, eventName)]);
  return new Date(Math.max(newestTime, ...voidingTimes)).toISOString();
}

const claimsDependabot = (commit) => sameLogin(commit.author?.login, DEPENDABOT_ACTOR);

/**
 * GitHub takes the author login from the e-mail in the commit, which anyone can write, and signs a squash in the name of
 * whoever opened the PR. So a commit is Dependabot's only when it is verified and Dependabot itself pushed it to headRef.
 */
export async function loadCommitFacts(client, { headRef, ...params }) {
  const commits = await client.paginate(apiPath(COMMITS_PATH, params));
  const activity = commits.some(claimsDependabot) ? await readActivity(client, params, headRef) : [];
  const pushed = new Set(activity.filter((entry) => sameLogin(entry.actor?.login, DEPENDABOT_ACTOR)).map((entry) => entry.after));
  const isUnproven = (commit) => claimsDependabot(commit) && !(commit.commit?.verification?.verified === true && pushed.has(commit.sha));
  return { commitAuthors: commits.map((commit) => (isUnproven(commit) ? '' : commit.author?.login ?? '')),
    commitMessages: commits.map((commit) => commit.commit?.message ?? ''), commitShas: commits.map((commit) => commit.sha) };
}

export function dependabotCommitsAreTrusted(commitAuthors, config) {
  const dependabot = resolveActor(DEPENDABOT_ACTOR, config);
  return commitAuthors.length > 0 && commitAuthors.length < MAX_LISTED_COMMITS && commitAuthors.every((login) => sameLogin(login, dependabot));
}

async function loadFiles(ctx, params) {
  const rawFiles = await ctx.client.paginate(apiPath(FILES_PATH, params));
  return rawFiles.map((file) => ({
    filename: file.filename,
    previousFilename: file.previous_filename ?? null,
    status: file.status,
    additions: file.additions ?? 0,
    deletions: file.deletions ?? 0,
    patch: file.patch ?? null,
  }));
}

function pairFor(headRef) {
  const match = PAIR_PATTERN.exec(headRef);
  return match ? { kind: match[1] === 'epic' ? 'landing' : match[1], epic: Number(match[2]) } : null;
}
async function loadMergedChildren(ctx, epic) {
  try {
    const pulls = await ctx.client.paginate(apiPath('/repos/{owner}/{repo}/pulls', ctx.repo), { query: { base: `epic/${epic}`, state: 'closed' } });
    return pulls.filter((pull) => pull.merged_at && ![`plan/${epic}`, `sync/${epic}`].includes(pull.head?.ref))
      .map(({ number, title }) => ({ number, title }));
  } catch (error) {
    throw new Error(`merged child PRs of epic/${epic} could not be read completely: ${error.message}; rerun the check`, { cause: error });
  }
}
async function loadPair(ctx, pair, pr, params) {
  let epic = null;
  try {
    epic = await loadIssueFacts(ctx.client, { ...ctx.repo, number: pair.epic }, { config: ctx.config, adoption: ctx.adoption });
  } catch (error) {
    if (!(error instanceof GitHubError && error.status === NOT_FOUND)) throw error;
  }
  const expectedBase = pair.kind === 'landing' ? 'main' : `epic/${pair.epic}`, result = { ...pair, issue: epic, planExists: null, sync: null };
  const usable = sameLogin(pr.headRepo, `${ctx.repo.owner}/${ctx.repo.repo}`) && pr.baseRef === expectedBase;
  if (!usable) return { pair: result, files: [] };
  if (pair.kind === 'plan') return { pair: result, files: await loadFiles(ctx, params) };
  if (pair.kind === 'sync') {
    const remoteUrl = `${ctx.env.GITHUB_SERVER_URL ?? 'https://github.com'}/${ctx.repo.owner}/${ctx.repo.repo}.git`;
    result.sync = await measureSyncMerge({ remoteUrl, epic: pair.epic, headSha: pr.headSha, token: ctx.env.GITHUB_TOKEN });
    return { pair: result, files: [] };
  }
  const planPath = PLAN_PATH(pair.epic), contentPath = apiPath('/repos/{owner}/{repo}/contents/{path}', { ...ctx.repo, path: planPath });
  const response = await ctx.client.request('GET', contentPath, { okStatuses: [NOT_FOUND], query: { ref: pr.headSha } });
  result.planExists = response.status !== NOT_FOUND && response.data?.type === 'file';
  result.children = await loadMergedChildren(ctx, pair.epic);
  return { pair: result, files: [] };
}
async function readStateTemplate(root) {
  const file = path.join(root, CONFIG_DIR, ...TEMPLATE_PATH);
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    throw new Error(`cannot read the State template ${file}: ${error.message}`);
  }
}

/**
 * @param {ValidatorContext} ctx
 * @returns {Promise<PrMetadataFacts>}
 */
export async function collect(ctx) {
  if (ctx.eventName === MERGE_GROUP_EVENT) return emptyFacts(ctx.eventName);
  if (ctx.eventName !== PULL_REQUEST_EVENT) throw new Error(`pr-metadata does not handle the ${ctx.eventName} event`);
  const pull = requirePull(ctx.payload);
  const params = { ...ctx.repo, number: pull.number };
  // Live reads: title, body, labels and the draft flag in the event payload are stale on a re-run after an edit.
  const livePull = (await ctx.client.request('GET', apiPath(PULL_PATH, params))).data;
  if (livePull.head?.sha !== pull.head.sha) {
    throw new Error(`stale run: the PR head is ${livePull.head?.sha} but this run is for ${pull.head.sha}; wait for the run of the new head`);
  }
  if (typeof livePull.base?.ref !== 'string') throw new Error(`live PR #${pull.number} has no string base.ref; rerun when GitHub returns it`);
  const live = (await ctx.client.request('GET', apiPath(ISSUE_PATH, params))).data;
  const timeline = await ctx.client.paginate(apiPath(TIMELINE_PATH, params));
  const labels = (live.labels ?? []).map((label) => label.name);
  const author = pull.user?.login ?? '';
  const pr = {
    number: pull.number,
    title: live.title ?? '',
    body: live.body ?? '',
    draft: livePull.draft === true,
    author,
    headRef: pull.head.ref,
    headRepo: pull.head.repo?.full_name ?? '',
    headSha: pull.head.sha,
    baseRef: livePull.base?.ref ?? null,
    labels,
    validLabels: validLabels({ labels, timeline }, ctx.config),
  };
  const closingRefs = findClosingRefs(pr.body);
  const pair = pairFor(pr.headRef);
  const adopted = { ...ctx, adoption: await readAdoption({ root: ctx.root }) };
  // The work of anybody else is first adopted on a branch of ours.
  const isTrusted = isTrustedAuthor({ login: author, kind: 'pull-request' }, ctx.config);
  if (isTrusted && isFromBeforeAdoption(adopted.adoption, livePull.created_at)) pr.keepsBranch = true;
  const pairFacts = pair ? await loadPair(adopted, pair, pr, params) : null;
  const issue = pair ? null : await loadClosedIssue(adopted, closingRefs);
  const epicNumber = issue?.ancestors.some((ancestor) => ancestor.type === 'Epic')
    ? await findNearestEpic(ctx.client, ctx.repo, issue, ctx.config) : null;
  const expectedBase = epicNumber === null ? null : (await resolveBase(ctx.client, ctx.repo, epicNumber)).name;
  const hasNoIssue = hasLabel(labels, NO_ISSUE_LABEL);
  const commitFacts = isDependabotAuthor(author, ctx.config)
    ? await loadCommitFacts(ctx.client, { ...params, headRef: pr.headRef }) : { commitAuthors: [], commitMessages: [] };
  return {
    eventName: ctx.eventName,
    action: ctx.payload.action ?? null,
    repo: `${ctx.repo.owner}/${ctx.repo.repo}`,
    pr,
    closingRefs,
    // Several references load no issue, yet the merge closes them all. Without a date a listed number counts as baselined.
    baselinedRefs: closingRefs.filter((ref) => isSameRepository(ref, `${ctx.repo.owner}/${ctx.repo.repo}`) && ref.number !== issue?.number
      && adoptionStateOf(adopted.adoption, ref) === 'baselined').map((ref) => ref.number),
    issue,
    pair: pairFacts?.pair ?? null,
    expectedBase,
    noIssueLabeledAt: hasNoIssue ? latestLabeledEvent(timeline, NO_ISSUE_LABEL)?.createdAt ?? null : null,
    headArrivedAt: hasNoIssue && sameLogin(pr.headRepo, `${ctx.repo.owner}/${ctx.repo.repo}`) ? await loadHeadArrival(ctx, pr, timeline) : null,
    files: pairFacts?.files ?? (issue?.type === SPIKE_TYPE ? await loadFiles(ctx, params) : []),
    stateTemplate: await readStateTemplate(ctx.root),
    ...commitFacts,
    renamedBy: timeline.filter((item) => item.event === RENAMED_EVENT).map((item) => item.actor?.login ?? ''),
  };
}
function gitEnvironment(token) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : os.devNull, GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: token ? '1' : '0',
  });
  if (token) {
    env.GIT_CONFIG_KEY_0 = 'http.extraHeader';
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  }
  return env;
}
async function runGit({ cwd, args, env, step }) {
  try {
    return await new Promise((resolve, reject) => {
      execFile('git', args, { cwd, env, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else resolve(stdout);
      });
    });
  } catch (error) {
    const encoded = env.GIT_CONFIG_VALUE_0?.split(' ')[2];
    let detail = String(error.message);
    for (const secret of [encoded, encoded && Buffer.from(encoded, 'base64').toString().replace(/^x-access-token:/, '')]) {
      if (secret) detail = detail.replaceAll(secret, '[redacted]');
    }
    throw Object.assign(new Error(`${step} failed: ${detail}`), { code: error.code, stdout: error.stdout });
  }
}
function decodeGit(buffer, step) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch (error) {
    throw new Error(`${step} returned invalid UTF-8: ${error.message}`);
  }
}
/** Recompute a sync's merge in an empty bare repository, without checking out or exposing fetched HEAD content. */
export async function measureSyncMerge({ remoteUrl, epic, headSha, token }) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'groundwork-sync-')), cwd = path.join(temporary, 'repo');
  const env = gitEnvironment(token), git = (args, step) => runGit({ cwd, args, env, step });
  try {
    await mkdir(path.join(temporary, 'empty-template'));
    await runGit({ cwd: temporary, args: ['init', '--bare', `--template=${path.join(temporary, 'empty-template')}`, 'repo'], env, step: 'init' });
    await mkdir(path.join(cwd, 'info')); await writeFile(path.join(cwd, 'info', 'attributes'), '* diff\n');
    const gitVersion = decodeGit(await git(['--version'], 'git version'), 'git version').trim();
    await git(['fetch', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--no-write-fetch-head', remoteUrl,
      'refs/heads/main:refs/private/main', `refs/heads/epic/${epic}:refs/private/epic`, `${headSha}:refs/private/head`], 'fetch refs');
    const mergeBase = async (branch) => {
      const output = decodeGit(await git(['merge-base', '--all', 'refs/private/head', `refs/private/${branch}`], `merge-base ${branch}`), `merge-base ${branch}`);
      const bases = output.trim().split('\n').filter(Boolean);
      if (bases.length !== 1) throw new Error(`merge-base ${branch} returned ${bases.length} commits; recreate the sync with one merge`);
      return bases[0];
    };
    const epicBase = await mergeBase('epic'), mainBase = await mergeBase('main');
    let mergeOutput;
    try {
      mergeOutput = await git(['merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', epicBase, mainBase], 'merge-tree');
    } catch (error) {
      if (error.code !== 1) throw error;
      mergeOutput = error.stdout;
    }
    const mergeParts = decodeGit(mergeOutput, 'merge-tree').split('\0');
    const tree = mergeParts.shift(), conflicted = mergeParts.filter(Boolean);
    const diff = decodeGit(await git(['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', tree, 'refs/private/head'], 'diff merged tree'), 'diff merged tree');
    const changed = diff.split('\0').filter(Boolean).map((row) => {
      const [additions, deletions, ...rest] = row.split('\t');
      if (!/^\d+$/.test(additions) || !/^\d+$/.test(deletions)) throw new Error(`diff merged tree returned non-numeric counts for ${inlineCode(rest.join('\t'))}`);
      return { path: rest.join('\t'), lines: Number(additions) + Number(deletions) };
    });
    return { conflicted, changed, gitVersion };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
// Untrusted text reaches the job summary, so it goes in a code span: mentions, links and HTML stay inert.
function inlineCode(text) {
  const flat = String(text).replace(/\s+/g, ' ').replaceAll('`', "'");
  const capped = flat.length > MAX_QUOTED_LENGTH ? `${flat.slice(0, MAX_QUOTED_LENGTH)}...` : flat;
  return `\`${capped}\``;
}

const stripDecoration = (token) => token.replace(VERSION_DECORATION, '');

function parseVersion(token) {
  const match = VERSION.exec(stripDecoration(token));
  return match ? { major: Number(match[1]), minor: Number(match[2] ?? 0), patch: Number(match[3] ?? 0) } : null;
}

function jumpSize(from, to) {
  if (from.major !== to.major) return 'major';
  return from.minor === to.minor ? 'patch' : 'minor';
}

function pairJump([rawFrom, rawTo]) {
  const from = parseVersion(rawFrom);
  const to = parseVersion(rawTo);
  return from && to ? jumpSize(from, to) : null;
}

function tableCells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

// Grouped Dependabot bodies list updates in a `| Package | From | To |` table instead of `from <a> to <b>` prose.
function tablePairs(text) {
  const pairs = [];
  let columns = null;
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('|')) {
      columns = null;
      continue;
    }
    const cells = tableCells(line);
    const lower = cells.map((cell) => cell.toLowerCase());
    if (lower.includes('from') && lower.includes('to')) columns = { from: lower.indexOf('from'), to: lower.indexOf('to') };
    else if (columns) pairs.push([cells[columns.from] ?? '', cells[columns.to] ?? '']);
  }
  return pairs;
}

function cleanUpdateText(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').replace(LINK_SYNTAX, '$1').split(HTML_TAG).join(' ');
}

function structuralUpdateType(title, body) {
  const visibleBody = cleanUpdateText(String(body ?? '').replace(/\r\n?/g, '\n').split(/<(?:details|blockquote)\b/i)[0]);
  const titlePairs = [...cleanUpdateText(title).matchAll(UPDATE_PAIR)].map((pair) => [pair[1], pair[2]]);
  const jumps = [...titlePairs, ...tablePairs(visibleBody)].map(pairJump).filter(Boolean);
  return jumps.reduce((largest, jump) => largest === null || UPDATE_RANK[jump] > UPDATE_RANK[largest] ? jump : largest, null);
}

function parseTrailer(message) {
  const lines = String(message ?? '').replace(/\r\n?/g, '\n').split('\n');
  const headers = lines.flatMap((line, index) => line.trim().toLowerCase() === TRAILER_HEADER ? [index] : []), starts = headers.filter((index) => index > 0 && lines[index - 1] === '---');
  if (headers.length !== 1 || starts.length !== 1 || lines[starts[0]] !== TRAILER_HEADER) return { error: 'expected exactly one --- / updated-dependencies trailer' };
  const entries = []; let entry = null;
  for (let index = starts[0] + 1; index < lines.length; index++) {
    const line = lines[index];
    if (line === '...') return validateTrailerEntries(entries, lines.find((candidate, position) => (position < starts[0] || position > index) && TRAILER_ENTRY.test(candidate.trim())));
    const match = TRAILER_FIELD.exec(line);
    if (!match || !TRAILER_KEYS.has(match[1])) return { error: `unknown trailer line ${inlineCode(line)}` };
    if (line.startsWith('- ')) entries.push(entry = {});
    if (!entry || Object.hasOwn(entry, match[1])) return { error: `duplicate or misplaced trailer key ${inlineCode(match[1])}` };
    entry[match[1]] = match[2];
  }
  return { error: 'trailer has no closing ... line' };
}

function validateTrailerEntries(entries, outside) {
  if (outside !== undefined) return { error: `trailer entry outside the block ${inlineCode(outside)}` };
  if (entries.length === 0) return { error: 'trailer has no dependency entries' };
  const validated = [];
  for (const [index, entry] of entries.entries()) {
    const name = (entry['dependency-name'] ?? '').replace(/^(["'])(.*)\1$/, '$2').trim();
    const updateType = TRAILER_UPDATE_TYPE.exec(entry['update-type'] ?? '')?.[1];
    if (!name) return { error: `entry ${index + 1} has no non-empty dependency-name` };
    if (!updateType) return { error: `entry ${index + 1} (${inlineCode(name)}) has no valid update-type` };
    validated.push({ name, updateType });
  }
  return { entries: validated };
}

function classifyDependabotUpdate(title, body, commitMessages = []) {
  if (commitMessages.length === 0) return { updateType: 'major', reason: 'no commit messages were read, so the update type is unclear' };
  const entries = [];
  for (const [index, message] of commitMessages.entries()) {
    const parsed = parseTrailer(message);
    if (parsed.error) return { updateType: 'major', reason: `commit ${index + 1}: ${parsed.error}, so the update type is unclear` };
    entries.push(...parsed.entries);
  }
  let updateType = 'patch', majorEntry = null;
  for (const entry of entries) {
    if (entry.updateType === 'major') majorEntry ??= entry;
    if (UPDATE_RANK[entry.updateType] > UPDATE_RANK[updateType]) updateType = entry.updateType;
  }
  const structural = structuralUpdateType(title, body);
  if (structural && structural !== updateType) return { updateType: 'major', reason: `title/table evidence is ${structural} but trailer evidence is ${updateType}, so they disagree`, majorEntry };
  const reason = majorEntry ? `dependency ${inlineCode(majorEntry.name)} has a major update-type` : '';
  return { updateType, reason, majorEntry };
}

/** Highest valid trailer severity, with missing, malformed or conflicting evidence failed closed as major. */
export function dependabotUpdateType(title, body, commitMessages = []) {
  return classifyDependabotUpdate(title, body, commitMessages).updateType;
}

function isLaterThan(later, earlier) {
  return new Date(later).getTime() > new Date(earlier).getTime();
}

// Activity is read from this repository by branch name, so a fork head with the same branch name proves nothing.
function isFreshNoIssue(facts) {
  const { noIssueLabeledAt, headArrivedAt } = facts;
  if (!sameLogin(facts.pr.headRepo, facts.repo)) return false;
  return noIssueLabeledAt !== null && headArrivedAt !== null && isLaterThan(noIssueLabeledAt, headArrivedAt);
}

// Early signal only: freshness is the gate, but a label that is still present on these runs is stale by definition.
function isVoidedNoIssue(facts) {
  return hasLabel(facts.pr.validLabels, NO_ISSUE_LABEL) && NO_ISSUE_VOIDING_ACTIONS.has(facts.action);
}

function dependabotRefusal(facts, config, classification) {
  if (!isDependabotAuthor(facts.pr.author, config) || !hasLabel(facts.pr.validLabels, DEPENDENCIES_LABEL)) return null;
  const next = 'edit the PR body to add `Closes #N` for a Chore issue';
  if (facts.commitAuthors.length === 0) return `Dependabot exemption refused: no commits were read; every commit on the PR must be authored by dependabot[bot]; rerun the check, or add \`Closes #N\` for a Chore issue`;
  if (facts.commitAuthors.length >= MAX_LISTED_COMMITS) return `Dependabot exemption refused: ${facts.commitAuthors.length} commits may truncate authorship evidence; split the PR or ${next}`;
  const dependabot = resolveActor(DEPENDABOT_ACTOR, config), foreign = facts.commitAuthors.findIndex((login) => !sameLogin(login, dependabot));
  if (foreign !== -1) {
    const commit = `commit ${foreign + 1}${facts.commitShas ? ` ${inlineCode(facts.commitShas[foreign])}` : ''} by ${inlineCode(facts.commitAuthors[foreign] || 'unknown')}`;
    return `Dependabot ${classification.majorEntry ? 'update' : 'exemption'} refused: every commit on the PR must be authored by dependabot[bot]; ${commit} is not proven to be: GitHub must have verified its signature and Dependabot must have pushed it; move that change to its own PR with an issue, then the owner comments \`@dependabot rebase\``;
  }
  if (classification.updateType === 'major') return `Dependabot update refused: ${classification.reason}; ${next}`;
  if (facts.renamedBy.some((login) => !sameLogin(login, dependabot))) return `Dependabot exemption refused: the PR title was renamed by someone other than dependabot[bot]; ${next}`;
  return null;
}

function exemptionReason(facts, config, dependabot) {
  const { author, validLabels: valid } = facts.pr;
  if (isDependabotAuthor(author, config) && hasLabel(valid, DEPENDENCIES_LABEL) && dependabot.updateType !== 'major' && dependabot.refusal === null) return `${dependabot.updateType} dependency update by Dependabot, proven by commit trailers`;
  if (hasLabel(valid, AUTOMATED_LABEL) && isReleasePull({ ...facts.pr, repo: facts.repo }, config)) return 'release automation PR';
  if (hasLabel(valid, NO_ISSUE_LABEL) && !isVoidedNoIssue(facts) && isFreshNoIssue(facts)) return 'no-issue applied after the head commit arrived';
  return null;
}

function staleNoIssueError(facts) {
  if (isVoidedNoIssue(facts)) return ['`no-issue` must be re-applied after new commits or a reopen'];
  if (!hasLabel(facts.pr.validLabels, NO_ISSUE_LABEL) || isFreshNoIssue(facts)) return [];
  if (!sameLogin(facts.pr.headRepo, facts.repo)) return ['no-issue does not apply to PRs from another repository'];
  return ['no-issue predates the head commit; the owner must re-apply it after the latest push'];
}

function closingRefErrors(facts) {
  const { closingRefs, repo } = facts;
  if (closingRefs.length === 0) return ['No closing reference: the body needs exactly one `Closes #N`'];
  if (closingRefs.length > 1) return [`${closingRefs.length} closing references found: exactly one is allowed`];
  const [ref] = closingRefs;
  if (!isSameRepository(ref, repo)) return [`Closing reference #${ref.number} points to ${inlineCode(`${ref.owner}/${ref.repo}`)}, not this repository`];
  if (facts.issue === null) return [`Issue #${ref.number} was not found in this repository`];
  return [];
}

function isAccepted(issue, config) {
  const acceptedEpic = issue.ancestors.some((ancestor) => ancestor.type === 'Epic' && hasLabel(ancestor.validLabels, ACCEPTED_LABEL));
  return acceptedEpic || isHotfixLane(issue, config) || isStandaloneTask(issue);
}

// The needs-format label is set by a workflow that can lag or be removed, so the body is validated here too.
// Validation messages can quote issue text, hence the code spans. Unsupported types are reported by the caller.
function bodyErrors(issue) {
  if (!ISSUE_TYPES.includes(issue.type)) return [];
  const validation = validateTaskBody({ type: issue.type, body: issue.body, ancestors: issue.ancestors });
  return validation.errors.map((error) => `Issue #${issue.number} body is invalid: ${inlineCode(error)}`);
}

export function noAcceptedAncestorError(issue) {
  return `Issue #${issue.number} has no ancestor epic with a valid accepted label and is not a hotfix or standalone task with exactly one of size:S or size:M, no size:L and no sub-issues`;
}

export const LEGACY_POLICY = {
  honoursNoIssue: true,
  issueAcceptanceErrors(issue, _facts, config) {
    return isAccepted(issue, config) ? [] : [noAcceptedAncestorError(issue)];
  },
  pairAcceptanceErrors(epic) {
    return hasLabel(epic.validLabels, ACCEPTED_LABEL)
      ? [] : [`Epic #${epic.number} needs its own valid accepted label, applied by the owner`];
  },
  epicBaseErrors(facts) {
    const { issue, expectedBase, pr } = facts;
    if (!expectedBase || pr.baseRef === expectedBase) return [];
    return [`Issue #${issue.number} belongs to an Epic; base must be ${inlineCode(expectedBase)}, not ${inlineCode(pr.baseRef)}`];
  },
  openEpicPrErrors() {
    return [];
  },
  groupingIssueErrors() {
    return [];
  },
};

function issueErrors(issue, facts, config, policy) {
  const ref = `Issue #${issue.number}`;
  const errors = [];
  if (issue.state !== 'open') errors.push(`${ref} is not open`);
  if (!issue.type) errors.push(`${ref} has no issue type`);
  if (issue.type && !ISSUE_TYPES.includes(issue.type)) errors.push(`${ref} has unsupported type ${inlineCode(issue.type)}`);
  if (hasLabel(issue.labels, NEEDS_FORMAT_LABEL)) errors.push(`${ref} is marked needs-format`);
  errors.push(...bodyErrors(issue));
  // The sweep opens the issue of a dependency update as the release App, which is trusted for no other issue.
  const isUpdateIssue = isDependabotAuthor(facts.pr.author, config) && dependabotCommitsAreTrusted(facts.commitAuthors, config)
    && sameLogin(issue.author, resolveActor(RELEASE_ACTOR, config));
  if (!isUpdateIssue && !isTrustedAuthor({ login: issue.author, kind: 'issue' }, config)) errors.push(`${ref} was authored by ${inlineCode(issue.author)}, not a trusted account`);
  errors.push(...policy.issueAcceptanceErrors(issue, facts, config));
  const openBlockers = issue.blockedBy.filter((blocker) => blocker.state === 'open');
  if (openBlockers.length > 0) errors.push(`${ref} is blocked by open ${openBlockers.map((blocker) => `#${blocker.number}`).join(', ')}`);
  return errors;
}

function taskBaseErrors(facts, config, policy) {
  const { issue, pr } = facts;
  if (!issue) return [];
  if (issue.ancestors.length === 0) {
    if (pr.baseRef === 'main') return [];
    return [`Issue #${issue.number} has no Epic ancestor; the PR base must be main, not ${inlineCode(pr.baseRef)}`];
  }
  return policy.epicBaseErrors(facts, config);
}

function dependabotIssueErrors(issue) {
  if (issue === null || issue.type === DEPENDABOT_REQUIRED_ISSUE_TYPE) return [];
  return [`A Dependabot PR must close a ${DEPENDABOT_REQUIRED_ISSUE_TYPE} issue; #${issue.number} is ${inlineCode(issue.type ?? 'untyped')}`];
}

function branchErrors(facts) {
  const { headRef, keepsBranch } = facts.pr;
  if (keepsBranch) return [];
  const expected = facts.issue ? `issue/${facts.issue.number}` : null;
  if (expected !== null && headRef !== expected) return [`Branch ${inlineCode(headRef)} must be ${inlineCode(expected)}`];
  if (expected === null && !BRANCH_PATTERN.test(headRef)) return [`Branch ${inlineCode(headRef)} must be ${inlineCode('issue/N')}`];
  return [];
}

function headRepoErrors(facts) {
  const { headRepo } = facts.pr;
  return sameLogin(headRepo, facts.repo) ? [] : [`Head repository ${inlineCode(headRepo)} must be this repository: forks are not accepted`];
}

function titleMismatchErrors(title, parsed, issue) {
  const allowed = issue && Object.hasOwn(TITLE_TYPES, issue.type) ? TITLE_TYPES[issue.type] : null;
  if (allowed === null) return [];
  const typeMatches = allowed.types.includes(parsed.type);
  const scopeMatches = allowed.scope === null || parsed.scope === allowed.scope;
  if (typeMatches && scopeMatches) return [];
  const wanted = allowed.types.length === 0 ? 'none (a PR cannot close this type)' : allowed.types.map((type) => (allowed.scope ? `${type}(${allowed.scope})` : type)).join(', ');
  return [`Title ${inlineCode(title)} does not match issue type ${issue.type}: use ${wanted}`];
}

function titleErrors(title, issue) {
  const parsed = parseConventionalTitle(title);
  if (parsed === null) return [`Title ${inlineCode(title)} is not a Conventional Commit`];
  // The squash commit takes the title, so a closing keyword in it would close another issue on merge.
  const closing = findClosingRefs(title).length > 0 ? [`Title ${inlineCode(title)} contains a closing keyword: remove it`] : [];
  return [...closing, ...titleMismatchErrors(title, parsed, issue)];
}

function acceptanceCriteria(issue) {
  if (!issue || !CRITERIA_TYPES.includes(issue.type)) return [];
  const { byName } = parseSections(normalizeIssueBody(issue.type, issue.body));
  const content = byName[CRITERIA_HEADING] ?? '';
  return [...new Set(criterionIds(content === NO_RESPONSE ? '' : content, CRITERION_PREFIX))];
}

// Text that is left of a table cell once markup and invisible characters are gone.
function visibleText(cell) {
  return cell.split(HTML_TAG).join('').replace(HTML_ENTITY, '').replace(HIDDEN_CHARACTERS, '').trim();
}

function isSubstantiveEvidence(cell) {
  const text = visibleText(cell);
  if (!MEANINGFUL_CHARACTER.test(text)) return false;
  return !FILLER_EVIDENCE.includes(text.replace(/^[\s\W_]+|[\s\W_]+$/gu, '').toLowerCase());
}

// IDs with substantive evidence. The first column holds the ID; the evidence column is the one whose header starts with Evidence.
function evidenceTable(body) {
  const { byName } = parseSections(body);
  const rows = parseTable(byName.Evidence ?? '');
  const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
  const evidenceColumn = headers.find((header) => EVIDENCE_HEADER.test(header)) ?? null;
  const documented = rows.filter((row) => evidenceColumn !== null && isSubstantiveEvidence(row[evidenceColumn])).map((row) => row[headers[0]]);
  return {
    exists: Object.hasOwn(byName, 'Evidence'),
    hasEvidenceColumn: rows.length === 0 || evidenceColumn !== null,
    documented: new Set(documented),
  };
}

function hiddenSectionSuffix(body, name) {
  const hidden = unclosedComment(body);
  return hidden?.sections.includes(name)
    ? `: the unclosed comment on line ${hidden.line} hides it; close the comment with --> before that heading.` : '';
}

function evidenceErrors(facts, evidence) {
  const required = acceptanceCriteria(facts.issue);
  if (required.length === 0) return [];
  if (!evidence.exists) return [`## Evidence section is missing${hiddenSectionSuffix(facts.pr.body, 'Evidence')}`];
  if (!evidence.hasEvidenceColumn) return ['## Evidence table has no column whose header starts with `Evidence`'];
  const missing = required.filter((id) => !evidence.documented.has(id));
  return missing.length === 0 ? [] : [`## Evidence has no evidence for ${missing.join(', ')}`];
}

// `Key: value` lines of a State section, keyed by lower-cased name. List markers and emphasis around the key are
// ignored, and a line without a key continues the previous field. Repeated keys are joined so a second copy cannot hide the first.
export function stateFields(sectionContent) {
  const fields = new Map();
  let current = null;
  for (const line of sectionContent.split('\n')) {
    const match = STATE_FIELD_LINE.exec(line);
    if (match) {
      current = match[1].trim().toLowerCase();
      fields.set(current, `${fields.get(current) ?? ''}\n${match[2]}`.trim());
      continue;
    }
    if (current !== null) fields.set(current, `${fields.get(current)}\n${line}`.trim());
  }
  return fields;
}

function stateSection(markdown) {
  return parseSections(markdown).sections.find((candidate) => candidate.name === STATE_SECTION);
}

function stateProblems(facts, evidence) {
  const section = stateSection(facts.pr.body);
  if (!section) return [`## State section is missing${hiddenSectionSuffix(facts.pr.body, STATE_SECTION)}`];
  const problems = [];
  const placeholders = [...new Set(`${section.line}\n${section.content}`.match(PLACEHOLDER_TOKEN) ?? [])];
  if (placeholders.length > 0) problems.push(`## State still contains template placeholders: ${placeholders.map(inlineCode).join(', ')}`);
  const fields = stateFields(section.content);
  const templateSection = stateSection(facts.stateTemplate ?? '');
  const required = templateSection ? [...stateFields(templateSection.content).keys()] : [];
  const unfilled = required.filter((key) => !MEANINGFUL_CHARACTER.test(fields.get(key) ?? ''));
  if (unfilled.length > 0) problems.push(`## State has missing or empty fields: ${unfilled.map(inlineCode).join(', ')}`);
  const proven = fields.get('proven') ?? '';
  const unevidenced = [...new Set(proven.match(/\bAC\d+\b/g) ?? [])].filter((id) => !evidence.documented.has(id));
  if (unevidenced.length > 0) problems.push(`## State lists ${unevidenced.join(', ')} as proven without evidence in ## Evidence`);
  return problems;
}

function spikeErrors(facts) {
  if (facts.issue?.type !== SPIKE_TYPE) return [];
  const expected = new RegExp(`^docs/decisions/${facts.issue.number}-[a-z0-9]+(?:-[a-z0-9]+)*\\.md$`);
  const [file] = facts.files;
  if (facts.files.length === 1 && file.status === 'added' && expected.test(file.filename)) return [];
  return [`Spike PR must add exactly one file docs/decisions/${facts.issue.number}-<slug>.md and nothing else`];
}
function syncErrors(facts, config) {
  const { sync } = facts.pair;
  if (!sync) return facts.pair.kind === 'sync' ? ['Sync merge was not measured; rerun the validator'] : [];
  const errors = [];
  const conflicted = new Set(sync.conflicted);
  for (const { path } of sync.changed.filter((file) => !conflicted.has(file.path))) {
    errors.push(`Sync changed non-conflicted ${inlineCode(path)}: move your edit to its own issue/N PR; if Git merged it differently, merge again using default configuration and commit normally, or restore the file (validator ${inlineCode(sync.gitVersion)})`);
  }
  const declared = new Set((parseSections(facts.pr.body).byName.Conflicts ?? '').split('\n')
    .map((line) => /^- `(.*)`$/.exec(line)?.[1]).filter(Boolean));
  for (const path of sync.conflicted.filter((name) => !declared.has(name))) {
    errors.push(`Sync conflict ${inlineCode(path)} is undeclared; add a ## Conflicts section with one bullet: - ${inlineCode(path)}`);
  }
  const lines = sync.changed.reduce((total, file) => total + file.lines, 0);
  const paths = sync.conflicted.map(inlineCode).join(', ') || 'none';
  if (lines > config.limits.prChangedLines) errors.push(`Sync conflict resolutions have ${lines} lines over limit ${config.limits.prChangedLines}; reduce them or split the Epic work: ${paths}`);
  if (sync.conflicted.length > config.limits.prFiles) errors.push(`Sync has ${sync.conflicted.length} conflicted files over limit ${config.limits.prFiles}; reduce them or split the Epic work: ${paths}`);
  return errors;
}
function correctedTitle(parsed, type, breaking = parsed.breaking) {
  return `${type}${parsed.scope === null ? '' : `(${parsed.scope})`}${breaking ? '!' : ''}: ${parsed.summary}`;
}
function landingTitleProblems(pair, title) {
  const errors = [], warnings = [], children = pair.children ?? [], breaking = [];
  const parsed = parseConventionalTitle(title);
  let highest = null, highestRank = -1;
  for (const child of children) {
    const childTitle = parseConventionalTitle(child.title);
    if (!childTitle) {
      errors.push(`Child PR #${child.number} title ${inlineCode(child.title)} is not a Conventional Commit; correct its title`);
      continue;
    }
    const rank = RELEASE_TYPE_RANK[childTitle.type] ?? 0;
    if (rank > highestRank) [highest, highestRank] = [{ ...child, parsed: childTitle }, rank];
    if (parsed && childTitle.breaking && !parsed.breaking) breaking.push(child.number);
  }
  const refs = breaking.map((number) => `#${number}`).join(', ');
  if (parsed && highest && (RELEASE_TYPE_RANK[parsed.type] ?? 0) < highestRank) {
    const corrected = correctedTitle(parsed, highest.parsed.type, parsed.breaking || breaking.length > 0);
    const breakingNote = breaking.length === 0 ? '' : `; breaking child ${breaking.length === 1 ? 'PR' : 'PRs'} ${refs}`;
    errors.push(`Landing title ${inlineCode(title)} ranks below highest child PR #${highest.number}${breakingNote}; correct it to ${inlineCode(corrected)}`);
    return { errors, warnings };
  }
  if (parsed && breaking.length > 0) {
    const verb = breaking.length === 1 ? 'is' : 'are';
    warnings.push(`Child ${breaking.length === 1 ? 'PR' : 'PRs'} ${refs} ${verb} breaking; correct the landing title to ${inlineCode(correctedTitle(parsed, parsed.type, true))}`);
  }
  return { errors, warnings };
}

export function landingSquashMessage({ number, title, body }) {
  return { subject: `${title} (#${number})`, body: parseSections(body ?? '').byName[RELEASE_NOTES] ?? '' };
}

function firstInvalidLandingNoteLine(notes) {
  const forbidden = new RegExp(`^(?:${FORBIDDEN_NOTES_HEADINGS.join('|')})(?:\\s*:|$)`, 'i');
  const state = /^(?:Done|In progress|Next|Proven|Unproven|Rejected|Gotchas|Open)\s*:/i;
  const template = /^(?:\[[ x]\]|(?:Problem|Change|Epic plan|Risk|Rollback)\s*:)/i;
  const reviewResolution = /:\s*(?:fixed in [0-9a-f]{7,40}\b|answered:)/i;
  for (const line of notes.split('\n')) {
    if (!line.trim()) continue;
    if (!/^- [\p{L}\p{N}`\[]/u.test(line) || /^- `{3,}[^`]*$/.test(line)) return line; // a fence may open inside a bullet
    const text = line.slice(2).replaceAll('`', '').trimEnd();
    if (forbidden.test(text) || state.test(text) || template.test(text) || reviewResolution.test(text)
      || /^Checkpoint \d+/i.test(text) || /^Agent\s*:/i.test(text) || /^(?:AC|E)\d+\b/i.test(text) || /^\d+[.)]/.test(text)) return line;
  }
  return null;
}

function landingMessageErrors(pr) {
  const sections = parseSections(pr.body), notes = sections.byName[RELEASE_NOTES] ?? '', errors = [];
  if (sections.duplicates.includes(RELEASE_NOTES)) errors.push('Landing body repeats ## Release notes; keep exactly one section');
  const hidden = firstHiddenLine(pr.body, RELEASE_NOTES);
  if (hidden !== null) errors.push(`Landing Release notes line ${inlineCode(hidden)} contains a comment or fence; remove it and rewrite it like \`- Added the lane board.\``);

  const offending = firstInvalidLandingNoteLine(notes);
  if (offending !== null) errors.push(`Landing Release notes line ${inlineCode(offending)} is refused: Release notes on a landing are bullets only (\`- text\`, one line each) because the text becomes the commit on main and release-please reads it; rewrite it like \`- Added the lane board.\`. Declare a breaking change with \`!\` in the landing title, not in the notes`);
  if (/Release-As|BREAKING(?:-| )CHANGE/i.test(`${pr.title}\n${notes}`)) errors.push('Landing title or Release notes contains a release footer; remove Release-As and BREAKING CHANGE text. Use bullets like `- Added the lane board.`; declare a breaking change with `!` in the landing title, not in the notes');
  if (COMMIT_MARKERS.test(`${pr.title}\n${pr.body}`)) errors.push('Landing title or body contains commit override or nested-commit markers; remove them everywhere, comments included');
  const message = landingSquashMessage(pr);
  const closingText = `${message.subject}\n${message.body}`.replace(/[`~]|<!--|--!?>/g, ' ').replace(/\s+/g, ' ').replace(/\bGH-(\d+)\b/gi, '#$1');
  if (findClosingRefs(closingText).length > 0) errors.push('Landing title or Release notes contains a closing keyword; remove it so the squash on main cannot close the Epic or another issue');
  return errors;
}

function pairErrors(facts, config, policy) {
  const { pair, pr } = facts;
  const epic = pair.issue;
  const expectedBase = pair.kind === 'landing' ? 'main' : `epic/${pair.epic}`, errors = [...headRepoErrors(facts), ...titleErrors(pr.title, null)];
  if (pr.baseRef !== expectedBase) errors.push(`Pair base must be ${inlineCode(expectedBase)}, not ${inlineCode(pr.baseRef)}`);
  if (findClosingRefs(pr.body).length > 0) errors.push('Pair body contains a closing keyword; remove it and use `Epic: #E` where required');
  if (!epic) return [...errors, `Epic #${pair.epic} was not found; create it or fix the head branch`];
  if (epic.state !== 'open') errors.push(`Epic #${epic.number} is not open; reopen it before merging this pair`);
  if (epic.type !== 'Epic') errors.push(`Issue #${epic.number} must have type Epic; correct its type`);
  if (!isTrustedAuthor({ login: epic.author, kind: 'issue' }, config)) errors.push(`Epic #${epic.number} was authored by ${inlineCode(epic.author)}, not a trusted account; recreate it from a trusted report`);
  if (pair.kind !== 'plan') errors.push(...policy.pairAcceptanceErrors(epic, facts, config));
  if (pair.kind === 'plan') {
    errors.push(...validateIssueBody(epic).errors.map((error) => `Epic #${epic.number} body is invalid: ${inlineCode(error)}; fix the Epic body`));
  }
  if (pair.kind !== 'sync') {
    const wanted = `Epic: #${pair.epic}`;
    const count = stripCommentsAndFences(pr.body).split('\n').filter((line) => line.trim() === wanted).length;
    if (count !== 1) errors.push(`Pair body needs exactly one line ${inlineCode(wanted)} outside comments and fences; found ${count}`);
  }
  if (pair.kind === 'plan') {
    const planPath = PLAN_PATH(pair.epic);
    const valid = facts.files.length === 1 && facts.files[0].filename === planPath && ['added', 'modified'].includes(facts.files[0].status);
    if (!valid) errors.push(`Plan PR must add or modify only ${planPath}; offending paths: ${facts.files.map((file) => inlineCode(file.filename)).join(', ') || 'none'}; move other changes`);
  }
  if (pair.kind === 'landing' && pair.planExists !== true) errors.push(`Landing requires ${PLAN_PATH(pair.epic)} as a file at the head SHA; add it through the plan PR`);
  if (pair.kind === 'landing' && !Array.isArray(pair.children)) errors.push('Landing merged child PRs were not read; rerun the check');
  if (pair.kind === 'landing') errors.push(...landingMessageErrors(pr));
  return [...errors, ...policy.openEpicPrErrors(facts, config), ...syncErrors(facts, config)];
}

function result(conclusion, { errors = [], warnings = [], details = '' } = {}) {
  return { conclusion, errors, warnings, details, actions: [] };
}

export function mergeMethod({ headRef, baseRef }) {
  const pair = PAIR_PATTERN.exec(headRef);
  if (pair && baseRef === `epic/${pair[2]}`) return pair[1] === 'sync' ? 'merge' : 'squash';
  if (baseRef === 'main' && /^(issue|epic)\/[1-9]\d*$/.test(headRef)) return 'squash';
  if (/^epic\/[1-9]\d*$/.test(baseRef) && /^issue\/[1-9]\d*$/.test(headRef)) return 'squash';
  return null;
}

function pairDetails(facts) {
  const { pair, pr } = facts;
  const baseRef = pair.kind === 'landing' ? 'main' : `epic/${pair.epic}`;
  const method = mergeMethod({ headRef: pr.headRef, baseRef });
  const details = `Epic ${pair.kind} for #${pair.epic}. Merge method: ${MERGE_METHOD_TEXT[method]}`;
  if (pair.kind !== 'landing') return details;
  const message = landingSquashMessage({ number: pr.number, title: pr.title, body: pr.body });
  return `${details} Squash subject: ${inlineCode(message.subject)}; squash body: ${message.body ? 'Release notes' : 'empty'}.`;
}

/**
 * @param {PrMetadataFacts} facts
 * @param {import('../lib/config.mjs').Config} config
 * @returns {ValidatorResult}
 */
export function evaluateWithPolicy(input, config, policy) {
  if (!policy) throw new TypeError('evaluateWithPolicy requires a policy');
  if (input.eventName === MERGE_GROUP_EVENT) return result('skip');
  if (!input.pr) return result('fail', { errors: ['The event carries no PR'] });
  const validLabels = input.pr.validLabels.filter((label) => policy.honoursNoIssue || normalizeLabel(label) !== NO_ISSUE_LABEL);
  const facts = { ...input, pr: { ...input.pr, validLabels } };
  const classification = isDependabotAuthor(facts.pr.author, config)
    ? classifyDependabotUpdate(facts.pr.title, facts.pr.body, facts.commitMessages) : { updateType: 'major' };
  const dependabot = { ...classification, refusal: dependabotRefusal(facts, config, classification) };
  const exemption = exemptionReason(facts, config, dependabot);
  if (exemption !== null) return result('pass', { details: `Exempt: ${exemption}.` });
  const isDependabot = isDependabotAuthor(facts.pr.author, config);
  // With any other commit it is an ordinary PR; only its branch stays Dependabot's.
  const isDependabotWork = isDependabot && dependabotCommitsAreTrusted(facts.commitAuthors, config);
  if (facts.pair) {
    const titleProblems = facts.pair.kind === 'landing' ? landingTitleProblems(facts.pair, facts.pr.title) : { errors: [], warnings: [] };
    const errors = [...staleNoIssueError(facts), ...pairErrors(facts, config, policy), ...titleProblems.errors];
    return result(errors.length === 0 ? 'pass' : 'fail', { errors, warnings: titleProblems.warnings, details: pairDetails(facts) });
  }
  const evidence = evidenceTable(facts.pr.body);
  const refusals = dependabot.refusal && facts.issue?.type !== DEPENDABOT_REQUIRED_ISSUE_TYPE ? [dependabot.refusal] : [];
  const errors = [...staleNoIssueError(facts), ...refusals, ...closingRefErrors(facts)];
  if (facts.issue) errors.push(...issueErrors(facts.issue, facts, config, policy));
  if (facts.issue) errors.push(...policy.groupingIssueErrors(facts, config));
  if (facts.issue && (!isDependabot || facts.issue.ancestors.length === 0)) errors.push(...taskBaseErrors(facts, config, policy));
  errors.push(...policy.openEpicPrErrors(facts, config));
  if (isDependabot) errors.push(...dependabotIssueErrors(facts.issue));
  if (!isDependabot) errors.push(...branchErrors(facts));
  errors.push(...headRepoErrors(facts));
  errors.push(...titleErrors(facts.pr.title, facts.issue));
  if (!isDependabotWork) errors.push(...evidenceErrors(facts, evidence));
  errors.push(...spikeErrors(facts));
  const warnings = [];
  if (!isDependabotWork) (facts.pr.draft ? warnings : errors).push(...stateProblems(facts, evidence));
  const conclusion = errors.length === 0 ? 'pass' : 'fail';
  let details = facts.issue ? `Closes issue #${facts.issue.number} (${facts.issue.type ?? 'no type'}).` : '';
  const method = mergeMethod({ headRef: facts.pr.headRef, baseRef: facts.pr.baseRef });
  if (method && facts.pr.baseRef !== 'main') details += ` Merge method: ${MERGE_METHOD_TEXT[method]}`;
  return result(conclusion, { errors, warnings, details });
}

/**
 * @param {PrMetadataFacts} facts
 * @param {import('../lib/config.mjs').Config} config
 * @returns {ValidatorResult}
 */
export function evaluate(facts, config) {
  return evaluateWithPolicy(facts, config, LEGACY_POLICY);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runValidator({ name, collect, evaluate }, { argv: process.argv, env: process.env, scriptUrl: import.meta.url });
}
