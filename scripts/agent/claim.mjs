import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { UNADOPTED, adoptionStateOf, baselineRefusal, loadAdoption } from '../lib/adoption.mjs';
import { GitHubError, apiPath, createClient, currentRepo, repoFromEnv } from '../lib/github.mjs';
import { loadConfig, repoRoot } from '../lib/config.mjs';
import { sameLogin } from '../lib/trust.mjs';
import {
  TITLE_TYPES, claimCommitMessage, findNearestEpic, isValidAgent, isValidSessionId, leaseState, loadIssueFacts,
  parseClaimCommit, parseConventionalTitle, parseFooter, resolveBase,
  footerAnalysis, footerRefusal, footerSessions, IssueTypeError, resolveIssueType,
} from '../lib/issue-model.mjs';
import { unmetReadiness } from './next.mjs';
import { fillTemplate, findClosingRefs, hasMarkerLine, removeMarkerLine, stripCommentsAndFences, templateSection } from '../lib/markdown.mjs';
import './token.mjs'; // exits on an unsupported Node before the script runs

/** @typedef {import('../lib/github.mjs').GitHubClient} GitHubClient */
/** @typedef {{ claimComment: string, pullRequest: string }} Templates */
/** @typedef {{ client: GitHubClient, repo: { owner: string, repo: string }, config: any, number: number,
 *   session: string, agent: string, templates: Templates, now: Date,
 *   findUnmetReadiness: (number: number) => Promise<{ code: string, reason: string }|null>,
 *   adoption?: import('../lib/adoption.mjs').Adoption }} ClaimContext */
/** @typedef {{ exitCode: number, reason?: string, pr?: number, mode?: 'claim'|'takeover' }} ClaimOutcome */

export const EXIT_CLAIMED = 0;
export const EXIT_ERROR = 1;
export const EXIT_HELD = 3;
const NOT_FOUND = 404;
const UNPROCESSABLE = 422;
const CREATED = 201;
const OK = 200;
const NEEDS_DECISION_LABEL = 'needs-decision';
const UNKNOWN_SESSION = 'unknown';
const ON_BASE_STATUSES = ['identical', 'behind'];
const OFF_BASE_STATUSES = ['ahead', 'diverged'];
const MS_PER_MINUTE = 60_000;
const REPO_PATH = '/repos/{owner}/{repo}';
const OWNED_PLACEHOLDERS = [
  'issue', 'checkpoint', 'time', 'agent', 'session',
  'done', 'in progress', 'next', 'proven', 'unproven', 'rejected', 'gotchas', 'open',
].map((name) => `<${name}>`);
const INITIAL_STATE = {
  checkpoint: 0,
  done: 'none',
  'in progress': 'claimed, nothing built yet',
  next: 'start the first acceptance criterion',
  proven: 'none',
  unproven: 'all',
  rejected: 'none',
  gotchas: 'none',
  open: 'none',
};
const USAGE = 'usage: claim.mjs <issue number> --session <id> --agent <model>/<harness> [--json]';

const repoParams = (repo, extra = {}) => ({ ...repo, ...extra });
const issueBranch = (number) => `issue/${number}`;
const formatTime = (now) => now.toISOString().slice(0, 16).replace('T', ' ');

const footerSession = (body) => parseFooter(body)?.session ?? null;
const notClaimable = (number) => `#${number} is not a claimable issue (a PR, closed, or without a claimable type)`;

function titlePrefix(issueType) {
  const mapping = TITLE_TYPES[issueType];
  if (!mapping || mapping.types.length === 0) return null;
  const type = mapping.types.includes('chore') ? 'chore' : mapping.types[0];
  return mapping.scope ? `${type}(${mapping.scope})` : type;
}

function fillOwned(template, values) {
  const { text, unfilled } = fillTemplate(template, values);
  const missing = unfilled.filter((token) => OWNED_PLACEHOLDERS.includes(token));
  if (missing.length > 0) throw new GitHubError(`claim: template placeholders without a value: ${missing.join(' ')}`);
  return text;
}

function renderComment(templates, sectionName, values) {
  const section = templateSection(templates.claimComment, sectionName);
  if (section === null) throw new GitHubError(`claim: claim-comment.md has no "${sectionName}" section`);
  const { text, unfilled } = fillTemplate(section, values);
  if (unfilled.length > 0) throw new GitHubError(`claim: comment placeholders without a value: ${unfilled.join(' ')}`);
  return text;
}

