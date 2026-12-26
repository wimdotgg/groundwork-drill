import { parseArgs } from 'node:util';
import { GitHubError, apiPath, createClient, currentRepo, repoFromEnv } from '../lib/github.mjs';
import { loadConfig, repoRoot } from '../lib/config.mjs';
import { footerRefusal } from '../lib/issue-model.mjs';
import { normalizeLabel, resolveActor, sameLogin } from '../lib/trust.mjs';
import { findCleanUpdates as findGateCleanUpdates } from '../gate/clean-update.mjs';
import { isSha } from '../gate/facts.mjs';
import { footerState, newestBaseChange } from '../gate/read-pr.mjs';
import { evaluateReview } from '../gate/review.mjs';
import { dependabotCommitsAreTrusted, dependabotUpdateType, loadCommitFacts } from '../ci/pr-metadata.mjs';
import './token.mjs'; // exits on an unsupported Node before the script runs

/** @typedef {{ number: number, title: string, session: string|null, reason?: string, head?: string, checks?: 'green'|'not green' }} ReviewEntry   session: the PR footer's, null when none is readable; head and checks: Dependabot PRs only */
/** @typedef {{ number: number, title: string, reason?: string }} DependabotEntry */

const REPO_PATH = '/repos/{owner}/{repo}';
const USAGE = 'usage: review-queue.mjs [--json]';
const DEPENDABOT_LOGIN = 'dependabot[bot]';
const PASSING_CONCLUSIONS = ['success', 'skipped', 'neutral'];
const RELEASE_ACTOR = 'app:release';
const RELEASE_LABEL_PREFIX = 'autorelease:';
const OWNER_PROTECTED_FOLDER = '.github/';
const OWNER_APPROVAL_REASON = 'changes .github/: enqueue only after the owner approved the current head';

/** Minor and patch trailers only; unclear or conflicting evidence stays out of the queue. */
export function isMinorOrPatchBump(title, body, commitMessages) {
  return dependabotUpdateType(title, body, commitMessages) !== 'major';
}

function latestPerName(runs) {
  const newest = new Map();
  for (const run of runs) {
    if (!newest.has(run.name) || run.id > newest.get(run.name).id) newest.set(run.name, run);
  }
  return [...newest.values()];
}

async function checksAreGreen(client, repoRef, sha) {
  const runs = await client.paginate(apiPath(`${REPO_PATH}/commits/{sha}/check-runs`, { ...repoRef, sha }), { itemsKey: 'check_runs' });
  const latest = latestPerName(runs);
  return latest.length > 0 && latest.every((run) => run.status === 'completed' && PASSING_CONCLUSIONS.includes(run.conclusion));
}

function targetsDefaultBranch(pull) {
  if (!pull.base?.ref) throw new GitHubError(`PR #${pull.number} base.ref is missing; refresh the PR data and rerun review-queue`);
  if (!pull.base.repo?.default_branch) {
    throw new GitHubError(`PR #${pull.number} base.repo.default_branch is missing; refresh the PR data and rerun review-queue`);
  }
  return pull.base.ref === pull.base.repo.default_branch;
}

/** Both signs are needed: a PR that only carries the label stays in the queue. */
function isReleasePull(pull, config) {
  const isLabeled = (pull.labels ?? []).some((label) => normalizeLabel(label.name).startsWith(RELEASE_LABEL_PREFIX));
  return isLabeled && sameLogin(pull.user?.login, resolveActor(RELEASE_ACTOR, config));
}

const isDependabotPull = (pull) => sameLogin(pull.user?.login, DEPENDABOT_LOGIN);

async function loadReviewFacts({ client, repoRef, config }, pull) {
  const reviews = await client.paginate(apiPath(`${REPO_PATH}/pulls/{number}/reviews`, { ...repoRef, number: pull.number }));
  return {
    prKind: isDependabotPull(pull) ? 'dependabot' : 'main', prUrl: pull.html_url, headSha: pull.head.sha, agent: config.accounts.agent,
    reviews: reviews.map((review) => ({
      author: review.user?.login, body: review.body, state: review.state, commitId: review.commit_id, submittedAt: review.submitted_at ?? null,
    })),
    ...footerState(pull.body), cleanBaseUpdateFrom: [], cleanUpdateStop: null, baseChangedAt: null,
  };
}

/** Time of the newest base change, null when there was none, undefined when it cannot be read. */
async function loadBaseChangedAt({ client, repoRef }, { number }) {
  const load = (list) => client.paginate(apiPath(`${REPO_PATH}/issues/{number}/${list}`, { ...repoRef, number }));
  // GitHub documents some base changes as issue events only, so both lists are read.
  return newestBaseChange([...await load('timeline'), ...await load('events')]);
}

const failureOf = (facts) => evaluateReview(facts).failures[0] ?? null;

/** Computing updates is slow, so it runs only when a review would count if every reviewed commit were kept. */
async function failureAfterUpdates(facts, loadUpdates) {
  if (failureOf(facts) === null) return null;
  const reviewedCommits = facts.reviews.map((review) => review.commitId).filter(isSha);
  const bestCase = failureOf({ ...facts, cleanBaseUpdateFrom: reviewedCommits });
  if (bestCase !== null) return bestCase;
  const { from, stop } = await loadUpdates();
  return failureOf({ ...facts, cleanBaseUpdateFrom: from, cleanUpdateStop: stop });
}

