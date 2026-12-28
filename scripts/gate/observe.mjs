// Judges one PR for the sweep (spec 7.2): only a verdict that differs from the posted one goes on, and a missing result is refused.
import { isDeepStrictEqual } from 'node:util';
import { apiPath } from '../lib/github.mjs';
import { isList, isNullOr, isText, isTime } from './facts.mjs';
import { readGateResult } from './gate-result.mjs';
import { RERUN_STEP, createFailure, quote, thenPushed } from './guidance.mjs';
import { UNREAD_WHY, judgePull, pullUrl } from './judge.mjs';
import { TITLES, textHash } from './post.mjs';

const REPO_PATH = '/repos/{owner}/{repo}';
const SIGNAL_PATH = '.github/workflows/gate-signal.yml';
const DEPENDABOT = 'dependabot[bot]';
const NOT_FOUND = 404;
const OTHER_MODE = { shadow: 'active', active: 'shadow' };
// The longest that judge (20 minutes) and post (10 minutes) of gate.yml may run.
const GRACE_MS = 30 * 60 * 1000;
const WRAPPER = 'node scripts/agent/token.mjs exec --';
const MISSING_WHY = 'A missing result is not permission to merge.';
// Comments are left out: Gate's own comment would start a judgement at every sweep.
const CHANGE_EVENTS = ['renamed', 'labeled', 'unlabeled', 'ready_for_review', 'convert_to_draft', 'base_ref_changed', 'automatic_base_change_succeeded',
  'base_ref_force_pushed', 'head_ref_force_pushed', 'reopened', 'reviewed', 'review_dismissed'];
const EDIT_QUERY = 'query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) '
  + '{ pullRequest(number: $number) { lastEditedAt } } }';

const missingWhat = (live) => `Commit ${live.head.sha} has no Gate result`;

const isEvent = (item) => isText(item?.event);
const isFile = (file) => isText(file?.filename);
const isRun = (run) => Number.isSafeInteger(run?.id) && [run.path, run.status, run.html_url].every(isText) && isNullOr(run.conclusion, isText)
  && isTime(run.updated_at);

async function readList({ client }, path, { isItem, ...options }) {
  const items = await client.paginate(path, options);
  if (!isList(items, isItem)) throw new Error(`GET ${path}: GitHub returned a malformed item`);
  return items;
}

const readHeadRuns = (context, live) => readList(context, apiPath(`${REPO_PATH}/actions/runs`, context.repo),
  { isItem: isRun, itemsKey: 'workflow_runs', query: { head_sha: live.head.sha, event: 'pull_request' } });

/** The newest change of the PR, in milliseconds: its judgement may still be on the way. */
async function readNewestChange(context, { live, runs }) {
  const { client, repo } = context;
  const variables = { ...repo, number: live.number };
  const timeline = await readList(context, apiPath(`${REPO_PATH}/issues/{number}/timeline`, variables), { isItem: isEvent });
  // A body edit is not in the timeline.
  const lastEditedAt = (await client.graphql(EDIT_QUERY, variables)).repository?.pullRequest?.lastEditedAt;
  const times = [live.created_at, ...(lastEditedAt === null ? [] : [lastEditedAt]),
    ...timeline.filter(({ event }) => CHANGE_EVENTS.includes(event)).map((item) => (item.event === 'reviewed' ? item.submitted_at : item.created_at)),
    ...runs.filter(({ status }) => status === 'completed').map((run) => run.updated_at)];
  if (!isList(times, isTime)) throw new Error('a change of the PR has no readable time');
  return Math.max(...times.map((time) => Date.parse(time)));
}

// GitHub works out mergeable after the first request for it, so the value from before the other reads can be null.
async function isConflicted({ client, repo }, live) {
  if (live.mergeable !== null) return live.mergeable === false;
  const { data } = await client.request('GET', apiPath(`${REPO_PATH}/pulls/{number}`, { ...repo, number: live.number }));
  return data?.mergeable === false;
}

async function touchesSignal(context, live) {
  const path = apiPath(`${REPO_PATH}/pulls/{number}/files`, { ...context.repo, number: live.number });
  const files = await readList(context, path, { isItem: isFile });
  return files.some((file) => [file.filename, file.previous_filename].includes(SIGNAL_PATH));
}

// GitHub runs the workflows of the merge commit and does not rebuild it when only the base moves.
async function isBeforeSignal({ client, repo }, { merge_commit_sha: ref }) {
  if (!ref) return false;
  const path = apiPath(`${REPO_PATH}/contents/{path}`, { ...repo, path: SIGNAL_PATH });
  return (await client.request('GET', path, { query: { ref }, okStatuses: [NOT_FOUND] })).status === NOT_FOUND;
}