const isOurPull = ({ repo, config }, pull) => sameLogin(pull.user?.login, config.accounts.agent)
  && sameLogin(pull.head?.repo?.full_name, `${repo.owner}/${repo.repo}`);

/**
 * The PR title takes its type from the issue type, so a type the issue title already carries is dropped, not doubled;
 * a breaking marker stays. A closing reference in the title would close another issue when the PR merges, so such a
 * title is replaced.
 */
function prTitleFor(prefix, issue) {
  if (findClosingRefs(issue.title).length > 0) return `${prefix}: work on #${issue.number}`;
  const parsed = parseConventionalTitle(issue.title);
  if (!parsed) return `${prefix}: ${issue.title}`;
  return `${prefix}${parsed.breaking ? '!' : ''}: ${parsed.summary}`;
}

/** @returns {Promise<{ number: number, body: string|null }[]>} the draft PRs on other issues that this session holds; a released draft is not held */
async function findHeldDrafts(context) {
  const { client, repo, number, session } = context;
  const pulls = await client.paginate(apiPath(`${REPO_PATH}/pulls`, repoParams(repo)), { query: { state: 'open' } });
  return pulls
    .filter((pull) => pull.draft === true
      && pull.head?.ref?.startsWith('issue/')
      && pull.head.ref !== issueBranch(number)
      && isOurPull(context, pull)
      && !hasMarkerLine(pull.body ?? '', 'released')
      && footerSessions(pull.body).includes(session));
}

async function findOpenPull(context) {
  const { client, repo, number } = context;
  const pulls = await client.paginate(apiPath(`${REPO_PATH}/pulls`, repoParams(repo)), {
    query: { head: `${repo.owner}:${issueBranch(number)}`, state: 'open' },
  });
  return pulls.find((pull) => pull.head?.ref === issueBranch(number) && isOurPull(context, pull)) ?? null;
}

async function hasAgentComment({ client, repo, config }, issueNumber, expectedBody) {
  const comments = await client.paginate(apiPath(`${REPO_PATH}/issues/{issueNumber}/comments`, repoParams(repo, { issueNumber })));
  return comments.some((comment) => sameLogin(comment.user?.login, config.accounts.agent) && (comment.body ?? '').trim() === expectedBody.trim());
}

/** @returns {Promise<{ exists: boolean, sha: string|null }>} */
async function readBranch({ client, repo, number }) {
  const response = await client.request('GET', apiPath(`${REPO_PATH}/git/ref/heads/issue/{number}`, repoParams(repo, { number })), {
    okStatuses: [NOT_FOUND],
  });
  return response.status === NOT_FOUND ? { exists: false, sha: null } : { exists: true, sha: response.data.object.sha };
}

const unreadable = (what) => new GitHubError(`claim: ${what} could not be read; nothing was written; rerun claim`);

async function readData(client, path, what) {
  try {
    return (await client.request('GET', path)).data;
  } catch (error) {
    throw unreadable(`${what} (${error.message})`);
  }
}

/** @returns {Promise<object|null>} the commit at `sha` when it is this session's own claim commit */
async function readOwnClaimCommit({ client, repo, number, session }, sha) {
  const path = apiPath(`${REPO_PATH}/git/commits/{sha}`, repoParams(repo, { sha }));
  const commit = await readData(client, path, `head commit ${sha} of ${issueBranch(number)}`);
  const claim = parseClaimCommit(commit.message);
  return claim?.kind === 'claim' && claim.number === number && claim.session === session ? commit : null;
}

const isOwnPull = ({ session }, pull) => !hasMarkerLine(pull.body ?? '', 'released') && footerSession(pull.body) === session;