async function reviewFailure(context, pull) {
  let updates;
  const loadUpdates = () => (updates ??= context.findCleanUpdates({
    remoteUrl: pull.base.repo.clone_url, headSha: pull.head.sha, baseRef: pull.base.ref, token: context.token,
  }));
  const facts = await loadReviewFacts(context, pull);
  const failure = await failureAfterUpdates(facts, loadUpdates);
  if (failure !== null) return failure;
  const baseChangedAt = await loadBaseChangedAt(context, pull);
  return baseChangedAt === null ? null : failureAfterUpdates({ ...facts, baseChangedAt }, loadUpdates);
}

function reasonFor({ kind, what, why, next }, pull) {
  if (kind === 'review-missing') return {};
  if (kind === 'review-footer') return { reason: footerRefusal(pull.body, pull.number) };
  return { reason: `${what}. ${why} ${next}`.replace(/\s+/g, ' ') };
}

async function reviewEntry({ client, repoRef }, pull, failure) {
  const entry = { number: pull.number, title: pull.title, session: footerState(pull.body).session, ...reasonFor(failure, pull) };
  if (!isDependabotPull(pull)) return entry;
  const checks = await checksAreGreen(client, repoRef, pull.head.sha) ? 'green' : 'not green';
  return { ...entry, head: pull.head.sha, checks };
}

async function changesProtectedFolder(client, params) {
  const files = await client.paginate(apiPath(`${REPO_PATH}/pulls/{number}/files`, params));
  return files.some((file) => [file.filename, file.previous_filename].some((name) => name?.startsWith(OWNER_PROTECTED_FOLDER)));
}

/** Expects a PR whose second-agent review counts. */
async function readyDependabotPull(client, repoRef, { pull, config }) {
  if (pull.auto_merge) return null;
  const { commitAuthors, commitMessages } = await loadCommitFacts(client, { ...repoRef, number: pull.number, headRef: pull.head.ref });
  if (!dependabotCommitsAreTrusted(commitAuthors, config)) return null;
  if (!isMinorOrPatchBump(pull.title, pull.body, commitMessages)) return null;
  if (!await checksAreGreen(client, repoRef, pull.head.sha)) return null;
  const entry = { number: pull.number, title: pull.title };
  return await changesProtectedFolder(client, { ...repoRef, number: pull.number }) ? { ...entry, reason: OWNER_APPROVAL_REASON } : entry;
}

/**
 * Ready PRs to the default branch whose second-agent review does not count under Gate's rule, and reviewed Dependabot
 * minor or patch PRs with green checks that are not queued yet. Drafts and release PRs are in neither list.
 * @param {import('../lib/github.mjs').GitHubClient} client
 * @param {{ owner: string, repo: string }} repoRef
 * @param {{ config: object, findCleanUpdates?: typeof findGateCleanUpdates, token?: string }} options   token: for the Git fetch
 * @returns {Promise<{ review: ReviewEntry[], dependabot: DependabotEntry[] }>}
 */
export async function reviewQueue(client, repoRef, { config, findCleanUpdates = findGateCleanUpdates, token }) {
  const context = { client, repoRef, config, findCleanUpdates, token };
  const pulls = await client.paginate(apiPath(`${REPO_PATH}/pulls`, repoRef), { query: { state: 'open' } });
  const queue = { review: [], dependabot: [] };
  const candidates = pulls.filter((candidate) => !candidate.draft && targetsDefaultBranch(candidate) && !isReleasePull(candidate, config));
  // One request at a time: concurrent calls per PR are what trips GitHub's secondary rate limits.
  for (const pull of candidates) {
    const failure = await reviewFailure(context, pull);
    if (failure !== null) {
      queue.review.push(await reviewEntry(context, pull, failure));
      continue;
    }
    const entry = isDependabotPull(pull) ? await readyDependabotPull(client, repoRef, { pull, config }) : null;
    if (entry) queue.dependabot.push(entry);
  }
  return queue;
}

const reasonSuffix = ({ reason }) => (reason ? ` (${reason})` : '');

function reviewLine(entry) {
  const session = entry.session ? ` [session ${entry.session}]` : '';
  const advice = entry.checks === 'not green' ? ': review once they are green' : '';
  const head = entry.head ? ` [head ${entry.head}, checks ${entry.checks}${advice}]` : '';
  return `review #${entry.number}: ${entry.title}${session}${head}${reasonSuffix(entry)}`;
}

/**
 * @param {{ review: ReviewEntry[], dependabot: DependabotEntry[] }} queue
 * @param {{ json: boolean }} options
 * @returns {string}
 */
export function formatOutput({ review, dependabot }, { json }) {
  if (json) return JSON.stringify({ ok: true, review, dependabot });
  const lines = [
    ...review.map(reviewLine),
    ...dependabot.map((entry) => `enqueue #${entry.number}: ${entry.title}${reasonSuffix(entry)}`),
  ];
  return lines.length > 0 ? lines.join('\n') : 'nothing to review';
}

export function parseCliArguments(argv) {
  const { values, positionals } = parseArgs({ args: argv, options: { json: { type: 'boolean' } }, allowPositionals: true });
  if (positionals.length > 0) throw new GitHubError(USAGE);
  return { json: values.json === true };
}

async function main(argv) {
  const { json } = parseCliArguments(argv);
  const config = await loadConfig({ root: repoRoot(import.meta.url) });
  const repoRef = process.env.GITHUB_REPOSITORY ? repoFromEnv(process.env) : await currentRepo();
  const queue = await reviewQueue(createClient({ env: process.env }), repoRef, { config, token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN });
  console.log(formatOutput(queue, { json }));
}

if (import.meta.main) {
  const json = process.argv.slice(2).includes('--json');
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    const reason = error instanceof Error ? error.message.split(/\r?\n/)[0] : 'review-queue: failed';
    if (json) console.log(JSON.stringify({ ok: false, reason }));
    console.error(reason);
    process.exitCode = 1;
  }
}
