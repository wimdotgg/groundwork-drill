// The Epic facts Gate judges. A fact that cannot be read stays null and is named, so it never looks empty.
import { loadEpicPlan } from '../lib/epic-plan.mjs';
import { apiPath } from '../lib/github.mjs';
import { sameLogin } from '../lib/trust.mjs';
import { isList, isNullOr, isText } from './facts.mjs';

const REPO_PATH = '/repos/{owner}/{repo}';
const ISSUE_STATES = ['open', 'closed'];

const isNumber = (value) => Number.isInteger(value) && value > 0;
const isCount = (value) => Number.isInteger(value) && value >= 0;
// A fork picks its branch name, so any text passes. A deleted fork has head.repo null, never this repository.
const isPull = (pull) => isNumber(pull?.number) && typeof pull.head?.ref === 'string' && isText(pull.base?.ref)
  && isNullOr(pull.head.repo, (headRepo) => isText(headRepo?.full_name));

function isIssueUrl(url, { owner, repo }, number) {
  if (typeof url !== 'string' || !url.startsWith('https://') || !URL.canParse(url)) return false;
  return new URL(url).pathname.toLowerCase() === `/${owner}/${repo}/issues/${number}`.toLowerCase();
}

// The URL check also refuses a PR with this number and a redirect to a transferred issue.
async function requestIssue(client, repo, number) {
  const { data } = await client.request('GET', apiPath(`${REPO_PATH}/issues/{number}`, { ...repo, number }));
  if (data?.number !== number || !ISSUE_STATES.includes(data.state) || !isIssueUrl(data.html_url, repo, number)) {
    throw new Error(`issue #${number} is malformed or not an issue of this repository`);
  }
  return data;
}

function readBody({ body }) {
  if (body !== null && typeof body !== 'string') throw new Error('the Epic body is not text');
  return body ?? '';
}

function requirePulls(pulls) {
  if (!isList(pulls, isPull)) throw new Error('the PR list is malformed or was not read');
  return pulls;
}

const isPair = (pull, { owner, repo }, [ref, base]) => sameLogin(pull.head.repo?.full_name, `${owner}/${repo}`)
  && pull.head.ref === ref && pull.base.ref === base;

// The branch name alone proves nothing: a PR into any other base lands or plans nothing.
function openPairPrs(openPulls, repo, epic) {
  const pairs = [[`epic/${epic}`, 'main'], [`plan/${epic}`, `epic/${epic}`]];
  return requirePulls(openPulls)
    .filter((pull) => pairs.some((pair) => isPair(pull, repo, pair)))
    .map((pull) => pull.number);
}

async function readEpicPlan(client, repo, { epic, config }) {
  const { approved, openPlanPr, sequence } = await loadEpicPlan(client, repo, epic, { config });
  if (typeof approved !== 'boolean' || !isNullOr(openPlanPr, isNumber) || !isList(sequence, isNumber)) throw new Error('the approved plan has a value of the wrong type');
  return { epic, approved, openPlanPr, sequence };
}

export async function readEpicFacts(client, repo, { epic, config, openPulls }) {
  const unread = [];
  const attempt = async (fact, read) => {
    try {
      return await read();
    } catch (error) {
      unread.push({ fact, message: error.message });
      return null;
    }
  };
  const issueRead = requestIssue(client, repo, epic);
  const epicState = await attempt('epicState', async () => (await issueRead).state);
  const epicBody = await attempt('epicBody', async () => readBody(await issueRead));
  const openEpicPrs = await attempt('openEpicPrs', () => openPairPrs(openPulls, repo, epic));
  const epicPlan = config.legacyEpics.includes(epic) ? null
    : await attempt('epicPlan', () => readEpicPlan(client, repo, { epic, config }));
  return { epicState, epicBody, epicPlan, openEpicPrs, unread };
}

// The messages name only the parent, so no text of an unchecked item reaches the log.
function toDescendant(issue, { repo, origin }, parentNumber) {
  const subIssueCount = issue?.sub_issues_summary?.total;
  const readable = isNumber(issue?.number) && typeof issue.title === 'string' && ISSUE_STATES.includes(issue.state)
    && isNullOr(issue.state_reason, isText) && isCount(subIssueCount) && isIssueUrl(issue.html_url, repo, issue.number)
    && issue.html_url.startsWith(`${origin}/`);
  if (!readable) throw new Error(`a sub-issue of #${parentNumber} is malformed or belongs to another repository`);
  const { number, title, html_url: url, state, state_reason: stateReason } = issue;
  return { number, title, url, state, stateReason, subIssueCount };
}

async function collectBelow(walk, parent) {
  if (parent.subIssueCount === 0) return;
  const { client, repo, seen, descendants } = walk;
  const listed = await client.paginate(apiPath(`${REPO_PATH}/issues/{number}/sub_issues`, { ...repo, number: parent.number }));
  if (listed.length !== parent.subIssueCount) throw new Error(`#${parent.number} lists ${listed.length} of ${parent.subIssueCount} sub-issues`);
  for (const item of listed) {
    const issue = toDescendant(item, walk, parent.number);
    if (seen.has(issue.number)) throw new Error(`#${issue.number} appears twice below the Epic`);
    seen.add(issue.number);
    descendants.push(issue);
    await collectBelow(walk, issue);
  }
}

export async function readDescendants(client, repo, epic) {
  const walk = { client, repo, seen: new Set([epic]), descendants: [] };
  try {
    const { html_url: url, sub_issues_summary: summary } = await requestIssue(client, repo, epic);
    if (!isCount(summary?.total)) throw new Error(`the sub-issue count of #${epic} could not be read`);
    // The module knows no server address, so the Epic's own link says where every issue below it has to be.
    await collectBelow({ ...walk, origin: new URL(url).origin }, { number: epic, subIssueCount: summary.total });
    return { descendants: walk.descendants, readError: null };
  } catch (error) {
    return { descendants: walk.descendants, readError: error.message };
  }
}
