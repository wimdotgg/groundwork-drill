// The lanes of the sweep (spec 7.2, #404); sync-lane.mjs has the steps of `sync`. `choose` judges and writes nothing; `act` holds the keeper token and judges nothing.
import { createHash } from 'node:crypto';
import { appendFile as appendFileDefault } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as waitDefault } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { landingSquashMessage } from '../ci/pr-metadata.mjs';
import { loadConfig, repoRoot } from '../lib/config.mjs';
import { apiPath, createClient as createClientDefault, repoFromEnv } from '../lib/github.mjs';
import { addMarker } from '../lib/markdown.mjs';
import { isTrustedAuthor, resolveActor, sameLogin } from '../lib/trust.mjs';
import { CONFLICT_ADVICE, isDependabotPull, planIssue, readLink, writeIssue } from './dependency-lane.mjs';
import { isList, isSha, isText, isTime } from './facts.mjs';
import { readGateResult } from './gate-result.mjs';
import { createFailure, quote, renderFailure } from './guidance.mjs';
import { judgePull } from './judge.mjs';
import { parseMode, renderCrash } from './main.mjs';
import { TITLES, findOwnComment, inert, readPull, saveComment } from './post.mjs';
import { readOpenPulls, readPullEvidence } from './read-pr.mjs';
import { pullKind } from './requirements.mjs';
import { describePlan, planSync, writeSync } from './sync-lane.mjs';

const LANES = ['merge', 'update', 'sync', 'dependency']; // act keeps this order: an update is chosen as if the merge had happened.
const MARKER = 'gate-lanes';
const STOP_WHY = 'The sweep does not try this commit again, because a session has to remove the cause first.';
export const EPIC_HEAD = 'epic/';
export const CONFLICT = 'it conflicts with `main`';
const PAUSE_MS = 5000;
const MAX_LOOKS = 12;
// 405: the merge cannot be done, 409: the head differs. "Base branch was modified" is assumed to be one of them; #401 did not see it.
const MOVED_STATUSES = [405, 409];
const DIGEST = /^[0-9a-f]{64}$/;
const APPROVAL_REFUSAL = 'WHAT: No current owner approval for '; // How approvals.mjs starts each of its refusals.
const SYNC_HEAD = /^(epic|sync)\//; // This lane never updates these heads, so a merge by the keeper there is none of its updates.
const CO_AUTHOR = 'co-authored-by: ';
const COMMANDS = { choose, act };

export const pathOf = ({ repo }, template, values) => apiPath(`/repos/{owner}/{repo}/${template}`, { ...values, ...repo });
export const get = async (context, template, values) => (await context.client.request('GET', pathOf(context, template, values))).data;
const put = (context, template, { number, body }) => context.writer.request('PUT', pathOf(context, template, { number }), { body });
/** A read that fails is a reason to do nothing, like any other. */
const orReason = (read) => read().catch((error) => ({ reason: `a read failed: ${quote(error.message)}` }));

export async function readBehind(context, base, head) {
  const behind = (await get(context, 'compare/{base}...{head}', { base, head }))?.behind_by;
  if (!Number.isSafeInteger(behind)) throw new Error('GitHub did not say how far a branch is behind');
  return behind;
}

export async function readCommit(context, sha) {
  const { author, parents, commit } = (await get(context, 'commits/{sha}', { sha })) ?? {};
  if (!isList(parents, (parent) => isSha(parent?.sha)) || !isText(commit?.message)) throw new Error(`commit ${sha} is malformed`);
  return { author: author?.login, parents: parents.map((parent) => parent.sha), message: commit.message.replaceAll('\r\n', '\n') };
}

async function readRules(context) {
  const rules = await context.client.paginate(pathOf(context, 'rules/branches/main'));
  if (!isList(rules, (rule) => isText(rule?.type))) throw new Error('the rules of main are malformed');
  if (rules.some((rule) => rule.type === 'merge_queue')) return { reason: '`main` has a merge queue' };
  const strict = rules.filter((rule) => rule.type === 'required_status_checks' && rule.parameters?.strict_required_status_checks_policy === true);
  if (strict.length === 0) return { reason: '`main` does not require an up-to-date branch' };
  const gate = strict.flatMap((rule) => rule.parameters.required_status_checks ?? []).find((check) => check.context === 'Gate');
  return Number.isSafeInteger(gate?.integration_id) ? { gateApp: gate.integration_id } : { reason: '`main` does not require `Gate` from an App' };
}

