// Turns the judge's verdict into check runs and one comment (spec 7.2). The only code that holds the keeper token.
import { createHash, randomUUID } from 'node:crypto';
import { readFile as readFileDefault } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, repoRoot } from '../lib/config.mjs';
import { apiPath, createClient as createClientDefault, repoFromEnv } from '../lib/github.mjs';
import { addMarker, hasMarker } from '../lib/markdown.mjs';
import { resolveActor, sameLogin, untrustedBlock } from '../lib/trust.mjs';
import { isList, isSha, isText } from './facts.mjs';
import { RERUN_STEP, createFailure, quote, renderAnnotation, renderFailure } from './guidance.mjs';

const MAX_VERDICT_BYTES = 60 * 1024;
const [MAX_FAILURES, MAX_COMMENTS] = [50, 5];
// GitHub takes 65535 characters; the rest is room for the marker and the note about what was left out.
const MAX_TEXT_LENGTH = 65000;
const MERGE_GROUP = 'merge_group';
const PULL_STATES = ['open', 'closed'];
const ITEM_PATH = /^(pull|issues)\/\d+$/;
const RUN_ID = /^\d+$/;
const MODES = ['shadow', 'active'];
const EPIC_BASE = /^epic\/\d+$/;
const TEXT_HASH = /^[0-9a-f]{64}$/;
const LINE_BREAK = /[\r\n\u2028\u2029]/;
const MARKER = 'gate';
const KEEPER = 'app:release';
export const TITLES = { pass: 'passed', fail: 'refused', pending: 'waiting for project checks' };
const done = (conclusion) => ({ status: 'completed', conclusion });
const STATES = { pass: done('success'), fail: done('failure'), pending: { status: 'in_progress' } };

export function textHash({ title, body }) {
  return createHash('sha256').update(JSON.stringify([title, body ?? ''])).digest('hex');
}

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isNumber = (value) => isCount(value) && value > 0;
const isString = (value) => typeof value === 'string';

const isPull = (pull) => isNumber(pull?.number) && isText(pull.url) && !LINE_BREAK.test(pull.url) && isSha(pull.headSha)
  && isText(pull.baseRef) && typeof pull.draft === 'boolean' && TEXT_HASH.test(pull.textHash);

// A pass is the one result that opens a branch, so it also has to be free of refusals and tied to a judged base.
function isResult({ result, pull, failures, moreFailures }) {
  if (result !== 'pass') return result === 'pending' || (result === 'fail' && failures.length > 0);
  return failures.length === 0 && moreFailures === 0 && (pull?.baseRef === 'main' || EPIC_BASE.test(pull?.baseRef));
}

// createFailure throws on a wrong shape and readVerdict turns that into "no verdict".
function isVerdict(verdict, mode) {
  return verdict?.version === 1 && verdict.mode === mode && MODES.includes(mode) && isSha(verdict.headSha)
    && (verdict.pull === null || isPull(verdict.pull)) && isList(verdict.commentOn, isNumber) && verdict.commentOn.length <= MAX_COMMENTS
    && isList(verdict.failures, createFailure) && verdict.failures.length <= MAX_FAILURES && isCount(verdict.moreFailures)
    && isList(verdict.warnings, isString) && isString(verdict.details) && isResult(verdict);
}

export function readVerdict(text, { mode }) {
  if (!isString(text) || Buffer.byteLength(text) > MAX_VERDICT_BYTES) return null;
  try {
    const verdict = JSON.parse(text);
    return isVerdict(verdict, mode) ? verdict : null;
  } catch {
    return null;
  }
}

export function checkNames({ mode, pull, event }) {
  if (mode === 'shadow') return ['Gate (shadow)'];
  if (event === MERGE_GROUP || pull?.baseRef === 'main') return ['Gate'];
  if (EPIC_BASE.test(pull?.baseRef)) return ['Gate (epic)'];
  return ['Gate', 'Gate (epic)'];
}

const rerunCommand = (judgeRunId) => `node scripts/agent/token.mjs exec -- gh run rerun ${judgeRunId}`;