/** Why a rerun must not open its PR: today's base may not be the one the branch was cut from; null when it is. */
async function strayBaseReason({ client, repo, number }, claimCommit, base) {
  const parentSha = claimCommit.parents?.[0]?.sha;
  if (!parentSha) throw unreadable(`the parent of the claim commit of ${issueBranch(number)}`);
  const comparison = `the comparison of ${base.name} with ${parentSha}`;
  const path = apiPath(`${REPO_PATH}/compare/{from}...{to}`, repoParams(repo, { from: base.sha, to: parentSha }));
  const status = (await readData(client, path, comparison))?.status;
  if (ON_BASE_STATUSES.includes(status)) return null;
  if (!OFF_BASE_STATUSES.includes(status)) throw unreadable(comparison);
  const branch = issueBranch(number);
  return `${branch} was cut from ${parentSha}, which is not on ${base.name}, the base claim would use now; `
    + 'a PR would carry commits of another base, so nothing was written; '
    + `if the parent Epic of #${number} or its branch changed by mistake, restore it and rerun claim; `
    + 'otherwise delete the branch, which holds only the empty claim commit, with '
    + `\`node scripts/agent/token.mjs exec -- git push origin --delete ${branch}\`, then rerun claim`;
}

/**
 * The lock: one commit from the base's tree and parent, no author or committer (GitHub stamps the dates),
 * then a ref create. Only 201 claims.
 * @returns {Promise<boolean>} true when this call created the ref
 */
async function createClaimRef({ client, repo, number, session }, baseSha) {
  const tree = (await client.request('GET', apiPath(`${REPO_PATH}/git/commits/{sha}`, repoParams(repo, { sha: baseSha })))).data.tree.sha;
  const commit = await client.request('POST', apiPath(`${REPO_PATH}/git/commits`, repoParams(repo)), {
    body: { message: claimCommitMessage({ number, session }), tree, parents: [baseSha] },
  });
  try {
    const ref = await client.request('POST', apiPath(`${REPO_PATH}/git/refs`, repoParams(repo)), {
      body: { ref: `refs/heads/${issueBranch(number)}`, sha: commit.data.sha },
      okStatuses: [UNPROCESSABLE],
    });
    return ref.status === CREATED;
  } catch (error) {
    if (error instanceof GitHubError && error.status > 0) return false;
    throw error;
  }
}

async function postComment({ client, repo }, issueNumber, body) {
  await client.request('POST', apiPath(`${REPO_PATH}/issues/{issueNumber}/comments`, repoParams(repo, { issueNumber })), { body: { body } });
}

const formatFooter = (agent, session) => `Agent: ${agent} · session ${session}`;
const labelNames = (pull) => (pull.labels ?? []).map((label) => (typeof label === 'string' ? label : label?.name));

const FOOTER_TEXT = /Agent: \S+ · session (?:(?!<!--)\S)+/;
function withoutFooter(line) {
  const footer = FOOTER_TEXT.exec(line);
  if (footer) return line.slice(0, footer.index) + line.slice(footer.index + footer[0].length);
  return FOOTER_TEXT.test(stripCommentsAndFences(line)) ? '' : null;
}

/** Drops every visible footer and its break, then puts the new footer last under one break. */
function rewriteFooter(body, agent, session) {
  let lines = String(body ?? '').replace(/\r\n?/g, '\n').split('\n');
  let { visible } = footerAnalysis(body);
  for (let index = lines.length - 1; index >= 0 && visible > 0; index -= 1) {
    const kept = withoutFooter(lines[index] ?? '');
    if (kept === null) continue;
    const candidate = [...lines];
    candidate.splice(index, 1, ...(kept.trim() === '' ? [] : [kept]));
    if (kept.trim() === '' && candidate[index - 1] === '---') candidate.splice(index - 1, 1);
    const analysis = footerAnalysis(candidate.join('\n'));
    if (analysis.visible >= visible) continue;
    lines = candidate;
    visible = analysis.visible;
  }
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop();
  if (lines.at(-1) !== '---') lines.push('', '---');
  return `${[...lines, formatFooter(agent, session)].join('\n')}\n`;
}

/** A takeover candidate is a draft with an expired lease or the released marker, and no needs-decision label (6.4). */
async function isTakeoverCandidate({ client, repo, config, now }, pull, issue) {
  if (pull.draft !== true || [pull, issue].some((item) => labelNames(item).includes(NEEDS_DECISION_LABEL))) return false;
  const comments = await client.paginate(apiPath(`${REPO_PATH}/issues/{issueNumber}/comments`, repoParams(repo, { issueNumber: pull.number })));
  const agentTimes = comments
    .filter((comment) => sameLogin(comment.user?.login, config.accounts.agent))
    .map((comment) => comment.created_at)
    .sort();
  const lease = leaseState({
    draft: true, released: hasMarkerLine(pull.body ?? '', 'released'), createdAt: pull.created_at, lastAgentCommentAt: agentTimes.at(-1) ?? null,
  }, { config, now, claimCommentAt: null, claimCommitAt: null });
  return lease.expired || lease.released;
}