// The lane `dependency` merges and updates the PRs of Dependabot too, so it alone decides about them.
const isOn = ({ lanes }, { live, lane }) => lanes.includes(isDependabotPull(live) ? 'dependency' : lane);

/** Why the sweep has no lane for a PR, from the PR alone. */
function passedOver({ config, repo, lanes }, { state, created_at: createdAt, base, head, draft, user }) {
  const own = `${repo.owner}/${repo.repo}`;
  if (state !== 'open') return 'it is not open';
  if (!isTime(createdAt)) return 'its creation time cannot be read';
  if (base?.ref !== 'main') return 'its base is not `main`, so its session merges it, or lane `sync` does';
  if (draft !== false) return 'it is a draft';
  if (!sameLogin(head.repo?.full_name, own)) return 'its branch is in another repository';
  const kind = pullKind({ author: user?.login, headRef: head.ref, headRepo: own, baseRef: base.ref, repo: own }, config);
  if (kind === 'dependabot') return lanes.includes('dependency') ? null : 'lane `dependency` is off';
  if (kind === 'release') return 'a release PR waits for lane `release` (#406)';
  return kind === 'main' && isTrustedAuthor({ login: user.login, kind: 'pull-request' }, config) ? null : 'no lane takes its kind or author';
}

// GitHub works out mergeable after the first request for it.
async function readSettled(context, number) {
  const live = await readPull(context, number);
  if (typeof live.mergeable === 'boolean') return live;
  await context.wait(PAUSE_MS);
  return readPull(context, number);
}

export const readPosted = (context, { head, base }) => readGateResult(context, { headSha: head.sha, baseRef: base.ref, modes: ['active'] });

const refusalsOf = (posted) => (posted?.title === TITLES.fail ? posted.summary.split('\n').filter((line) => line.startsWith('WHAT: ')) : []);

async function gateProblem(context, live) {
  const posted = await readPosted(context, live);
  if (posted?.title !== TITLES.pass) return [`its \`Gate\` is ${posted ? quote(posted.title) : 'missing'}`, ...refusalsOf(posted).map(quote)].join(', ');
  if (posted.hasUnfinished) return 'its `Gate` passed, but an older check of it is unfinished, which may block the PR until the sweep closes it';
  const path = pathOf(context, 'commits/{sha}/check-runs', { sha: live.head.sha });
  const runs = await context.client.paginate(path, { query: { check_name: 'Gate' }, itemsKey: 'check_runs' });
  const isRequired = runs.some((run) => run?.app?.id === context.gateApp && run.app.slug === context.config.apps.release);
  return isRequired ? null : '`main` requires `Gate` from another App than the keeper';
}

async function isStopped(context, { number, head }) {
  const comment = await findOwnComment(context, number, MARKER);
  return comment?.body.includes(head.sha) ?? false;
}

const laneBehind = ({ head }) => (head.ref.startsWith(EPIC_HEAD) ? 'sync' : 'update');

/** The lane of a PR, or the first reason against any. */
async function place(context, number) {
  const live = await readSettled(context, number);
  const passed = passedOver(context, live);
  if (passed) return { reason: passed };
  if (await isStopped(context, live)) return { reason: 'the keeper stopped at this head, as its comment says' };
  const link = isDependabotPull(live) ? await readLink(context, live) : {};
  if (link.reason) return link;
  // Before its Gate: a major update is refused until it has an issue.
  if (link.issue === null) return { live, lane: 'dependency' };
  const reason = await gateProblem(context, live);
  if (reason) return { reason };
  return { live, lane: await readBehind(context, 'main', live.head.sha) === 0 ? 'merge' : laneBehind(live) };
}

