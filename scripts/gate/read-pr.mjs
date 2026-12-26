// Every fact about one pull request that Gate reads from GitHub. A fact that cannot be read stays undefined and is named in unread.
import { commitsInView, readArrivals } from '../lib/approval-view.mjs';
import { apiPath } from '../lib/github.mjs';
import { parseFooter } from '../lib/issue-model.mjs';
import { isList, isNullOr, isSha, isText, isTime } from './facts.mjs';

const REPO_PATH = '/repos/{owner}/{repo}';
const PULL_REQUEST_EVENT = 'pull_request';
const CONTENT_STATUSES = ['changed', 'renamed', 'copied'];
const MAX_COMPARED_FILES = 100;
const BASE_CHANGE_EVENTS = ['base_ref_changed', 'automatic_base_change_succeeded', 'base_ref_force_pushed'];
const MERGE_GROUP_BRANCH = /^gh-readonly-queue\/(\S+)\/pr-([1-9]\d{0,14})-[0-9a-f]{40}$/;
// Wider than parseFooter on purpose: a footer that is hidden or misspelt must not count as no footer.
const FOOTER_LOOKALIKE = /^[^\p{L}\p{N}]*agent[^\p{L}\p{N}]*:|\bagent\b.*·\s*session\b/iu;

const isString = (value) => typeof value === 'string';
const isId = (value) => Number.isSafeInteger(value) && value > 0;
const isEvent = (item) => isString(item?.event);
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isListedPull = (pull) => isId(pull?.number) && isSha(pull.head?.sha);
// The branch and repository of a run are null once they are deleted.
const isWorkflowRun = (run) => isId(run?.id) && isString(run.event) && isSha(run.head_sha) && isTime(run.created_at)
  && isNullOr(run.head_branch, isString) && isNullOr(run.head_repository, (repository) => isString(repository?.full_name));
const isJob = (job) => [job?.name, job?.status].every(isText) && isNullOr(job.conclusion, isText) && isNullOr(job.html_url, isText);
const isFile = (file) => isText(file?.filename) && isText(file.status) && isCount(file.additions) && isCount(file.deletions)
  && isNullOr(file.patch ?? null, isString) && isNullOr(file.previous_filename ?? null, isText);
// Only a pending review has no submission time; user is null for a removed account.
const isReview = (review) => isText(review?.state) && isNullOr(review.user, (user) => isText(user?.login))
  && isNullOr(review.commit_id, isSha) && isNullOr(review.body, isString)
  && (isTime(review.submitted_at) || (review.state === 'PENDING' && (review.submitted_at ?? null) === null));

async function readList(client, path, { isItem, ...options }) {
  const items = await client.paginate(path, options);
  if (!isList(items, isItem)) throw new Error(`GET ${path}: GitHub returned a malformed item`);
  return items;
}

function pullPath(template, repo, pull) {
  if (!isId(pull.number)) throw new Error('the number of the PR is unreadable');
  return apiPath(`${REPO_PATH}/${template}`, { ...repo, number: pull.number });
}

export async function readOpenPulls(client, repo) {
  const pulls = await readList(client, apiPath(`${REPO_PATH}/pulls`, repo), { isItem: isListedPull, query: { state: 'open' } });
  // A PR opened between two pages pushes another onto both, which would read as two PRs on one head.
  return [...new Map(pulls.map((pull) => [pull.number, pull])).values()];
}

export function pullsAtHead(openPulls, headSha) {
  return openPulls.filter((pull) => pull.head.sha === headSha);
}

export function mergeGroupPull(headBranch) {
  const match = isString(headBranch) ? MERGE_GROUP_BRANCH.exec(headBranch) : null;
  return match ? { base: match[1], number: Number(match[2]) } : null;
}

export function footerState(body) {
  if (!isNullOr(body, isString)) return { footer: 'unreadable', session: null };
  const footer = parseFooter(body);
  if (footer) return { footer: 'ok', session: footer.session };
  const looksLikeFooter = (body ?? '').replaceAll('\0', '').split(/\r\n?|\n/).some((line) => FOOTER_LOOKALIKE.test(line));
  return { footer: looksLikeFooter ? 'unreadable' : 'none', session: null };
}