function missingVerdict({ headSha, event, judgeRunId, runUrl, mode }) {
  const failure = createFailure({ kind: 'no-verdict', what: `Judge run ${judgeRunId} gave no usable verdict for this commit`,
    why: 'Gate fails closed when the verdict is missing, malformed, too large or made for another commit, base, mode or attempt of the run.',
    next: `Run \`${rerunCommand(judgeRunId)}\`.`, item: runUrl });
  return { mode, headSha, names: checkNames({ mode, pull: null, event }), result: 'fail', commentOn: [], failures: [failure], moreFailures: 0, warnings: [], details: '' };
}

// Both names outside a merge group: the judged base may no longer be the one an older green result counts for.
function refuse(verdict, event, { kind, what, why }) {
  const failure = createFailure({ kind, what, why, next: RERUN_STEP, item: verdict.pull.url });
  const names = checkNames({ mode: verdict.mode, pull: null, event });
  return { ...verdict, names, result: 'fail', failures: [failure], moreFailures: 0, warnings: [], details: '' };
}

// An answer with a part missing must not compare equal to what was judged.
const isLivePull = (data, number) => data?.number === number && PULL_STATES.includes(data.state) && isSha(data.head?.sha)
  && isString(data.base?.ref) && typeof data.draft === 'boolean' && isString(data.title) && (data.body === null || isString(data.body));

export async function readPull({ client, repo }, number) {
  const { data } = await client.request('GET', apiPath('/repos/{owner}/{repo}/pulls/{number}', { ...repo, number }));
  if (!isLivePull(data, number)) throw new Error('the answer is not this PR in full');
  return data;
}

// A refusal of several PRs on one head is out of date once none of them is there; one that cannot be read may still be.
async function haveAllMoved(github, { commentOn, headSha }, event) {
  // The judge cuts the list at MAX_COMMENTS, so a full one may leave out a PR that is still open here.
  if (event === MERGE_GROUP || commentOn.length === 0 || commentOn.length === MAX_COMMENTS) return false;
  const pulls = await Promise.all(commentOn.map((number) => readPull(github, number).catch(() => null)));
  return pulls.every((live) => live !== null && (live.state !== 'open' || live.head.sha !== headSha));
}

async function lookAgain(github, verdict, event) {
  const { pull } = verdict;
  const judged = { ...verdict, names: checkNames({ ...verdict, event }) };
  if (pull === null && await haveAllMoved(github, verdict, event)) return { report: null, reason: 'pull-moved' };
  if (pull === null) return { report: judged, reason: 'judged' };
  const refused = (kind, what, why) => ({ report: refuse(verdict, event, { kind, what, why }), reason: kind });
  const live = await readPull(github, pull.number).catch((error) => ({ error }));
  if (live.error) return refused('pull-unread', `The PR could not be read again: ${quote(live.error.message)}`, 'Gate fails closed when it cannot tell what the PR is now.');
  if (live.state !== 'open' || live.head.sha !== pull.headSha) return { report: null, reason: 'pull-moved' };
  if (live.base.ref === pull.baseRef && live.draft === pull.draft && textHash(live) === pull.textHash) return { report: judged, reason: 'judged' };
  return refused('pull-changed', 'The PR changed while Gate judged it', 'Its base, title, body or draft state is no longer the one that was judged.');
}

// The verdict's text stays inert in a fence. GitHub links a bare URL, so only this repository's pulls and issues stand outside.
function renderRefusal({ what, why, next, item }, repoUrl) {
  const linked = item.startsWith('https://') && item.startsWith(`${repoUrl}/`) && ITEM_PATH.test(item.slice(repoUrl.length + 1));
  const lines = [`WHAT: ${what}`, `WHY: ${why}`, `NEXT: ${next}`, ...(linked ? [] : [`ITEM: ${item}`])];
  return `${untrustedBlock(lines.join('\n'), '')}${linked ? `\n${item}` : ''}`;
}

// Whole blocks only: a cut through a fence would let the text after it render.
function withinLimit(blocks) {
  const kept = [];
  for (const block of blocks) if ([...kept, block].join('\n\n').length <= MAX_TEXT_LENGTH) kept.push(block);
  const left = blocks.length - kept.length;
  return [...kept, ...(left > 0 ? [`${left} blocks did not fit here; the job logs have them.`] : [])].join('\n\n');
}