const conflictUnread = ({ mergeable }) => (typeof mergeable === 'boolean' ? null : 'GitHub has not computed whether it conflicts');
const LANE_PROBLEMS = {
  merge({ auto_merge: armed, mergeable_state: state }) {
    // GitHub does not start an auto-merge that was armed while a rule blocked, so an armed PR is taken like any other.
    if (armed === undefined) return 'GitHub did not say whether its auto-merge is armed';
    return ['clean', 'unstable'].includes(state) ? null : `GitHub gives its merge state as ${quote(state)}`;
  },
  update: conflictUnread,
  sync: conflictUnread,
  dependency: () => null,
};
const PLANS = { sync: planSync, dependency: planIssue };

async function digestOf(context, live) {
  const evidence = await readPullEvidence(context.client, context.repo, live);
  if (evidence.unread.length > 0) throw new Error(`${evidence.unread[0].fact}: ${evidence.unread[0].message}`);
  const { state, head, base, title, body, draft, auto_merge: armed } = live;
  const facts = [state, head.sha, head.ref, base.ref, title, body, draft, armed !== null, evidence, await readPosted(context, live)];
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
}

// `main` belongs to the judged step: when it moves before the write, by the merge of this run too, the next run plans afresh.
async function syncFacts(context, { step = null, cause = null, syncSha, mainSha, pull }) {
  return { step, cause, syncSha, mainSha, digest: pull && await digestOf(context, pull) };
}

/** Everything a step needs besides a fresh judgement. act repeats it before its write. */
async function prepare(context, found) {
  const { live, lane } = found;
  const unfit = LANE_PROBLEMS[lane](live);
  if (unfit) return { reason: unfit };
  const plan = await PLANS[lane]?.(context, live);
  if (plan?.reason) return { reason: plan.reason };
  const step = { lane, number: live.number, headSha: live.head.sha, digest: await digestOf(context, live) };
  return { live, plan, step: lane === 'sync' ? { ...step, sync: await syncFacts(context, plan) } : step };
}

/** One PR at a time: the oldest keeper update that has not merged, unless it is stopped or its Gate refuses it for more than an approval. */
async function findHolder(context, pulls) {
  for (const listed of pulls) {
    if (passedOver(context, listed) || SYNC_HEAD.test(listed.head.ref)) continue;
    const pull = await readPull(context, listed.number); // The list can still show the head from before an update.
    const { author, parents } = await readCommit(context, pull.head.sha);
    if (!sameLogin(author, context.keeper) || parents.length !== 2 || await isStopped(context, pull)) continue;
    if (refusalsOf(await readPosted(context, pull)).every((line) => line.startsWith(APPROVAL_REFUSAL))) return { number: pull.number };
  }
  return {};
}

async function judgementProblem(context, live) {
  const { result, failures = [] } = await context.judge(context, { live, openPulls: context.openPulls }, context.rules);
  return result === 'pass' ? null : `a fresh judgement gives ${quote(result)}: ${quote(failures[0]?.what)}`;
}

const heldBy = ({ number } = {}, own) => (number && number !== own ? { reason: `one PR at a time: the keeper updated #${number}, which has not merged` } : null);

async function decide(context, { live, lane, holder }) {
  if (!isOn(context, { live, lane })) return { reason: `lane \`${lane}\` is off` };
  if (holder?.reason) return holder;
  const ready = heldBy(holder, live.number) ?? await prepare(context, { live, lane });
  if (ready.reason || lane === 'dependency') return ready;
  // After the digest, so that a change between the two makes act refuse.
  const problem = await judgementProblem(context, live);
  if (problem) return { reason: problem };
  const { step, pull } = ready.plan ?? {};
  const syncProblem = step === 'merge' ? await judgementProblem(context, pull) : null;
  return syncProblem ? { reason: `sync PR #${pull.number} waits: ${syncProblem}` } : ready;
}

function describeChoice({ live, plan, step: { lane } }) {
  if (lane === 'sync') return describePlan(plan);
  return `chosen for lane \`${lane}\`${live.mergeable === false && lane !== 'dependency' ? ', only to comment on its conflict,' : ''} at ${live.head.sha}${live.mergeable_state === 'unstable' ? ', beside a check that does not decide and is not green' : ''}`;
}

