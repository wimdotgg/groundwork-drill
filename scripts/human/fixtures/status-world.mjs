import { fileURLToPath } from 'node:url';
import { evaluateApprovals } from '../../gate/approvals.mjs';
import { renderFailure } from '../../gate/guidance.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { createFixtureClient } from '../../lib/github.mjs';

export const config = await loadConfig({ root: fileURLToPath(new URL('../../lib/fixtures/config-root/', import.meta.url)) });
export const repoRef = { owner: 'wimdotgg', repo: 'groundwork' };
export const BASE = '/repos/wimdotgg/groundwork';
export const HTML = 'https://github.com/wimdotgg/groundwork';
export const NOW = new Date('2026-02-01T12:00:00Z');
export const AGENT = { login: 'wimdotgg-agent', __typename: 'Bot' };
const OWNER = { login: 'wianvdm', __typename: 'User' };
export const RELEASED = '<!-- groundwork:released -->';
export const FLAG = { name: 'needs-decision' };

export const ago = (hours, minutes = 0) => new Date(NOW.getTime() - (hours * 60 + minutes) * 60_000).toISOString();
export const ok = (data) => ({ status: 200, data });
export const nodes = (...items) => ({ nodes: items });
export const page = (items, endCursor = null) => ({ pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes: items });

export const comment = (hours, body = 'x', author = OWNER) => ({ author, createdAt: ago(hours), body });
export const issue = (number, extra = {}) => ({
  number, title: `issue ${number}`, html_url: `${HTML}/issues/${number}`, labels: [], user: { login: OWNER.login }, created_at: ago(200), ...extra,
});
export const pull = (number, head, extra = {}) => ({
  number, title: `pull ${number}`, url: `${HTML}/pull/${number}`, isDraft: false, body: `x\n\n---\nAgent: opus/claude-code · session s${number}\n`,
  createdAt: ago(100), headRefName: head, baseRefName: 'main', headRefOid: String(number).padStart(40, '0'), isCrossRepository: false, isInMergeQueue: false,
  author: AGENT, labels: nodes(), timelineItems: nodes(), comments: nodes(), reviews: nodes(), ...extra,
});
export const draft = (number, head, extra = {}) => pull(number, head, { isDraft: true, ...extra });
export const headOf = (number) => pull(number).headRefOid;
export const review = (state, hours, oid = headOf(19)) => ({ state, submittedAt: ago(hours), author: OWNER, commit: { oid } });
export const landing = (...reviews) => pull(19, 'epic/9', { reviews: nodes(...reviews) });
export const branch = (number, hours, message = `chore(claim): #${number} [session b${number}]`) => (
  { name: `issue/${number}`, target: { message, committedDate: ago(hours) } });
export const check = (conclusion, extra = {}) => ({
  __typename: 'CheckRun', databaseId: 1, name: 'Check', status: 'COMPLETED', conclusion, completedAt: ago(90), summary: '',
  checkSuite: { app: { databaseId: 7 } }, ...extra,
});
const sweepRunsBy = (event) => `GET ${BASE}/actions/workflows/gate-sweep.yml/runs?branch=main&event=${event}&per_page=100`;
export const SWEEP_RUNS = sweepRunsBy('schedule');
export const SWEEPS_BY_HAND = sweepRunsBy('workflow_dispatch');
export const sweepRun = (hours, conclusion, status = 'completed') => ({ created_at: ago(hours), status, conclusion, html_url: `${HTML}/actions/runs/1` });
const isRun = (result) => result.__typename === 'CheckRun';
const runStatesOf = (checks) => checks.filter(isRun).map(({ status, conclusion }) => (status === 'COMPLETED' ? conclusion : status));
const countsOf = (states) => states.map((state) => ({ state, count: 1 }));
/** With an `endCursor` the list is cut; `runStates` then also counts the check runs that are not in `checks`. */
export const checked = (checks, { mergeable = 'MERGEABLE', endCursor, runStates = runStatesOf(checks) } = {}) => {
  const statusContextCountsByState = countsOf(checks.filter((result) => !isRun(result)).map(({ state }) => state));
  const contexts = { ...page(checks, endCursor), checkRunCountsByState: countsOf(runStates), statusContextCountsByState };
  return { mergeable, commits: nodes({ commit: { statusCheckRollup: { contexts } } }) };
};
export const behind = { compare: { behindBy: 2 } };
export const question = (comments, ...events) => ({ comments: nodes(...comments), timelineItems: nodes(...events) });
const DETAIL_DEFAULTS = { p: checked([check('SUCCESS')]), b: { compare: { behindBy: 0 } }, i: question([]), h: nodes() };