async function causeWithoutSignal(context, live) {
  const missing = `${missingWhat(live)} and no run of the gate-signal workflow`;
  const base = quote(live.base.ref);
  if (await isConflicted(context, live)) {
    return { kind: 'signal-conflict', what: `${missing}: GitHub starts none for a PR with conflicts`,
      next: thenPushed(`Merge the base ${base} into the branch of this PR, resolve the conflicts and push it.`) };
  }
  if (await touchesSignal(context, live)) {
    return { kind: 'signal-removed', what: `${missing}: this PR removes or changes ${quote(SIGNAL_PATH)}`,
      next: thenPushed(`Restore ${quote(SIGNAL_PATH)} from the base ${base} and push it.`) };
  }
  if (await isBeforeSignal(context, live)) {
    const next = live.user?.login === DEPENDABOT ? thenPushed('Ask the owner to comment `@dependabot rebase` on this PR.') : `Run \`${WRAPPER} gh pr update-branch ${live.number}\`.`;
    return { kind: 'signal-outdated', what: `${missing}: the PR was opened before that workflow reached its base, so its merge commit starts none`, next };
  }
  const reopen = ['close', 'reopen'].map((command) => `${WRAPPER} gh pr ${command} ${live.number}`).join(' && ');
  return { kind: 'signal-lost', what: missing, next: `Run \`${reopen}\` to start a new event.`, mayStillCome: true };
}

function causeOfSignal(live, { id, conclusion, html_url: url }) {
  const missing = missingWhat(live);
  if (conclusion === 'action_required') {
    return { kind: 'signal-unapproved', what: `${missing}: gate-signal run ${id} waits for approval of the workflows of a fork`,
      next: `Ask the owner to open ${url}, read the workflow changes of this PR and approve the workflows to run.` };
  }
  return { kind: 'result-missing', what: `${missing}: gate-signal run ${id} completed, but its judgement crashed or never started`,
    next: `Run \`${WRAPPER} gh run rerun ${id}\`.`, mayStillCome: true };
}

async function observeMissing(context, live) {
  const runs = await readHeadRuns(context, live);
  // GitHub can add @ref to the path of a run.
  const signal = runs.filter((run) => run.path.split('@')[0] === SIGNAL_PATH).sort((a, b) => a.id - b.id).at(-1);
  if (signal && signal.status !== 'completed') return { none: `gate-signal run ${signal.id} has not completed` };
  const { mayStillCome, ...cause } = signal ? causeOfSignal(live, signal) : await causeWithoutSignal(context, live);
  if (mayStillCome && Date.now() - await readNewestChange(context, { live, runs }) < GRACE_MS) {
    return { none: 'there is no result yet, but the PR changed so recently that one can still come' };
  }
  return refusal(context, live, { ...cause, why: MISSING_WHY });
}

function refusal(context, live, problem) {
  const url = pullUrl(context, live.number);
  const pull = { number: live.number, url, headSha: live.head.sha, baseRef: live.base.ref, draft: live.draft, textHash: textHash(live) };
  return { pull, commentOn: [live.number], result: 'fail', failures: [createFailure({ ...problem, item: url })] };
}

// post.mjs writes each WHAT unchanged on a line of its own, and no other line starts like one.
const postedWhats = ({ summary }) => summary.split(/\r?\n/).filter((line) => line.startsWith('WHAT: '));

// Text that post.mjs cut or left out makes the two differ, so a doubt ends in a new post.
const saysTheSame = (posted, { result, failures }) => posted.title === TITLES[result]
  && isDeepStrictEqual(postedWhats(posted).sort(), failures.map(({ what }) => `WHAT: ${what}`).sort());

// Only a new post of a final result closes the unfinished checks beside it; until then they may block the PR.
const leavesUnfinished = (posted, { result }) => posted.hasUnfinished && result !== 'pending';

const unread = (what, error) => ({ kind: 'result-unread', what: `${what}: ${quote(error.message)}`, why: UNREAD_WHY, next: RERUN_STEP });

async function judgeMissing(context, live) {
  try {
    return await observeMissing(context, live);
  } catch (error) {
    // Still named as missing, so that the next sweep looks for the signal again and does not judge.
    return refusal(context, live, unread(`${missingWhat(live)}, and its cause could not be read`, error));
  }
}

/** A result under the name of the other mode also shows that signal and judge work: only the mode changed. */
async function readPosted(context, live) {
  const resultIn = (mode) => readGateResult(context, { headSha: live.head.sha, baseRef: live.base.ref, modes: [mode] });
  const posted = await resultIn(context.mode);
  const evidence = posted ?? await resultIn(OTHER_MODE[context.mode]);
  const isMissing = !evidence || postedWhats(evidence).some((line) => line.startsWith(`WHAT: ${missingWhat(live)}`));
  return { posted, isMissing };
}

/** Wraps the judge of one PR. It judges every time, because a deleted run leaves no trace of the change. */
export const judgeForSweep = (judge = judgePull) => async (context, subject, rules) => {
  const { live } = subject;
  let found;
  try {
    found = await readPosted(context, live);
  } catch (error) {
    return refusal(context, live, unread('The Gate state of this PR could not be read', error));
  }
  const { posted, isMissing } = found;
  const judgement = isMissing ? await judgeMissing(context, live) : await judge(context, subject, rules);
  if (judgement.none || !posted || leavesUnfinished(posted, judgement) || !saysTheSame(posted, judgement)) return judgement;
  return { none: `the posted result still says the same: ${posted.title}` };
};
