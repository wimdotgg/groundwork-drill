import { parseArgs } from 'node:util';
import { GitHubError, createClient, currentRepo, repoFromEnv } from '../lib/github.mjs';
import { loadConfig, repoRoot } from '../lib/config.mjs';
import { DEFAULT_BASE, footerRefusal, isValidSessionId, parseFooter } from '../lib/issue-model.mjs';
import { stripCommentsAndFences } from '../lib/markdown.mjs';
import { isTrustedAuthor } from '../lib/trust.mjs';
import './token.mjs'; // exits on an unsupported Node before the script runs

const EXIT_ERROR = 1;
const EXIT_OTHER_SESSION = 3;
const MAX_REVIEW_THREADS = 100;
const ISSUE_BRANCH = /^issue\/\d+$/;
const EPIC_BRANCH = /^epic\/([1-9]\d*)$/;
const PLAN_OR_SYNC_BRANCH = /^(?:plan|sync)\/([1-9]\d*)$/;
const EPIC_LINE = /^Epic: #[1-9]\d*$/;
const USAGE = 'usage: resolve-thread.mjs <PR number> (<thread id> | --list) [--session <id>] [--json]';
const PULL_QUERY = 'query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) '
  + '{ pullRequest(number: $number) { state headRefName baseRefName isCrossRepository headRepository { nameWithOwner } body '
  + `reviewThreads(first: ${MAX_REVIEW_THREADS}) { pageInfo { hasNextPage } nodes { id isResolved path line originalLine `
  + 'comments(first: 1) { nodes { author { __typename login } body } } } } } } }';
const RESOLVE_MUTATION = 'mutation($threadId: ID!) { resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } } }';

const MAX_TEXT_CHARS = 120;
const ELLIPSIS = '...';

const refusal = (exitCode, reason) => ({ exitCode, result: { ok: false, reason } });
// GraphQL omits the [bot] suffix that REST logins and config.accounts carry.
const graphqlLogin = (author) => (author?.__typename === 'Bot' ? `${author.login}[bot]` : author?.login ?? '');

function firstLine(text) {
  const line = String(text ?? '').split(/\r?\n/)[0].replace(/\p{Cc}+/gu, ' ').trim();
  return line.length <= MAX_TEXT_CHARS ? line : `${line.slice(0, MAX_TEXT_CHARS - ELLIPSIS.length)}${ELLIPSIS}`;
}

/** First comment line from a trusted author; text from anyone else is withheld (6.7), `resume` shows it fenced. */
function commentSummary(comment, config) {
  const login = graphqlLogin(comment?.author);
  if (!isTrustedAuthor({ login, kind: 'comment' }, config)) return `untrusted ${firstLine(login) || 'unknown'}`;
  return firstLine(comment.body);
}

/** Issue PRs need no Epic marker; a landing must name its own Epic exactly once in visible Markdown. */
function headRefusal(pull, number) {
  if (ISSUE_BRANCH.test(pull.headRefName)) return null;
  const planOrSync = PLAN_OR_SYNC_BRANCH.exec(pull.headRefName);
  if (planOrSync) {
    const base = `epic/${planOrSync[1]}`;
    if (pull.baseRefName === base) return null;
    return refusal(EXIT_ERROR, `PR #${number} base ${pull.baseRefName} is not ${base}; retarget with node scripts/agent/token.mjs exec -- gh pr edit ${number} --base ${base}`);
  }
  const epic = EPIC_BRANCH.exec(pull.headRefName);
  if (!epic) return refusal(EXIT_ERROR, `PR #${number} head ${pull.headRefName} is not issue/N or epic/E, plan/E or sync/E; use a supported PR this session holds`);
  if (pull.baseRefName !== DEFAULT_BASE) {
    return refusal(EXIT_ERROR, `PR #${number} base ${pull.baseRefName} is not ${DEFAULT_BASE}; use the ${pull.headRefName} landing PR to ${DEFAULT_BASE}`);
  }
  const lines = stripCommentsAndFences(pull.body ?? '').split('\n').map((line) => line.trim()).filter((line) => EPIC_LINE.test(line));
  if (lines.length === 1 && lines[0] === `Epic: #${epic[1]}`) return null;
  return refusal(EXIT_ERROR, `PR #${number} must have exactly one Epic: #${epic[1]} line outside comments and fences; fix the landing PR body`);
}

function nextStep(headRefName) {
  if (!ISSUE_BRANCH.test(headRefName)) return 'leave it to that session; if that session has ended, ask the owner which session goes on';
  const claim = `node scripts/agent/token.mjs exec -- node scripts/agent/claim.mjs ${headRefName.split('/')[1]} --session <id> --agent <model>/<harness>`;
  return `that session goes on with it; if its lease has expired, take it over with ${claim} and rerun`;
}