function renderReport({ mode, result, rerun, repoUrl, failures, moreFailures }) {
  const more = moreFailures > 0 ? [`${moreFailures} more refusals are not listed.`] : [];
  const head = [`## Gate${mode === 'shadow' ? ' (shadow)' : ''}: ${TITLES[result]}`, `\`\`\`\n${rerun}\n\`\`\``];
  return withinLimit([...head, ...more, ...failures.map((failure) => renderRefusal(failure, repoUrl))]);
}

export const isUnfinished = ({ status }) => status !== 'completed';

/** The checks of a commit that the keeper posted itself under one of these names. An odd check of another App must not matter, so only its own are validated. */
export async function readOwnChecks({ client, repo, config }, { headSha, names, isCheckRun }) {
  const checksPath = apiPath('/repos/{owner}/{repo}/commits/{headSha}/check-runs', { ...repo, headSha });
  const runs = await client.paginate(checksPath, { query: { filter: 'all' }, itemsKey: 'check_runs' });
  const own = runs.filter((run) => run?.app?.slug === config.apps.release && names.includes(run.name));
  if (!isList(own, isCheckRun)) throw new Error(`GET ${checksPath}: GitHub returned a malformed check run`);
  return own;
}

function renderCheck(report, { runUrl }) {
  const state = report.mode === 'shadow' ? done('neutral') : STATES[report.result];
  const notes = [...report.warnings, report.details].filter(Boolean).join('\n');
  const output = { title: TITLES[report.result], summary: renderReport(report), text: notes && withinLimit([untrustedBlock(notes, '')]) };
  return { ...state, details_url: runUrl, output };
}

// GitHub may block a PR on an unfinished check, even beside a newer pass (unproven). Only the names of this result: a pass for main must not become one for an Epic.
async function closeWaiting(github, { mode, headSha, names }, check) {
  if (mode === 'shadow' || isUnfinished(check)) return;
  const own = await readOwnChecks(github, { headSha, names, isCheckRun: ({ id, status }) => isNumber(id) && isText(status) });
  for (const { id } of own.filter(isUnfinished)) await github.client.request('PATCH', apiPath('/repos/{owner}/{repo}/check-runs/{id}', { ...github.repo, id }), { body: check });
}

const waitingUnclosed = ({ rerun }, { runUrl }, error) => createFailure({ kind: 'waiting-unclosed',
  what: `Gate could not close its older waiting checks on this commit: ${quote(error.message)}`,
  why: 'GitHub may block a PR on an unfinished check, even beside a newer pass, so Gate posts no pass until they are closed.',
  next: `Run \`${rerun}\`. For an open PR the hourly sweep tries again too. If it fails again, ask the owner to check that the keeper App has the permission Checks: write.`, item: runUrl });

async function postChecks({ client, repo }, { headSha, names }, check) {
  for (const name of names) await client.request('POST', apiPath('/repos/{owner}/{repo}/check-runs', repo), { body: { name, head_sha: headSha, ...check } });
  return names;
}

const commentsPath = (repo, number) => apiPath('/repos/{owner}/{repo}/issues/{number}/comments', { ...repo, number });

export async function findOwnComment({ client, repo, keeper }, number, marker) {
  const comments = await client.paginate(commentsPath(repo, number));
  return comments.findLast((comment) => sameLogin(comment.user?.login, keeper) && hasMarker(comment.body ?? '', marker));
}

export async function saveComment({ client, repo }, number, { own, body }) {
  if (!own) return client.request('POST', commentsPath(repo, number), { body: { body } });
  if (own.body.replaceAll('\r\n', '\n').trimEnd() === body.trimEnd()) return;
  const ownPath = apiPath('/repos/{owner}/{repo}/issues/comments/{id}', { ...repo, id: own.id });
  await client.request('PATCH', ownPath, { body: { body } });
}

async function upsertComment(github, number, report) {
  const own = await findOwnComment(github, number, MARKER);
  if (own || report.result === 'fail') await saveComment(github, number, { own, body: addMarker(renderReport(report), MARKER) });
}

// A number besides the judged PR is only the verdict's word, so GitHub has to show it open with the judged head.
async function postComments(github, report) {
  const errors = [];
  for (const number of new Set(report.commentOn)) {
    try {
      const live = number === report.pull?.number ? null : await readPull(github, number);
      if (live === null || (live.state === 'open' && live.head.sha === (report.pull?.headSha ?? report.headSha))) await upsertComment(github, number, report);
    } catch (error) {
      errors.push(`comment on #${number}: ${error.message}`);
    }
  }
  return errors;
}