/** Offers a lane to its PRs, oldest first, until one takes it. */
async function takeLane(context, offers) {
  let taken;
  for (const offer of offers) {
    const next = taken ? { reason: `lane \`${taken.lane}\` goes to #${taken.number} in this run` } : await orReason(() => decide(context, offer));
    taken ??= next.step;
    context.say(`#${offer.live.number}: ${next.reason ? `skipped, ${next.reason}` : describeChoice(next)}`);
  }
  return taken;
}

// An unreadable time is a skip, so here it only must not disturb the order of the others.
const createdAt = ({ created_at: time }) => (isTime(time) ? Date.parse(time) : 0);
const byAge = (a, b) => createdAt(a) - createdAt(b) || a.number - b.number;

async function choose({ appendFile, ...input }) {
  const { reason, gateApp } = await readRules(input);
  if (reason) {
    input.say(`No lane works in this run: ${reason}.`);
    return 0;
  }
  const openPulls = (await readOpenPulls(input.client, input.repo)).toSorted(byAge);
  const context = { ...input, gateApp, openPulls };
  const offers = { merge: [], update: [], sync: [], dependency: [] };
  for (const pull of openPulls) {
    const passed = passedOver(context, pull);
    const found = passed ? { reason: passed } : await orReason(() => place(context, pull.number));
    if (found.reason) context.say(`#${pull.number}: skipped, ${found.reason}`);
    else offers[found.lane].push(found);
  }
  const merge = await takeLane(context, offers.merge);
  const others = openPulls.filter((pull) => pull.number !== merge?.number);
  const holder = offers.update.some((offer) => isOn(context, offer)) ? await orReason(() => findHolder(context, others)) : {};
  const update = await takeLane(context, offers.update.map((offer) => ({ ...offer, holder })));
  const steps = [merge, update, await takeLane(context, offers.sync), await takeLane(context, offers.dependency)].filter(Boolean);
  if (steps.length > 0 && context.mode === 'active') await appendFile(context.env.GITHUB_OUTPUT, `steps=${JSON.stringify(steps)}\n`);
  if (context.mode === 'shadow') context.say('Nothing was written, because Gate is in mode `shadow`.');
  return 0;
}

// What `sync` holds is only compared with a fresh reading, so its shape needs no check of its own.
const keysOf = (lane) => ['digest', 'headSha', 'lane', 'number', ...(lane === 'sync' ? ['sync'] : [])];
const isStep = (step) => isDeepStrictEqual(Object.keys(step ?? {}).sort(), keysOf(step?.lane)) && Object.hasOwn(WRITES, step.lane)
  && Number.isSafeInteger(step.number) && step.number > 0 && isSha(step.headSha) && DIGEST.test(step.digest);

function readSteps(text) {
  const steps = JSON.parse(text);
  const isValid = isList(steps, isStep) && steps.length > 0 && new Set(steps.map((step) => step.lane)).size === steps.length;
  if (!isValid) throw new Error('the steps are malformed');
  return steps.toSorted((a, b) => LANES.indexOf(a.lane) - LANES.indexOf(b.lane));
}

async function lookAgain(context, step) {
  const { reason, gateApp } = await readRules(context);
  if (reason) return { reason };
  const now = { ...context, gateApp };
  // The other group of the sweep may have updated a PR since the choice.
  const open = step.lane === 'update' ? (await readOpenPulls(now.client, now.repo)).toSorted(byAge) : [];
  const found = heldBy(await findHolder(now, open), step.number) ?? await place(now, step.number);
  if (!found.reason && !isOn(now, found)) return { reason: `lane \`${found.lane}\` is off` };
  const ready = found.reason ? found : await prepare(now, found);
  return ready.reason || isDeepStrictEqual(ready.step, step) ? ready : { reason: 'it is not what was judged any more' };
}

// GitHub adds the Co-authored-by lines itself.
function isMessage(message, expected) {
  const [lines, wanted] = [message, expected].map((text) => text.split('\n'));
  return wanted.every((line, index) => lines[index] === line)
    && lines.slice(wanted.length).every((line) => line === '' || line.toLowerCase().startsWith(CO_AUTHOR));
}