const needed = [{ kind: 'protected', item: 'AGENTS.md' }, { kind: 'size', item: 'size' }];
/** Rendered by Gate itself, so a changed text breaks the tests that read it. */
export const OWNER_WAIT = evaluateApprovals({
  needed, prUrl: `${HTML}/pull/13`, headSha: 'a'.repeat(40), pr: { author: `${AGENT.login}[bot]` }, reviews: [],
  owner: OWNER.login, agent: `${AGENT.login}[bot]`, cleanBaseUpdateFrom: [], baseChangedAt: null,
}).failures.map(renderFailure).join('\n\n');

export const RULES = ok([{ type: 'deletion' }, { type: 'required_status_checks', parameters: {
  strict_required_status_checks_policy: true, required_status_checks: [{ context: 'Check', integration_id: 7 }] } }]);
/** GraphQL names no App for a check of a private one; REST does. */
export const hiddenCheck = (conclusion, extra = {}) => check(conclusion, { checkSuite: { app: null }, ...extra });
export const checkRunsOf = (number) => `GET ${BASE}/commits/${headOf(number)}/check-runs?check_name=Check&per_page=100`;
export const postedBy = (...apps) => ok({ check_runs: apps.map((id, index) => ({ id: index + 1, app: id ? { id } : null })) });
export const activityOf = (head) => `GET ${BASE}/activity?per_page=1&ref=${encodeURIComponent(`refs/heads/${head}`)}`;

/** `details` overrides one alias of the detail query (p13, b13, i10, h12); `routes` one REST route. */
export function fixture({ issues = [], pulls = [], branches = [], details = {}, routes = {}, sweep = null } = {}) {
  const calls = [];
  const queries = [];
  const client = createFixtureClient({
    [`GET ${BASE}/issues?per_page=100&state=open`]: ok(issues),
    [`GET ${BASE}/contents/.github%2Fgroundwork%2Fadoption.json`]: { status: 404, data: {} },
    [`GET ${BASE}/pulls?per_page=100&state=open`]: ok([]),
    [`GET ${BASE}/actions/runs?per_page=100&status=waiting`]: ok({ workflow_runs: [] }),
    [`GET ${BASE}/git/matching-refs/heads/issue/?per_page=100`]: ok([]),
    [SWEEPS_BY_HAND]: ok({ workflow_runs: [] }),
    [`GET ${BASE}/rules/branches/main?per_page=100`]: RULES,
    [`GET ${BASE}/rules/branches/epic%2F9?per_page=100`]: RULES,
    ...Object.fromEntries(pulls.map(({ headRefName }) => [activityOf(headRefName), ok([{ timestamp: ago(80) }])])), ...routes,
  }, { onCall: (call) => calls.push(call) });
  const overview = { defaultBranchRef: { name: 'main' }, sweep, pullRequests: page(pulls), refs: page(branches) };
  const graphql = async (query) => {
    queries.push(query);
    if (query.includes('defaultBranchRef')) return { repository: overview };
    const aliases = [...query.matchAll(/^([pbih]\d+):/gm)].map((match) => match[1]);
    return { repository: Object.fromEntries(aliases.map((alias) => [alias, details[alias] ?? DETAIL_DEFAULTS[alias[0]]])) };
  };
  return { client: { ...client, graphql }, calls, queries };
}

/** One item of each dead-work kind, given out of order. */
export const everyKind = () => ({
  issues: [issue(9), issue(11), issue(12), issue(13), issue(14)],
  pulls: [
    landing(review('APPROVED', 30)), pull(114, 'issue/14', { baseRefName: 'epic/9' }), pull(113, 'issue/13'),
    draft(111, 'issue/11', { comments: nodes(comment(50, 'x', AGENT)) }),
  ],
  branches: [branch(12, 40)],
  details: { p113: checked([check('SUCCESS'), check('FAILURE', { databaseId: 2 })], { mergeable: 'CONFLICTING' }), b113: behind, p114: checked([hiddenCheck('SUCCESS')]) },
  routes: { [checkRunsOf(114)]: postedBy(7) },
});
