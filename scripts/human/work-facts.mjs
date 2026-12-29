import { apiPath } from '../lib/github.mjs';

const REPO_PATH = '/repos/{owner}/{repo}';
const PASSING = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];
// A name outside this list, one that GitHub adds later included, counts as running: never as red or green.
const FINISHED = [...PASSING, 'FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE', 'ERROR'];
const OWNER_WAIT_LINE = 'WHAT: No current owner approval for ';
const CUT_SUMMARY = /^\d+ (?:more refusals are not listed|blocks did not fit here; the job logs have them)\.$/;
const UNREADABLE_STATUSES = [403, 404];
const MS_PER_HOUR = 3_600_000;

const OVERVIEW_QUERY = `query($owner: String!, $repo: String!, $pullCursor: String, $branchCursor: String) {
  repository(owner: $owner, name: $repo) {
    defaultBranchRef { name }
    sweep: object(expression: "HEAD:.github/workflows/gate-sweep.yml") { oid }
    pullRequests(states: OPEN, first: 50, after: $pullCursor) { pageInfo { hasNextPage endCursor } nodes {
      number title url isDraft body createdAt headRefName baseRefName headRefOid isCrossRepository isInMergeQueue
      author { login __typename } labels(first: 50) { nodes { name } }
      timelineItems(itemTypes: [READY_FOR_REVIEW_EVENT], last: 1) { nodes { ... on ReadyForReviewEvent { createdAt } } }
      comments(last: 100) { nodes { author { login __typename } createdAt } }
      reviews(last: 100, states: [APPROVED, CHANGES_REQUESTED, DISMISSED]) { nodes { state submittedAt author { login __typename } commit { oid } } } } }
    refs(refPrefix: "refs/heads/issue/", first: 100, after: $branchCursor) { pageInfo { hasNextPage endCursor }
      nodes { name target { ... on Commit { message committedDate } } } }
  }
}`;
const ISSUE_FIELDS = `comments(last: 100) { nodes { author { login __typename } createdAt lastEditedAt body } }
  timelineItems(itemTypes: [LABELED_EVENT, UNLABELED_EVENT], last: 100) { nodes { __typename
    ... on LabeledEvent { createdAt label { name } } ... on UnlabeledEvent { createdAt label { name } } } }`;
const PULL_FIELDS = `mergeable commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage }
  checkRunCountsByState { state count } statusContextCountsByState { state count }
  nodes { ... on CheckRun { databaseId name conclusion completedAt summary checkSuite { app { databaseId } } }
    ... on StatusContext { context state createdAt } } } } } } }`;

/** GraphQL names a bot without the suffix that REST and the config use. */
export const loginOf = (author) => (author?.__typename === 'Bot' ? `${author.login}[bot]` : author?.login ?? '');
export const newestOf = (times) => times.filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
export const hoursSince = (time, now) => (time ? Math.max(0, Math.floor((now.getTime() - Date.parse(time)) / MS_PER_HOUR)) : null);

export async function readOverview({ client, repoRef }) {
  const pulls = [];
  const branches = [];
  let cursors = {};
  for (;;) {
    const { repository } = await client.graphql(OVERVIEW_QUERY, { ...repoRef, ...cursors });
    const { pullRequests, refs } = repository;
    pulls.push(...pullRequests.nodes);
    branches.push(...refs.nodes);
    if (!pullRequests.pageInfo.hasNextPage && !refs.pageInfo.hasNextPage) {
      return { pulls, branches, defaultBranch: repository.defaultBranchRef.name, hasSweep: Boolean(repository.sweep) };
    }
    // A finished list has no new cursor; without the old one it would start over and repeat its items.
    cursors = {
      pullCursor: pullRequests.pageInfo.endCursor ?? cursors.pullCursor,
      branchCursor: refs.pageInfo.endCursor ?? cursors.branchCursor,
    };
  }
}

const issueRead = ({ number }) => `i${number}: issue(number: ${number}) { ${ISSUE_FIELDS} }`;
const branchRead = ({ number }) => `h${number}: pullRequests(headRefName: "issue/${number}", first: 100) { nodes { isCrossRepository } }`;
const pullRead = ({ number }) => `p${number}: pullRequest(number: ${number}) { ${PULL_FIELDS} }`;
const compareRead = ({ number, headRefName, baseRefName }) => `b${number}: ref(qualifiedName: ${JSON.stringify(`refs/heads/${baseRefName}`)}) `
  + `{ compare(headRef: ${JSON.stringify(headRefName)}) { behindBy } }`;

/** One query for everything that still matters; the answer is keyed by alias: i and h by issue, p and b by PR number. */
export async function readDetails({ client, repoRef }, { questions = [], branches = [], candidates = [] }) {
  const reads = [...[...questions, ...branches].map(issueRead), ...branches.map(branchRead), ...candidates.map(pullRead), ...candidates.map(compareRead)];
  if (reads.length === 0) return {};
  const query = `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) {\n${reads.join('\n')}\n} }`;
  return (await client.graphql(query, repoRef)).repository;
}

async function readRules(base, { client, repoRef }) {
  const rules = await client.paginate(apiPath(`${REPO_PATH}/rules/branches/{base}`, { ...repoRef, base }));
  const parameters = rules.filter(({ type }) => type === 'required_status_checks').map((rule) => rule.parameters);
  return {
    required: parameters.flatMap((entry) => entry.required_status_checks),
    isStrict: parameters.some((entry) => entry.strict_required_status_checks_policy),
  };
}

