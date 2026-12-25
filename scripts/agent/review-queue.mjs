import { parseArgs } from 'node:util';
import { GitHubError, apiPath, createClient, currentRepo, repoFromEnv } from '../lib/github.mjs';
import { loadConfig, repoRoot } from '../lib/config.mjs';
import { parseFooter } from '../lib/issue-model.mjs';
import { sameLogin } from '../lib/trust.mjs';
import { dependabotCommitsAreTrusted, dependabotUpdateType, loadCommitFacts } from '../ci/pr-metadata.mjs';
import './token.mjs'; // exits on an unsupported Node before the script runs

/** @typedef {{ number: number, title: string, session: string|null }} ReviewEntry   session: the PR footer's, null without a footer */
/** @typedef {{ number: number, title: string }} DependabotEntry */

const REPO_PATH = '/repos/{owner}/{repo}';
const USAGE = 'usage: review-queue.mjs [--json]';
const DEPENDABOT_LOGIN = 'dependabot[bot]';
const PASSING_CONCLUSIONS = ['success', 'skipped', 'neutral'];
const IGNORED_REVIEW_STATES = ['PENDING', 'DISMISSED'];
const REVIEWER_LINE = /^Reviewer: \S+ · session ([A-Za-z0-9._-]+)$/;

function edgeLines(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n').map((line) => line.trim()).filter(Boolean);
  return [lines.at(0), lines.at(-1)];
}

/**
 * The session named by a review's `Reviewer:` line, first or last non-empty line. Only a review of the PR's
 * current head by the agent account counts, so a later push puts the PR back in the queue.
 */
function reviewerSession(review, { config, headSha }) {
  if (IGNORED_REVIEW_STATES.includes(review.state) || review.commit_id !== headSha) return null;
  if (!sameLogin(review.user?.login, config.accounts.agent)) return null;
  const line = edgeLines(review.body).find((candidate) => REVIEWER_LINE.test(candidate));
  return line ? REVIEWER_LINE.exec(line)[1] : null;
}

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

async function awaitsReview(client, repoRef, { pull, config }) {
  const session = parseFooter(pull.body)?.session ?? null;
  const reviews = await client.paginate(apiPath(`${REPO_PATH}/pulls/{number}/reviews`, { ...repoRef, number: pull.number }));
  const reviewedElsewhere = reviews.some((review) => {
    const reviewer = reviewerSession(review, { config, headSha: pull.head.sha });
    return reviewer !== null && reviewer !== session;
  });
  return reviewedElsewhere ? null : { number: pull.number, title: pull.title, session };
}

async function readyDependabotPull(client, repoRef, { pull, config }) {
  if (pull.auto_merge) return null;
  const { commitAuthors, commitMessages } = await loadCommitFacts(client, { ...repoRef, number: pull.number });
  if (!dependabotCommitsAreTrusted(commitAuthors, config)) return null;
  if (!isMinorOrPatchBump(pull.title, pull.body, commitMessages)) return null;
  if (!await checksAreGreen(client, repoRef, pull.head.sha)) return null;
  return { number: pull.number, title: pull.title };
}

/**
 * Ready PRs without a review from another session, and Dependabot minor or patch PRs with green checks that are
 * not queued yet. Draft PRs are in neither list.
 * @param {import('../lib/github.mjs').GitHubClient} client
 * @param {{ owner: string, repo: string }} repoRef
 * @param {{ config: object }} context
 * @returns {Promise<{ review: ReviewEntry[], dependabot: DependabotEntry[] }>}
 */
export async function reviewQueue(client, repoRef, { config }) {
  const pulls = await client.paginate(apiPath(`${REPO_PATH}/pulls`, repoRef), { query: { state: 'open' } });
  const queue = { review: [], dependabot: [] };
  const candidates = pulls.filter((candidate) => !candidate.draft && targetsDefaultBranch(candidate));
  // One request at a time: concurrent calls per PR are what trips GitHub's secondary rate limits.
  for (const pull of candidates) {
    if (sameLogin(pull.user?.login, DEPENDABOT_LOGIN)) {
      const entry = await readyDependabotPull(client, repoRef, { pull, config });
      if (entry) queue.dependabot.push(entry);
      continue;
    }
    const entry = await awaitsReview(client, repoRef, { pull, config });
    if (entry) queue.review.push(entry);
  }
  return queue;
}

/**
 * @param {{ review: ReviewEntry[], dependabot: DependabotEntry[] }} queue
 * @param {{ json: boolean }} options
 * @returns {string}
 */
export function formatOutput({ review, dependabot }, { json }) {
  if (json) return JSON.stringify({ ok: true, review, dependabot });
  const lines = [
    ...review.map((entry) => `review #${entry.number}: ${entry.title}${entry.session ? ` [session ${entry.session}]` : ''}`),
    ...dependabot.map((entry) => `enqueue #${entry.number}: ${entry.title}`),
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
  const queue = await reviewQueue(createClient({ env: process.env }), repoRef, { config });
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
