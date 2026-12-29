// The Gate command (spec 7.2): finds the PR of a trigger, has judge.mjs judge it and hands over one verdict.
import { randomUUID } from 'node:crypto';
import { appendFile as appendFileDefault, readFile as readFileDefault } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, repoRoot } from '../lib/config.mjs';
import { apiPath, createClient as createClientDefault, repoFromEnv } from '../lib/github.mjs';
import { isNullOr, isSha, isText } from './facts.mjs';
import { RERUN_STEP, createFailure, quote, renderAnnotation, renderFailure, thenRerun } from './guidance.mjs';
import { UNREAD_WHY, judgePull, pullUrl } from './judge.mjs';
import { mergeGroupPull, pullsAtHead, readOpenPulls } from './read-pr.mjs';

const MODES = ['shadow', 'active'];
const MERGE_GROUP_EVENT = 'merge_group';
const JUDGED_EVENTS = ['pull_request', 'pull_request_review', MERGE_GROUP_EVENT];
const MAX_VERDICT_BYTES = 60 * 1024;
const MAX_FAILURES = 50;
// The kinds that ask the owner for an exception line or an approval, in the order of the result.
const OWNER_KINDS = [/^size$/, /^integrity$/, /^owner-exceptions$/, /^(?:epic|landing)-plan$/, /^approval-(?!unread$)/];
const MAX_COMMENTS = 5;
const MAX_FIELD_LENGTH = 2000;
const RUN_ID = /^\d+$/;

export function parseMode(value) {
  if ((value ?? '') === '') return 'off';
  if (MODES.includes(value)) return value;
  const refusal = { what: `\`GATE_MODE\` holds the unknown value ${quote(value)}`, why: 'Gate runs only in a known mode.',
    next: thenRerun(`Ask the owner to set the repository variable \`GATE_MODE\` to ${MODES.map(quote).join(' or ')}, or to delete it to turn Gate off.`) };
  throw Object.assign(new Error(`WHAT: ${refusal.what}. WHY: ${refusal.why} NEXT: ${refusal.next}`), { refusal });
}

function readSignal(payload) {
  const { head_sha: headSha, event, head_branch: headBranch = null } = payload?.workflow_run ?? {};
  if (!isSha(headSha) || !isText(event) || !isNullOr(headBranch, (branch) => typeof branch === 'string')) {
    throw new Error('the workflow_run payload is malformed: head_sha, event or head_branch cannot be used');
  }
  return { headSha, event, headBranch };
}

/** A refusal for a commit that no single PR could be judged for. */
function refused(context, { kind, what, why = UNREAD_WHY, next = RERUN_STEP, commentOn = [] }) {
  const item = commentOn.length > 0 ? pullUrl(context, commentOn[0]) : `${context.repoUrl}/commit/${context.headSha}`;
  return { refusal: { pull: null, commentOn, result: 'fail', failures: [createFailure({ kind, what, why, next, item })] } };
}

const isLivePull = (pull, number) => pull?.number === number && isText(pull.state) && isSha(pull.head?.sha) && isText(pull.head.ref)
  && isText(pull.base?.ref) && typeof pull.draft === 'boolean' && typeof pull.title === 'string'
  && isNullOr(pull.body, (body) => typeof body === 'string');

async function readLivePull({ client, repo }, number) {
  const { data } = await client.request('GET', apiPath('/repos/{owner}/{repo}/pulls/{number}', { ...repo, number }));
  if (!isLivePull(data, number)) throw new Error(`PR #${number} is malformed`);
  return data;
}

async function findInGroup(context, { headBranch }) {
  const group = mergeGroupPull(headBranch);
  if (!group) {
    return refused(context, { kind: 'merge-group-name', what: `The merge queue branch ${quote(headBranch)} names no PR`,
      next: 'Enqueue the PR again. If that ends the same way, report this Gate fault in an issue.' });
  }
  const live = await readLivePull(context, group.number);
  return live.state === 'open' ? { live, queuedBase: group.base } : { none: `PR #${group.number} is not open` };
}

async function findAtHead(context, { headSha }) {
  const openPulls = await readOpenPulls(context.client, context.repo);
  const matches = pullsAtHead(openPulls, headSha);
  if (matches.length === 0) return { none: 'no open PR has this head' };
  if (matches.length > 1) {
    const numbers = matches.map((pull) => pull.number);
    return refused(context, { kind: 'pull-several', commentOn: numbers,
      what: `Several open PRs have this head: ${numbers.map((number) => `#${number}`).join(', ')}`,
      why: 'A check belongs to a commit, so one result cannot serve several PRs.',
      next: 'Close all but one of these PRs, then close and reopen the one that stays, so that its checks run again.' });
  }
  const live = await readLivePull(context, matches[0].number);
  if (live.state !== 'open' || live.head.sha !== headSha) return { none: `PR #${live.number} is closed or its head has moved` };
  return { live, openPulls };
}

async function findSubject(context, signal) {
  if (!JUDGED_EVENTS.includes(signal.event)) return { none: `Gate does not judge the event ${quote(signal.event)}` };
  const find = signal.event === MERGE_GROUP_EVENT ? findInGroup : findAtHead;
  try {
    return await find(context, signal);
  } catch (error) {
    return refused(context, { kind: 'pull-unread', what: `The PR of this commit could not be read: ${quote(error.message)}` });
  }
}