/** Reads the rules of each base branch once. */
export function rulesReader(source) {
  const rules = new Map();
  return (base) => {
    if (!rules.has(base)) rules.set(base, readRules(base, source));
    return rules.get(base);
  };
}

export async function lastPush({ headRefName }, { client, repoRef }) {
  const query = { ref: `refs/heads/${headRefName}`, per_page: 1 };
  return (await client.request('GET', apiPath(`${REPO_PATH}/activity`, repoRef), { query })).data[0]?.timestamp ?? null;
}

const resultTime = ({ completedAt, createdAt }) => completedAt ?? createdAt;
const outcomeOf = ({ conclusion, state }) => conclusion ?? state;

export function checksOf(number, details) {
  const contexts = details[`p${number}`].commits.nodes[0]?.commit.statusCheckRollup?.contexts;
  const results = contexts?.nodes ?? [];
  const counts = [...(contexts?.checkRunCountsByState ?? []), ...(contexts?.statusContextCountsByState ?? [])].filter(({ count }) => count > 0);
  return {
    results,
    isCut: contexts?.pageInfo.hasNextPage ?? false,
    // The counts also cover results past the first 100, but leave out a run that is only requested.
    isRunning: [...counts, ...results].some((entry) => !FINISHED.includes(outcomeOf(entry))),
    newestAt: newestOf(results.map(resultTime)),
  };
}

const newestBy = (results, valueOf) => results.toSorted((a, b) => valueOf(a) - valueOf(b)).at(-1);

async function checkRunsOf(name, sha, { client, repoRef }) {
  const { data } = await client.request('GET', apiPath(`${REPO_PATH}/commits/{sha}/check-runs`, { ...repoRef, sha }),
    { query: { check_name: name, per_page: 100 }, okStatuses: UNREADABLE_STATUSES });
  return data.check_runs ?? [];
}

/** GraphQL hides a private App, so REST is asked, once per head and required name. @returns {Promise<Map<number, number>>} App by check run */
export async function hiddenApps({ number, headRefOid }, details, { required, ...source }) {
  const { results } = checksOf(number, details);
  const isHidden = ({ context, integration_id: app }) => app && results.some((check) => check.name === context && !check.checkSuite.app);
  const names = new Set(required.filter(isHidden).map(({ context }) => context));
  const runs = await Promise.all([...names].map((name) => checkRunsOf(name, headRefOid, source)));
  return new Map(runs.flat().filter(({ app }) => app).map(({ id, app }) => [id, app.id]));
}

const appOf = (check, apps) => check.checkSuite.app?.databaseId ?? apps.get(check.databaseId);

/** A run that nobody names an App for, newer than every run of the required App, proves nothing in either direction. */
function isUnread({ context, integration_id: app }, result, { results, apps }) {
  return Boolean(app) && results.some((check) => check.name === context && !appOf(check, apps) && !(check.databaseId < result?.databaseId));
}

function newestResult({ context, integration_id: app }, { results, apps }) {
  const runs = results.filter((check) => check.name === context && (!app || appOf(check, apps) === app));
  const run = newestBy(runs, ({ databaseId }) => databaseId);
  if (app) return run;
  const statuses = results.filter((check) => check.context === context);
  return newestBy([...statuses, run].filter(Boolean), (check) => Date.parse(resultTime(check)));
}

// Gate fails a PR that only lacks the owner's approval; its summary is the one place that says so.
function waitsForOwner(result) {
  const lines = String(result?.summary ?? '').split(/\r?\n/);
  const refusals = lines.filter((line) => line.startsWith('WHAT: '));
  const isCut = lines.some((line) => CUT_SUMMARY.test(line));
  return refusals.length > 0 && !isCut && refusals.every((line) => line.startsWith(OWNER_WAIT_LINE));
}

/**
 * A PR that only waits for the owner has no problems and is not green either.
 * @returns {{ problems: string[], unread: string[], needsSync: boolean, isGreen: boolean }|null} null when it cannot tell whether a required check passed
 */
export function judge(number, details, { required, isStrict, apps = new Map() }) {
  const { results, isCut, isRunning } = checksOf(number, details);
  // A running check may still report, and past the first 100 there may be a newer result of any required check.
  if (isCut || isRunning) return null;
  const judged = required.map((entry) => ({ entry, name: entry.context, result: newestResult(entry, { results, apps }) }));
  const [unnamed, named] = [true, false].map((wanted) => judged.filter(({ entry, result }) => isUnread(entry, result, { results, apps }) === wanted));
  const unmet = named.filter(({ result }) => !result || !PASSING.includes(outcomeOf(result)));
  // A commit status does not say which App posted it, so it neither meets nor fails a rule that names one.
  if (unmet.some(({ name, result }) => !result && results.some(({ context }) => context === name))) return null;
  const failed = [...new Set(unmet.filter(({ result }) => !waitsForOwner(result)).map(({ name }) => name))];
  const outdated = [
    ...(details[`p${number}`].mergeable === 'CONFLICTING' ? ['conflicted'] : []),
    ...(isStrict && details[`b${number}`]?.compare?.behindBy > 0 ? ['behind'] : []),
  ];
  const problems = [...(failed.length > 0 ? [`failed checks: ${failed.join(', ')}`] : []), ...outdated];
  const unread = unnamed.length > 0 ? [`could not read who posted: ${unnamed.map(({ name }) => name).join(', ')}`] : [];
  return { problems, unread, needsSync: outdated.length > 0, isGreen: unmet.length + unread.length + problems.length === 0 };
}