/**
 * Another session's takeover commit still inside the claim window means its winner has not posted the takeover
 * comment yet, so the lease is not restarted and a second takeover would stack on the first. The commit date is
 * stamped by GitHub; a missing date counts as recent.
 */
function isRecentForeignTakeover({ config, now, number, session }, headCommit) {
  const claim = parseClaimCommit(headCommit.message ?? '');
  if (claim?.kind !== 'takeover' || claim.number !== number || claim.session === session) return false;
  const ageMinutes = (new Date(now).getTime() - new Date(headCommit.committer?.date).getTime()) / MS_PER_MINUTE;
  return !Number.isFinite(ageMinutes) || ageMinutes < config.limits.claimWithoutPrMinutes;
}

/**
 * The compare-and-swap: a takeover commit on the observed head, then a plain fast-forward ref update.
 * A moved head makes the update non-fast-forward, which GitHub rejects; the loser moves on.
 * @returns {Promise<boolean>} true when this call moved the ref
 */
async function moveRefToTakeover({ client, repo, number, session }, headSha, treeSha) {
  const commit = await client.request('POST', apiPath(`${REPO_PATH}/git/commits`, repoParams(repo)), {
    body: { message: claimCommitMessage({ number, session, kind: 'takeover' }), tree: treeSha, parents: [headSha] },
  });
  try {
    const ref = await client.request('PATCH', apiPath(`${REPO_PATH}/git/refs/heads/issue/{number}`, repoParams(repo, { number })), {
      body: { sha: commit.data.sha, force: false },
      okStatuses: [UNPROCESSABLE],
    });
    return ref.status === OK;
  } catch (error) {
    if (error instanceof GitHubError && error.status > 0) return false;
    throw error;
  }
}

function takeoverRefusal(number, analysis) {
  const kind = analysis.kind === 'comment' ? 'comment' : 'code fence';
  const closer = analysis.kind === 'comment' ? '-->' : 'the closing fence';
  const view = `node scripts/agent/token.mjs exec -- gh pr view ${number} --json body --jq .body`;
  const edit = `node scripts/agent/token.mjs exec -- gh pr edit ${number} --body-file <file>`;
  return `PR #${number} cannot be taken over: an unclosed ${kind} starting on body line ${analysis.tailStart + 1} of the current PR body would hide the new footer; close it with ${closer} directly after the text it belongs to; fetch the body into a file with \`${view}\`, then save it with \`${edit}\`; then rerun claim`;
}

/**
 * Takeover per 6.4. The PR body is rewritten before the comment: the comment restarts the lease, so a comment
 * first and then a crash would leave the PR under the old footer for the rest of the configured lease (default 4 hours), owned by nobody.
 * @returns {Promise<ClaimOutcome>}
 */
async function takeOver(context, branchSha, pull, issue) {
  const { client, repo, number, session, agent, templates } = context;
  const held = { exitCode: EXIT_HELD, reason: `${issueBranch(number)} is held by another session` };
  if (!await isTakeoverCandidate(context, pull, issue)) {
    const refusal = footerRefusal(pull.body, pull.number);
    return refusal ? { exitCode: EXIT_ERROR, reason: refusal } : held;
  }
  const headCommit = (await client.request('GET', apiPath(`${REPO_PATH}/git/commits/{branchSha}`, repoParams(repo, { branchSha })))).data;
  if (isRecentForeignTakeover(context, headCommit)) return held;
  const strippedBody = removeMarkerLine(pull.body ?? '', 'released');
  const takeoverComment = renderComment(templates, 'PR takeover', {
    issue: number, session, 'previous session': footerSession(strippedBody) ?? UNKNOWN_SESSION,
  });
  const body = rewriteFooter(strippedBody, agent, session);
  if (parseFooter(body)?.session !== session) {
    const analysis = footerAnalysis(pull.body ?? '');
    const reason = analysis.tailStart === -1
      ? footerRefusal(body, pull.number) : takeoverRefusal(pull.number, analysis);
    return { exitCode: EXIT_ERROR, reason };
  }
  if (!await moveRefToTakeover(context, branchSha, headCommit.tree.sha)) return held;
  await client.request('PATCH', apiPath(`${REPO_PATH}/pulls/{pullNumber}`, repoParams(repo, { pullNumber: pull.number })), { body: { body } });
  await postComment(context, pull.number, takeoverComment);
  return { exitCode: EXIT_CLAIMED, pr: pull.number, mode: 'takeover' };
}