const clip = (text) => (text.length > MAX_FIELD_LENGTH ? `${text.slice(0, MAX_FIELD_LENGTH)}...` : text);
const clipFailure = (failure) => createFailure(Object.fromEntries(Object.entries(failure).map(([name, text]) => [name, clip(text)])));
const isTooLarge = (verdict) => Buffer.byteLength(JSON.stringify(verdict)) > MAX_VERDICT_BYTES;

/** The list is cut from its end, so what only the owner can do stands first, one of each kind before the others. */
function ownerFirst(failures) {
  const kinds = failures.map(({ kind }) => OWNER_KINDS.findIndex((pattern) => pattern.test(kind)));
  const rankOf = (kind, index) => (kind === -1 ? 2 * OWNER_KINDS.length : kind + (kinds.indexOf(kind) === index ? 0 : OWNER_KINDS.length));
  return failures.map((failure, index) => ({ failure, rank: rankOf(kinds[index], index) })).sort((a, b) => a.rank - b.rank).map(({ failure }) => failure);
}

function makeVerdict(context, { pull, commentOn, result, failures, warnings = [], details = '' }) {
  const kept = ownerFirst(failures).slice(0, MAX_FAILURES).map(clipFailure);
  let verdict = { version: 1, attempt: context.env.GITHUB_RUN_ATTEMPT, mode: context.mode, headSha: context.headSha, result, pull,
    commentOn: commentOn.slice(0, MAX_COMMENTS),
    failures: kept, moreFailures: failures.length - kept.length, warnings, details };
  if (isTooLarge(verdict)) verdict = { ...verdict, warnings: [], details: '' };
  while (isTooLarge(verdict) && verdict.failures.length > 1) {
    verdict = { ...verdict, failures: verdict.failures.slice(0, -1), moreFailures: verdict.moreFailures + 1 };
  }
  return verdict;
}

export async function judge({ payload, mode, env, client, config, root }, evaluators = {}) {
  // judgePull stands in the same seam as the evaluators, so that a test can replace the whole judge.
  const { judgePull: judgeSubject = judgePull, ...rules } = evaluators;
  const signal = readSignal(payload);
  const repo = repoFromEnv(env);
  const repoUrl = `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${repo.owner}/${repo.repo}`;
  const context = { client, repo, repoUrl, config, root, env, mode, headSha: signal.headSha };
  const subject = await findSubject(context, signal);
  if (subject.none) return { none: subject.none };
  const judgement = subject.refusal ?? await judgeSubject(context, subject, rules);
  if (judgement.none) return { none: judgement.none };
  return { verdict: makeVerdict(context, judgement) };
}

// Reasons, warnings and refusals can carry GitHub text, so workflow commands are off while they print.
function renderBlock({ lines, failures, runId }) {
  const token = randomUUID();
  const annotations = failures.map((failure) => `${renderAnnotation(failure)}\n`).join('');
  const rerun = RUN_ID.test(runId) ? `Run this judgement again: node scripts/agent/token.mjs exec -- gh run rerun ${runId}\n` : '';
  return `::stop-commands::${token}\n${lines.join('\n\n')}\n::${token}::\n${annotations}${rerun}`;
}

function renderLog({ verdict, none }, runId) {
  if (!verdict) return renderBlock({ lines: [`No verdict: ${none}`], failures: [] });
  const { result, warnings, failures, moreFailures } = verdict;
  const unlisted = moreFailures > 0 ? [`${moreFailures} more refusals are not listed.`] : [];
  return renderBlock({ lines: [`Gate: ${result}`, ...warnings, ...failures.map(renderFailure), ...unlisted], failures, runId });
}

/** An error of the command itself, as a refusal of the run: there may be no PR to name. */
export function renderCrash(error, env) {
  const runPath = RUN_ID.test(env.GITHUB_RUN_ID) ? `/runs/${env.GITHUB_RUN_ID}` : '';
  const stopped = { what: `The Gate command stopped: ${quote(error.message)}`, why: 'Without a verdict Gate fails closed.',
    next: `Fix what WHAT names. ${RERUN_STEP}` };
  const failure = createFailure({ kind: 'command-failed', ...(error.refusal ?? stopped),
    item: `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions${runPath}` });
  return renderBlock({ lines: [renderFailure(failure)], failures: [failure], runId: env.GITHUB_RUN_ID });
}

export async function run({ env, readFile = readFileDefault, appendFile = appendFileDefault, createClient = createClientDefault,
  stdout = (text) => process.stdout.write(text), evaluators, config }) {
  const mode = parseMode(env.GATE_MODE);
  if (mode === 'off') {
    stdout('Gate is off: GATE_MODE is unset.\n');
    return 0;
  }
  if (!RUN_ID.test(env.GITHUB_RUN_ID)) throw new Error('GITHUB_RUN_ID is not a run number, so the rerun command cannot be printed');
  const payload = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
  const root = repoRoot(import.meta.url);
  const input = { payload, mode, env, client: createClient({ env }), config: config ?? await loadConfig({ root }), root };
  const outcome = await judge(input, evaluators);
  // The log goes first: an output that cannot be written must not hide the refusals.
  stdout(renderLog(outcome, env.GITHUB_RUN_ID));
  await appendFile(env.GITHUB_OUTPUT, `verdict=${outcome.verdict ? JSON.stringify(outcome.verdict) : 'none'}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await run({ env: process.env });
  } catch (error) {
    process.stderr.write(renderCrash(error, process.env));
    process.exitCode = 1;
  }
}