/** Refusal for a PR this session may not touch, or null when it holds the PR (the footer rule `resume` uses). */
function holdRefusal(pull, { owner, repo, number, session }) {
  if (!pull) return refusal(EXIT_ERROR, `pull request #${number} not found`);
  if (pull.state !== 'OPEN') return refusal(EXIT_ERROR, `PR #${number} is not open (${pull.state})`);
  if (pull.isCrossRepository || pull.headRepository?.nameWithOwner !== `${owner}/${repo}`) {
    return refusal(EXIT_ERROR, `PR #${number} head is not in ${owner}/${repo}`);
  }
  const refusedHead = headRefusal(pull, number);
  if (refusedHead) return refusedHead;
  const heldBy = parseFooter(pull.body)?.session ?? null;
  if (heldBy === null) return refusal(EXIT_ERROR, footerRefusal(pull.body, number));
  if (heldBy !== session) return refusal(EXIT_OTHER_SESSION, `PR #${number} footer names session ${heldBy}, not ${session}; ${nextStep(pull.headRefName)}`);
  return null;
}

async function loadHeldPull(client, target) {
  const data = await client.graphql(PULL_QUERY, { owner: target.owner, repo: target.repo, number: target.number });
  const pull = data.repository?.pullRequest ?? null;
  return { pull, refused: holdRefusal(pull, target) };
}

/**
 * @param {import('../lib/github.mjs').GitHubClient} client
 * @param {{ owner: string, repo: string, number: number, session: string }} target
 * @param {{ config: object }} context
 * @returns {Promise<{ exitCode: number, result: object }>}   lines: `<thread id> <path>:<line> <first comment line or "untrusted <login>">`
 */
export async function listThreads(client, target, { config }) {
  const { pull, refused } = await loadHeldPull(client, target);
  if (refused) return refused;
  const lines = pull.reviewThreads.nodes.filter((thread) => !thread.isResolved).map((thread) => {
    const location = `${thread.path}:${thread.line ?? thread.originalLine ?? '?'}`;
    return `${thread.id} ${location} ${commentSummary(thread.comments.nodes[0], config)}`;
  });
  if (pull.reviewThreads.pageInfo?.hasNextPage) lines.push(`more than ${MAX_REVIEW_THREADS} review threads: the rest are not shown`);
  return { exitCode: 0, result: { ok: true, number: target.number, lines } };
}

/**
 * Resolves one review thread on a PR the session holds; the thread must belong to that PR.
 * @param {import('../lib/github.mjs').GitHubClient} client
 * @param {{ owner: string, repo: string, number: number, session: string, threadId: string }} target
 * @returns {Promise<{ exitCode: number, result: object }>}   exit 3 when the PR footer names another session
 */
export async function resolveThread(client, target) {
  const { number, threadId } = target;
  const { pull, refused } = await loadHeldPull(client, target);
  if (refused) return refused;
  const thread = pull.reviewThreads.nodes.find((node) => node.id === threadId);
  if (!thread && pull.reviewThreads.pageInfo?.hasNextPage) {
    return refusal(EXIT_ERROR, `PR #${number} has more than ${MAX_REVIEW_THREADS} review threads and ${threadId} is not among the first`);
  }
  if (!thread) return refusal(EXIT_ERROR, `${threadId} is not a review thread of PR #${number}`);
  if (thread.isResolved) return { exitCode: 0, result: { ok: true, number, threadId, alreadyResolved: true } };
  const data = await client.graphql(RESOLVE_MUTATION, { threadId });
  if (data.resolveReviewThread?.thread?.isResolved !== true) throw new GitHubError(`resolveReviewThread did not resolve ${threadId}`);
  return { exitCode: 0, result: { ok: true, number, threadId } };
}

export function parseCliArguments(argv, env) {
  const { values, positionals } = parseArgs({ args: argv, options: { session: { type: 'string' }, list: { type: 'boolean' }, json: { type: 'boolean' } }, allowPositionals: true });
  const list = values.list === true;
  if (positionals.length !== (list ? 1 : 2) || !/^\d+$/.test(positionals[0])) throw new GitHubError(USAGE);
  const session = values.session || env.GROUNDWORK_SESSION || '';
  if (!session) throw new GitHubError('session id required');
  if (!isValidSessionId(session)) throw new GitHubError(`invalid session id: ${session}`);
  return { number: Number(positionals[0]), threadId: list ? null : positionals[1], session, list, json: values.json === true };
}

function report({ exitCode, result }, json) {
  if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
  else if (result.ok && result.lines) process.stdout.write(result.lines.map((line) => `${line}\n`).join(''));
  else if (result.ok && result.alreadyResolved) process.stdout.write(`${result.threadId} already resolved\n`);
  else if (result.ok) process.stdout.write(`${result.threadId}\n`);
  if (!result.ok) console.error(result.reason);
  return exitCode;
}

async function main(argv) {
  const target = parseCliArguments(argv, process.env);
  const client = createClient({ env: process.env });
  const repoRef = process.env.GITHUB_REPOSITORY ? repoFromEnv(process.env) : await currentRepo();
  const fullTarget = { ...repoRef, ...target };
  if (!target.list) return report(await resolveThread(client, fullTarget), target.json);
  const config = await loadConfig({ root: repoRoot(import.meta.url) });
  return report(await listThreads(client, fullTarget, { config }), target.json);
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    const reason = error instanceof Error ? error.message.split(/\r?\n/)[0] : 'resolve-thread: failed';
    process.exitCode = report({ exitCode: EXIT_ERROR, result: { ok: false, reason } }, process.argv.includes('--json'));
  }
}