export function newestBaseChange(timeline) {
  if (!isList(timeline, isEvent)) return undefined;
  const times = timeline.filter((item) => BASE_CHANGE_EVENTS.includes(item.event)).map((item) => item.created_at);
  if (!times.every(isTime)) return undefined;
  return times.reduce((newest, time) => (newest === null || Date.parse(time) > Date.parse(newest) ? time : newest), null);
}

async function readReviews(client, repo, pull) {
  return (await readList(client, pullPath('pulls/{number}/reviews', repo, pull), { isItem: isReview })).map(({ user, state, commit_id: commitId, submitted_at: submittedAt, body }) => (
    { author: user?.login ?? null, state, commitId, submittedAt: submittedAt ?? null, body: body ?? '' }));
}

async function readBaseChange(client, repo, pull) {
  // GitHub documents some base changes as issue events only, so both lists are read.
  const lists = await Promise.all(['timeline', 'events'].map((list) => readList(client, pullPath(`issues/{number}/${list}`, repo, pull), { isItem: isEvent })));
  const changedAt = newestBaseChange(lists.flat());
  if (changedAt === undefined) throw new Error('a base change event has no readable time');
  return changedAt;
}

async function readJobs(client, repo, run) {
  const path = apiPath(`${REPO_PATH}/actions/runs/{id}/jobs`, { ...repo, id: run.id });
  const jobs = await readList(client, path, { isItem: isJob, itemsKey: 'jobs' });
  // The run's creation time stands for each job: a rerun gives a job a new start but tests the same base.
  return jobs.map(({ name, status, conclusion, html_url: url }) => (
    { name, headSha: run.head_sha, event: run.event, status, conclusion, url, startedAt: run.created_at }));
}

function headOf(pull) {
  const { sha, ref, repo } = pull.head ?? {};
  if (!isSha(sha) || ![ref, repo?.full_name, repo?.owner?.login].every(isText)) throw new Error('the head of the PR is unreadable');
  return { sha, ref, repository: repo.full_name, owner: repo.owner.login };
}

// A second PR from the branch can pass against an easier base. Once closed its head says nothing: the branch can move and return.
async function readOtherCloseTime(client, repo, pull) {
  const head = headOf(pull);
  const query = { head: `${head.owner}:${head.ref}`, state: 'closed' };
  const isClosed = (other) => isId(other?.number) && isTime(other.closed_at);
  const closed = await readList(client, apiPath(`${REPO_PATH}/pulls`, repo), { isItem: isClosed, query });
  return Math.max(...closed.filter((other) => other.number !== pull.number).map((other) => Date.parse(other.closed_at)));
}

async function readRuns(client, repo, pull) {
  const head = headOf(pull);
  if (!isTime(pull.created_at)) throw new Error('the creation time of the PR is unreadable');
  const query = { head_sha: head.sha, event: PULL_REQUEST_EVENT };
  const runs = await readList(client, apiPath(`${REPO_PATH}/actions/runs`, repo), { isItem: isWorkflowRun, itemsKey: 'workflow_runs', query });
  const otherClosedAt = await readOtherCloseTime(client, repo, pull);
  // A run from before the PR was opened tested this head against the base of another PR.
  const isOwn = (run) => run.event === PULL_REQUEST_EVENT && run.head_sha === head.sha && run.head_branch === head.ref
    && run.head_repository?.full_name === head.repository
    && Date.parse(run.created_at) >= Date.parse(pull.created_at) && Date.parse(run.created_at) > otherClosedAt;
  return (await Promise.all(runs.filter(isOwn).map((run) => readJobs(client, repo, run)))).flat();
}

async function readMergeBase(client, repo, pull) {
  const [base, head] = [pull.base?.sha, pull.head?.sha];
  if (![base, head].every(isSha)) throw new Error('the base or head of the PR is unreadable');
  const path = apiPath(`${REPO_PATH}/compare/{base}...{head}`, { ...repo, base, head });
  const sha = (await client.request('GET', path)).data?.merge_base_commit?.sha;
  if (!isSha(sha)) throw new Error(`GET ${path}: GitHub returned no merge base`);
  return sha;
}