async function merge(context, live) {
  const { number, head } = live;
  const { subject, body } = landingSquashMessage(live);
  const notes = head.ref.startsWith(EPIC_HEAD) ? body : '';
  // GitHub takes no base with this request, so one that changed since the last read can only be noticed below, not prevented.
  await put(context, 'pulls/{number}/merge', { number, body: { sha: head.sha, merge_method: 'squash', commit_title: subject, commit_message: notes } });
  const merged = await readPull(context, number);
  if (merged.merged !== true || merged.head.sha !== head.sha) throw new Error('GitHub does not show the PR as merged at this head');
  if (merged.base.ref !== 'main') {
    const stopCause = `the PR was merged into ${quote(merged.base.ref)}, not into \`main\``;
    throw Object.assign(new Error(stopCause), { stopCause });
  }
  const { parents, message } = await readCommit(context, merged.merge_commit_sha);
  const isExpected = parents.length === 1 && isMessage(message, [subject, notes].filter(Boolean).join('\n\n'));
  if (!isExpected) throw new Error(`merge commit ${merged.merge_commit_sha} has another parent or message than asked for`);
  if (await readBehind(context, merged.merge_commit_sha, 'main') !== 0) throw new Error(`merge commit ${merged.merge_commit_sha} is not on main`);
  return `merged as ${merged.merge_commit_sha}`;
}

// GitHub only promises the update, so the head moves some time after the answer.
async function readNewHead(context, { number, head }) {
  for (let look = 0; look < MAX_LOOKS; look += 1) {
    await context.wait(PAUSE_MS);
    const live = await readPull(context, number);
    if (live.head.sha !== head.sha) return live;
  }
  throw new Error('the head did not change within a minute');
}

async function update(context, { number, head }) {
  await put(context, 'pulls/{number}/update-branch', { number, body: { expected_head_sha: head.sha } });
  const updated = await readNewHead(context, { number, head });
  const { parents: [first, second, ...others] } = await readCommit(context, updated.head.sha);
  const isUpdate = updated.state === 'open' && first === head.sha && isSha(second) && others.length === 0;
  if (!isUpdate || await readBehind(context, second, 'main') !== 0) throw new Error(`the new head ${updated.head.sha} is not a merge of main into the old one`);
  return `updated to ${updated.head.sha}, which waits for its own Gate`;
}

const WRITES = { merge, update, sync: writeSync, dependency: writeIssue };

async function stop(context, { number, epic, headSha, cause, code, advice }) {
  const failure = createFailure({ kind: 'lane-stop', what: `The sweep stopped at commit ${headSha}: ${cause}`, why: STOP_WHY,
    next: `Have a session repair it: \`say: continue #${epic ?? number}\``, item: `${context.repoUrl}/pull/${number}`, ...advice });
  const body = addMarker(renderFailure(failure), MARKER);
  try {
    const own = await findOwnComment(context, number, MARKER);
    await saveComment({ ...context, client: context.writer }, number, { own, body });
    return { code, line: `stopped, ${cause}` };
  } catch (error) {
    return { code: 1, line: `stopped, ${cause}; the comment about it was not written: ${quote(error.message)}` };
  }
}

const isRefusal = ({ method, status }) => method === 'PUT' && status >= 400 && status < 500;

// After anything but a refusal the write may have moved the head, and the stop has to hold for the head that is there now.
async function stopAfter(context, { lane, live, epic, error, unread }) {
  const { number, head } = live;
  const now = isRefusal(error) ? { head, unread } : await readPull(context, number).catch((problem) => ({ head, unread: problem }));
  const doubt = now.unread ? `, and the PR could not be read again: ${quote(now.unread.message)}` : '';
  const cause = error.stopCause ?? `the ${lane} failed: ${quote(error.message)}`;
  return stop(context, { number, epic, headSha: now.head.sha, cause: `${cause}${doubt}`, code: error.isConflict ? 0 : 1 });
}

