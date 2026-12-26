// Which commits an owner approval covers. GitHub moves the commit_id of an approval with a push, so the branch activity decides.
import { apiPath } from './github.mjs';

const ACTIVITY_PATH = '/repos/{owner}/{repo}/activity';
// Guards against a page that still shows an older commit when the owner submits; the ruleset dismisses stale approvals as well.
// Longer would make the owner approve twice after approving soon after an ordinary push, once main moves.
const PAGE_AGE_MS = 15 * 60 * 1000;
// Reviews and the activity take their times from different services, so within a minute their order is not certain.
const CLOCK_MARGIN_MS = 60 * 1000;
// The one activity type that puts no commit on a branch. A type that is not known here counts as an arrival.
const DELETION_TYPE = 'branch_deletion';
const COMMIT_SHA = /^[0-9a-f]{40}$/i;

const isSha = (value) => typeof value === 'string' && COMMIT_SHA.test(value);
// Array.from turns a hole into undefined, which every alone would pass over.
const isShaList = (value) => Array.isArray(value) && Array.from(value).every(isSha);
// A deletion has forty zeros as its after, so it passes too.
const isActivity = (entry) => isSha(entry?.after) && Number.isFinite(Date.parse(entry.timestamp));

export async function readActivity(client, repository, branch) {
  const path = apiPath(ACTIVITY_PATH, repository);
  const entries = await client.paginate(path, { query: { ref: `refs/heads/${branch}` } });
  if (!Array.isArray(entries) || !entries.every(isActivity)) throw new Error(`GET ${path}: GitHub returned a malformed item`);
  return entries;
}

/** Every arrival of a commit on the branch. The repository is the one that holds the branch, which for a fork is the fork. */
export async function readArrivals(client, repository, { branch, headSha }) {
  const entries = await readActivity(client, repository, branch);
  const arrivals = entries.filter((entry) => entry.activity_type !== DELETION_TYPE)
    .map(({ after, timestamp }) => ({ after, time: Date.parse(timestamp) }));
  const newest = Math.max(...arrivals.map((arrival) => arrival.time));
  // A listing that lags could miss the push that put an unseen commit on the branch.
  const endsAtHead = arrivals.length > 0 && arrivals.every((arrival) => arrival.time < newest || arrival.after === headSha);
  if (!endsAtHead) throw new Error('the newest arrival in the branch activity is not the head of the PR');
  return arrivals;
}

/**
 * The commits the owner can have had in view when approving, or null when the activity does not tell.
 * GitHub moves the commit_id of an approval to a later push, so it is trusted only for a commit that did not arrive later.
 */
export function commitsInView({ commitId, submittedAt }, arrivals) {
  const submitted = Date.parse(submittedAt);
  const earlier = arrivals.filter((arrival) => arrival.time <= submitted + CLOCK_MARGIN_MS);
  const wasOnBranch = earlier.some((arrival) => arrival.after === commitId);
  const arrivedLater = arrivals.some((arrival) => arrival.after === commitId && arrival.time >= submitted - CLOCK_MARGIN_MS);
  if (!arrivedLater) return wasOnBranch ? [commitId] : null;
  if (!arrivals.some((arrival) => arrival.time < submitted - CLOCK_MARGIN_MS)) return null;
  const start = submitted - PAGE_AGE_MS;
  const replacedAt = Math.max(...earlier.filter((arrival) => arrival.time < start).map((arrival) => arrival.time));
  const inView = earlier.filter((arrival) => arrival.time >= start || arrival.time === replacedAt).map((arrival) => arrival.after);
  return [...new Set([...inView, ...(wasOnBranch ? [commitId] : [])])];
}

/**
 * What keeps the commits in view from covering the head, or null when they do.
 * @returns {{ problem: 'unread'|'uncomputed'|'unkept', sha?: string }|null}
 */
export function viewGap(givenFor, { headSha, cleanBaseUpdateFrom }) {
  if (!isShaList(givenFor) || givenFor.length === 0) return { problem: 'unread' };
  const earlier = givenFor.filter((sha) => sha !== headSha);
  if (earlier.length === 0) return null;
  if (!isShaList(cleanBaseUpdateFrom)) return { problem: 'uncomputed', sha: earlier[0] };
  const unkept = earlier.find((sha) => !cleanBaseUpdateFrom.includes(sha));
  return unkept === undefined ? null : { problem: 'unkept', sha: unkept };
}