async function hasSameBlob(client, repo, { file, mergeBase }) {
  const baseName = file.status === 'changed' ? file.filename : file.previous_filename;
  if (!baseName || !isSha(file.sha)) throw new Error('the previous name or head blob ID of a changed file is unreadable');
  const path = `${apiPath(`${REPO_PATH}/contents`, repo)}/${baseName.split('/').map(encodeURIComponent).join('/')}`;
  const { data } = await client.request('GET', path, { query: { ref: await mergeBase() } });
  if (!isSha(data?.sha)) throw new Error(`GET ${path}: GitHub returned no blob ID`);
  return data.sha === file.sha;
}

const hasNoShownChange = (file) => CONTENT_STATUSES.includes(file.status) && (file.patch ?? null) === null && file.additions === 0 && file.deletions === 0;

// One entry for all of them: a large rename must not give thousands of lines.
function uncomparedEntries(candidateCount, failures) {
  const overLimit = Math.max(candidateCount - MAX_COMPARED_FILES, 0);
  if (overLimit + failures.length === 0) return [];
  const counts = `${overLimit + failures.length} files were not compared: ${failures.length} failed, ${overLimit} over the limit of ${MAX_COMPARED_FILES}`;
  return [{ fact: 'contentUnchanged', message: failures.length > 0 ? `${counts}; first failure: ${failures[0]}` : counts }];
}

async function compareContents(client, repo, { pull, listed }) {
  let reading;
  const mergeBase = () => (reading ??= readMergeBase(client, repo, pull));
  const candidates = listed.filter(hasNoShownChange);
  const [unchanged, failures] = [new Set(), []];
  // One at a time: a large rename would otherwise send its reads all at once.
  for (const file of candidates.slice(0, MAX_COMPARED_FILES)) {
    const compared = await attempt('contentUnchanged', () => hasSameBlob(client, repo, { file, mergeBase }));
    if ('message' in compared) failures.push(compared.message);
    if (compared.value) unchanged.add(file);
  }
  const files = listed.map((file) => ({
    filename: file.filename, previousFilename: file.previous_filename ?? null, status: file.status,
    additions: file.additions, deletions: file.deletions, patch: file.patch ?? null, contentUnchanged: unchanged.has(file),
  }));
  return { files, unread: uncomparedEntries(candidates.length, failures) };
}

// changedFiles is GitHub's own count, so that a list GitHub cut short can be seen.
async function readFiles(client, repo, pull) {
  if (!isCount(pull.changed_files)) throw new Error('changed_files of the PR is unreadable');
  const listed = await readList(client, pullPath('pulls/{number}/files', repo, pull), { isItem: isFile });
  return { ...await compareContents(client, repo, { pull, listed }), changedFiles: pull.changed_files };
}

// The head repository holds the branch: a branch of the same name elsewhere says nothing about this PR.
function readHeadArrivals(client, pull) {
  const head = headOf(pull);
  const [owner, repo] = head.repository.split('/');
  return readArrivals(client, { owner, repo }, { branch: head.ref, headSha: head.sha });
}

// Only an approval needs the activity, so a PR without one does not depend on it.
async function addViews(client, pull, reviews) {
  const isApproval = (review) => review.state === 'APPROVED';
  const read = reviews?.some(isApproval) ? await attempt('reviewActivity', () => readHeadArrivals(client, pull)) : {};
  const viewOf = (review) => (isApproval(review) && read.value ? commitsInView(review, read.value) : null);
  return { reviews: reviews?.map((review) => ({ ...review, givenFor: viewOf(review) })), unread: 'message' in read ? [read] : [] };
}

const READS = { reviews: readReviews, baseChangedAt: readBaseChange, runs: readRuns, files: readFiles };

async function attempt(fact, read) {
  try {
    return { fact, value: await read() };
  } catch (error) {
    return { fact, message: error.message };
  }
}

export async function readPullEvidence(client, repo, pull) {
  const outcomes = await Promise.all(Object.entries(READS).map(([fact, read]) => attempt(fact, () => read(client, repo, pull))));
  const { files: evidence = {}, ...facts } = Object.fromEntries(outcomes.map(({ fact, value }) => [fact, value]));
  const viewed = await addViews(client, pull, facts.reviews);
  return {
    ...facts, reviews: viewed.reviews, files: evidence.files, changedFiles: evidence.changedFiles, ...footerState(pull.body),
    unread: [...outcomes.filter((outcome) => 'message' in outcome), ...viewed.unread, ...(evidence.unread ?? [])],
  };
}