// Outside a merge group the check's commit is the PR's head, so the second look covers the commit that gets it.
// A merge queue only feeds main, so there nothing but a refusal may come from a PR with another base.
const isForTrigger = (verdict, { headSha, event }) => verdict?.headSha === headSha && (verdict.pull === null
  || (event === MERGE_GROUP ? verdict.result === 'fail' || verdict.pull.baseRef === 'main' : verdict.pull.headSha === headSha));

// Refusals and errors can carry GitHub text, so workflow commands are off while they print.
export function inert(lines) {
  const token = randomUUID();
  return `::stop-commands::${token}\n${lines.join('\n\n')}\n::${token}::\n`;
}

const renderLog = (failures) => `${inert(failures.map(renderFailure))}${failures.map((failure) => `${renderAnnotation(failure)}\n`).join('')}`;

export async function postVerdict({ client, repo, config, verdict, trigger, log = () => {} }) {
  if (!RUN_ID.test(trigger.judgeRunId)) throw new TypeError('the judge run id must be digits');
  const github = { client, repo, config, keeper: resolveActor(KEEPER, config) };
  // A rerun of the post job alone gets the verdict of an earlier attempt, and the project checks may have changed since.
  const isCurrent = isText(trigger.attempt) && verdict?.attempt === trigger.attempt;
  // A failure throws the PR out of the queue; without a new result the merge group keeps waiting.
  if (verdict && !isCurrent && trigger.event === MERGE_GROUP) {
    log(renderLog(missingVerdict(trigger).failures));
    return { posted: [], reason: 'other-attempt', refusals: [], errors: ['the verdict is not of this attempt of the run'] };
  }
  const { report: found, reason } = isCurrent && isForTrigger(verdict, trigger)
    ? await lookAgain(github, verdict, trigger.event)
    : { report: missingVerdict(trigger), reason: 'no-verdict' };
  if (found === null) return { posted: [], reason, refusals: [], errors: [] };
  // Built here, over whatever the verdict says: the command someone will paste and the repository links may point into.
  const repoUrl = trigger.runUrl.slice(0, trigger.runUrl.lastIndexOf('/actions/runs/'));
  const report = { ...found, repoUrl, rerun: rerunCommand(trigger.judgeRunId) };
  // Printed before the first write, so that a failed write does not hide the refusals.
  log(renderLog(report.failures));
  const check = renderCheck(report, trigger);
  const unclosed = await closeWaiting(github, report, check).catch((error) => error);
  if (unclosed) log(renderLog([waitingUnclosed(report, trigger, unclosed)]));
  const closeErrors = unclosed ? [`waiting checks: ${unclosed.message}`] : [];
  // A refusal is posted all the same: an older pass may still stand on this head.
  if (unclosed && report.result === 'pass') return { posted: [], reason: 'waiting-unclosed', refusals: [], errors: closeErrors };
  const posted = await postChecks(github, report, check);
  const errors = [...closeErrors, ...await postComments(github, report)];
  return { posted, reason, refusals: report.failures, errors };
}

export async function run({ env, readFile = readFileDefault, createClient = createClientDefault, stdout = (text) => process.stdout.write(text) }) {
  const { workflow_run: signal } = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
  const runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  const trigger = { headSha: signal?.head_sha, event: signal?.event, judgeRunId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, runUrl, mode: env.GATE_MODE };
  if (!isSha(trigger.headSha)) throw new Error('the workflow_run payload names no head commit');
  // An absent token would make the client fall back to GITHUB_TOKEN, so it is passed as empty and refused.
  const client = createClient({ env, token: env.KEEPER_TOKEN ?? '' });
  const config = await loadConfig({ root: repoRoot(import.meta.url) });
  const input = { client, repo: repoFromEnv(env), config, verdict: readVerdict(env.VERDICT, { mode: env.GATE_MODE }), trigger, log: stdout };
  const { posted, reason, errors } = await postVerdict(input);
  stdout(inert([`posted: ${posted.join(', ') || 'nothing'} (${reason})`, ...errors]));
  return errors.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await run({ env: process.env });
}