/** Renders every text the claim posts, so a template problem refuses before the lock is taken. */
function renderPosts(context, issue, prefix) {
  const { number, session, agent, templates, now } = context;
  const values = { issue: number, session };
  return {
    pointer: renderComment(templates, 'Issue pointer', values),
    prClaim: renderComment(templates, 'PR claim', values),
    prTitle: prTitleFor(prefix, issue),
    prBody: fillOwned(templates.pullRequest, { issue: number, ...INITIAL_STATE, time: formatTime(now), agent, session }),
  };
}

async function createDraftPull({ client, repo, number }, { prTitle, prBody, baseName }) {
  const response = await client.request('POST', apiPath(`${REPO_PATH}/pulls`, repoParams(repo)), {
    body: { title: prTitle, head: issueBranch(number), base: baseName, body: prBody, draft: true },
  });
  return response.data.number;
}

/**
 * Posts the pointer comment, the draft PR and the PR claim comment, in that order. A fresh claim
 * (`resume` null) posts everything, so the pointer's created_at is the new claim time. A rerun skips
 * only what this session already posted.
 * @param {{ pull: { number: number }|null }|null} resume
 * @returns {Promise<number>} the PR number
 */
async function completeClaim(context, posts, resume) {
  const { pointer, prClaim } = posts;
  const { number } = context;
  if (!resume || !await hasAgentComment(context, number, pointer)) await postComment(context, number, pointer);
  const prNumber = resume?.pull?.number ?? await createDraftPull(context, posts);
  if (resume?.pull && await hasAgentComment(context, prNumber, prClaim)) return prNumber;
  await postComment(context, prNumber, prClaim);
  return prNumber;
}

/**
 * Claim per 6.3. An existing `issue/N` that this session owns resumes; any other existing branch is taken
 * over when its draft PR is a takeover candidate (6.4) and held otherwise.
 * @param {ClaimContext} context
 * @returns {Promise<ClaimOutcome>}
 */
export async function runClaim(context) {
  try {
    return await claimIssue(context);
  } catch (error) {
    // Every type read comes before the first write, so a conflict leaves nothing behind.
    if (!(error instanceof IssueTypeError)) throw error;
    return { exitCode: EXIT_HELD, reason: `${notClaimable(context.number)}: ${error.message}` };
  }
}

async function claimIssue(context) {
  const { client, repo, config, number, session, adoption = UNADOPTED } = context;
  const held = await findHeldDrafts(context);
  if (held.length >= config.limits.tasksPerWorker) {
    const [draft] = held;
    const reason = [`session ${session} already holds draft PR #${draft.number}; finish or release it first`, footerRefusal(draft.body, draft.number)];
    return { exitCode: EXIT_ERROR, reason: reason.filter(Boolean).join('; ') };
  }
  const issue = (await client.request('GET', apiPath(`${REPO_PATH}/issues/{number}`, repoParams(repo, { number })))).data;
  // Ahead of the takeover path, which does not check readiness.
  if (adoptionStateOf(adoption, issue) === 'baselined') return { exitCode: EXIT_HELD, reason: baselineRefusal(number) };
  const prefix = issue.pull_request || issue.state === 'closed' ? null : titlePrefix(resolveIssueType(issue, config));
  if (!prefix) return { exitCode: EXIT_HELD, reason: notClaimable(number) };
  const posts = renderPosts(context, issue, prefix);
  const branch = await readBranch(context);
  const openPull = branch.exists ? await findOpenPull(context) : null;
  const claimCommit = branch.exists && !openPull ? await readOwnClaimCommit(context, branch.sha) : null;
  if (branch.exists && !(openPull ? isOwnPull(context, openPull) : claimCommit)) {
    if (openPull) return takeOver(context, branch.sha, openPull, issue);
    return { exitCode: EXIT_HELD, reason: `${issueBranch(number)} is held by another session` };
  }
  if (!branch.exists) {
    const unmet = await context.findUnmetReadiness(number);
    if (unmet) return { exitCode: EXIT_HELD, reason: `#${number} is not ready (${unmet.code}): ${unmet.reason}` };
  }
  const base = openPull ? null : await resolveBase(client, repo, await findNearestEpic(client, repo, issue, config));
  const strayReason = claimCommit ? await strayBaseReason(context, claimCommit, base) : null;
  if (strayReason) return { exitCode: EXIT_ERROR, reason: strayReason };
  if (!branch.exists && !await createClaimRef(context, base.sha)) {
    return { exitCode: EXIT_HELD, reason: `${issueBranch(number)} is already claimed` };
  }
  const resume = branch.exists ? { pull: openPull } : null;
  return { exitCode: EXIT_CLAIMED, pr: await completeClaim(context, { ...posts, baseName: base?.name }, resume) };
}