/** Why a refused write needs no stop: what it was judged for is gone, and the next run looks at the PR afresh. */
async function overtaken(context, { lane, live, error }) {
  if (lane === 'sync' || (lane === 'merge' && !MOVED_STATUSES.includes(error.status))) return { reason: null };
  const now = await readPull(context, live.number);
  const isSameHead = now.head.sha === live.head.sha;
  if (lane === 'update') return { reason: isSameHead ? null : 'its head changed before the update' };
  // An armed auto-merge of GitHub can win the race.
  if (isSameHead && now.merged === true && now.base.ref === 'main') return { reason: 'GitHub merged it first' };
  const isBehind = isSameHead && now.state === 'open' && await readBehind(context, 'main', now.head.sha) > 0;
  return { reason: isBehind ? `\`main\` moved before the merge, so it waits for lane \`${laneBehind(now)}\`` : null };
}

// Only a merge has to happen for the steps after it; a skipped update left nothing behind.
const skip = ({ lane }, reason) => ({ code: 0, isDone: lane !== 'merge', line: `skipped, ${reason}` });

async function carryOut(context, step) {
  const { reason, live, plan } = await orReason(() => lookAgain(context, step));
  if (reason) return skip(step, reason);
  const { epic, cause } = plan ?? { cause: live.mergeable === false ? CONFLICT : null };
  if (cause) return stop(context, { ...step, epic, cause, code: 0, advice: isDependabotPull(live) ? CONFLICT_ADVICE : {} });
  try {
    return { code: 0, isDone: true, line: await WRITES[step.lane](context, live, plan) };
  } catch (error) {
    // No stop: repeating this step is safe, so the next run goes on from what is there.
    if (step.lane === 'dependency') return { code: 1, line: `not linked to its issue: ${quote(error.message)}` };
    const failed = { lane: step.lane, live, epic, error };
    const found = isRefusal(error) ? await overtaken(context, failed).catch((unread) => ({ unread })) : {};
    return found.reason ? skip(step, found.reason) : stopAfter(context, { ...failed, unread: found.unread });
  }
}

async function act(input) {
  const steps = readSteps(input.env.STEPS);
  // An absent token would make the client fall back to GITHUB_TOKEN, so it is passed as empty and refused.
  const context = { ...input, writer: input.createClient({ env: input.env, token: input.env.KEEPER_TOKEN ?? '' }) };
  let last = { code: 0, isDone: true };
  for (const step of steps) {
    last = last.isDone ? { ...await carryOut(context, step), lane: step.lane } : { ...last, line: `skipped, the ${last.lane} before it did not happen` };
    context.say(`#${step.number}: ${last.line}`);
  }
  return last.code;
}

export async function run(name, { env, appendFile = appendFileDefault, createClient = createClientDefault, wait = waitDefault,
  stdout = (text) => process.stdout.write(text), evaluators: { judgePull: judge = judgePull, ...rules } = {} }) {
  if (!Object.hasOwn(COMMANDS, name)) throw new Error(`the lanes take one of ${Object.keys(COMMANDS).join(', ')}`);
  const mode = parseMode(env.GATE_MODE);
  const named = (env.GATE_SWEEP_LANES ?? '').split(',').map((lane) => lane.trim());
  const lanes = LANES.filter((lane) => named.includes(lane));
  if (mode === 'off' || lanes.length === 0 || (name === 'act' && mode !== 'active')) {
    stdout(`Nothing to do: Gate is ${mode}, and GATE_SWEEP_LANES turns on ${lanes.join(' and ') || 'no lane'}.\n`);
    return 0;
  }
  const root = repoRoot(import.meta.url), config = await loadConfig({ root });
  return COMMANDS[name]({ env, mode, lanes, rules, judge, root, config, appendFile, createClient, wait, client: createClient({ env }), repo: repoFromEnv(env),
    repoUrl: `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY}`, keeper: resolveActor('app:release', config), say: (line) => stdout(inert([line])) });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await run(process.argv[2], { env: process.env });
  } catch (error) {
    process.stderr.write(renderCrash(error, process.env));
    process.exitCode = 1;
  }
}