function parseCli(argv, env) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { session: { type: 'string' }, agent: { type: 'string' }, json: { type: 'boolean' } },
  });
  const number = Number(positionals[0]);
  if (positionals.length !== 1 || !Number.isInteger(number) || number < 1) throw new GitHubError(USAGE);
  const session = values.session ?? env.GROUNDWORK_SESSION;
  if (!session) throw new GitHubError('session id required');
  if (!isValidSessionId(session)) throw new GitHubError(`invalid session id: ${session}`);
  const agent = values.agent ?? env.GROUNDWORK_AGENT;
  if (!agent) throw new GitHubError('agent required: --agent <model>/<harness> or GROUNDWORK_AGENT');
  if (!isValidAgent(agent)) throw new GitHubError(`invalid agent: ${agent}`);
  return { number, session, agent, json: values.json === true };
}

function report({ number, json }, outcome) {
  const ok = outcome.exitCode === EXIT_CLAIMED;
  if (json) {
    const payload = ok ? { ok, number, mode: outcome.mode ?? 'claim', branch: issueBranch(number), pr: outcome.pr } : { ok, reason: outcome.reason, number };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } else if (ok) {
    const verb = outcome.mode === 'takeover' ? 'took over' : 'claimed';
    process.stdout.write(`${verb} #${number} on ${issueBranch(number)}, PR #${outcome.pr}\n`);
  }
  if (!ok) process.stderr.write(`${outcome.reason}\n`);
}

async function readTemplate(root, { name, use }) {
  const file = `.github/groundwork/templates/${name}`;
  try {
    return await readFile(path.join(root, file), 'utf8');
  } catch (error) {
    throw new GitHubError(`claim: cannot read ${file} (${error.code}), so nothing was written; claim fills ${use} from it. `
      + "Next: merge the PR's base branch into this checkout; if the file is missing there too, restore it with a kit update "
      + "or from groundwork's release in .github/groundwork/kit-version.txt, then rerun claim");
  }
}

// The PR body comes from our copy: a project may keep its own template at GitHub's path, which claim cannot fill.
export async function loadTemplates(root) {
  return {
    claimComment: await readTemplate(root, { name: 'claim-comment.md', use: 'its comments' }),
    pullRequest: await readTemplate(root, { name: 'pull-request.md', use: 'the PR body' }),
  };
}

async function main(argv, env) {
  const cli = parseCli(argv, env);
  const root = repoRoot(import.meta.url);
  const templates = await loadTemplates(root);
  const client = createClient({ env });
  const repo = env.GITHUB_REPOSITORY ? repoFromEnv(env) : await currentRepo();
  const config = await loadConfig({ root });
  const now = new Date();
  const adoption = await loadAdoption(client, repo);
  const context = {
    client,
    repo,
    config,
    number: cli.number,
    session: cli.session,
    agent: cli.agent,
    templates,
    now,
    adoption,
    findUnmetReadiness: async (number) => unmetReadiness(await loadIssueFacts(client, { ...repo, number }, { config, adoption }), { config, now }),
  };
  const outcome = await runClaim(context);
  report(cli, outcome);
  return outcome.exitCode;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2), process.env);
  } catch (error) {
    const reason = error instanceof Error ? error.message.split(/\r?\n/)[0] : 'claim: failed';
    if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify({ ok: false, reason })}\n`);
    console.error(reason);
    process.exitCode = EXIT_ERROR;
  }
}
