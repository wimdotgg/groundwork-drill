import { GitHubError, apiPath } from '../lib/github.mjs';
import { sameLogin } from '../lib/trust.mjs';
import { WRAPPER, arrange, asksQuestion, claimStep, deadWorkRows, isStale, resumeStep, surveyWork } from './dead-work.mjs';
import { collectInbox, itemFor, memoize, openIssueReader } from './inbox.mjs';
import { hoursSince, loginOf, newestOf, readDetails, readOverview } from './work-facts.mjs';

const SWEEP = 'gate-sweep.yml';
const UNREACHABLE = 'github-unreachable';
const MAX_ANSWER_LENGTH = 200;
const NOTHING_WAITS = 'nothing waits: no answered question, dead work or owner wait';
// In these sections the inbox detail already is the next step.
const STEP_IN_DETAIL = ['proposed-epics', 'orphaned-claims'];
const OWNER_STEPS = {
  'proposed-epics': 'read the Epic and its plan, then apply the accepted label',
  'needs-decision': 'answer the question in a comment on this item',
  'protected-pulls': 'review the changed files, then approve the current head',
  'release-pull': 'review the release notes, then approve and merge the release PR',
  'pending-approvals': 'open the run, then approve or reject the waiting deployment',
  'alert-issues': 'read the alert, have its cause fixed, then close the issue',
  'untrusted-reports': 'hand the report to an agent that runs the groundwork-triage skill',
};

// The first line the owner wrote, not one the owner quoted.
function answerText(body) {
  const line = body.split(/\r?\n/).find((text) => text.trim() !== '' && !text.trimStart().startsWith('>')) ?? '';
  return [...line.replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').trim()].slice(0, MAX_ANSWER_LENGTH).join('');
}

function newestLabelEvent(events, type) {
  return newestOf(events.filter((event) => event.__typename === type && asksQuestion([event.label])).map(({ createdAt }) => createdAt));
}

function answeredRow(issue, { details, pulls }, { config }) {
  const { number } = issue;
  const { comments, timelineItems } = details[`i${number}`];
  const askedAt = Date.parse(newestLabelEvent(timelineItems.nodes, 'LabeledEvent'));
  const removedAt = newestLabelEvent(timelineItems.nodes, 'UnlabeledEvent');
  const isAnswer = ({ author, createdAt }) => sameLogin(loginOf(author), config.accounts.owner) && Date.parse(createdAt) > askedAt;
  const answer = comments.nodes.filter(isAnswer).at(-1);
  const isLabelled = asksQuestion(issue.labels);
  if (isLabelled ? !answer : !removedAt) return null;
  const unlabel = isLabelled ? `${WRAPPER} gh issue edit ${number} --remove-label needs-decision && ` : '';
  return {
    number, since: answer?.createdAt ?? removedAt, subject: issue, subjectKind: 'issue',
    urls: [issue.html_url, ...pulls.filter(({ lane, task }) => lane === 'issue' && task === number).map(({ url }) => url)],
    evidence: answer ? `answer: "${answerText(answer.body)}"` : 'label removed', next: `${unlabel}${claimStep(number)}`,
  };
}

function toItem({ kind, subject, subjectKind, since, evidence, next, by = 'agent' }, { config, now }) {
  return { ...(kind && { kind }), ...itemFor(subject, { kind: subjectKind, config }), ageHours: hoursSince(since, now), evidence, next, by };
}

async function collectWork(source) {
  const [openIssues, overview] = await Promise.all([source.openIssues(), source.overview()]);
  const survey = surveyWork({ openIssues, overview }, source);
  const released = new Set(survey.pulls.filter(({ lane, isReleased }) => lane === 'issue' && isReleased).map(({ task }) => task));
  const questions = openIssues.filter(({ number, labels }) => asksQuestion(labels) || released.has(number));
  const work = { ...survey, details: await readDetails(source, { ...survey, questions }) };
  const shown = new Set();
  const answered = arrange(questions.map((issue) => answeredRow(issue, work, source)).filter(Boolean), shown);
  const deadWork = arrange(await deadWorkRows(work, source), shown);
  const createdAt = new Map([
    ...openIssues.map((issue) => [issue.html_url, issue.created_at]), ...overview.pulls.map((pull) => [pull.url, pull.createdAt])]);
  return { answered: answered.map((row) => toItem(row, source)), deadWork: deadWork.map((row) => toItem(row, source)), shown, createdAt };
}

function sweepProblem(run, source) {
  if (!run) return 'no scheduled run exists';
  if (run.status === 'completed' && run.conclusion !== 'success') return `the newest scheduled run ended in ${run.conclusion}: ${run.html_url}`;
  return isStale(run.created_at, source) ? `the newest scheduled run is ${hoursSince(run.created_at, source.now)}h old: ${run.html_url}` : null;
}

async function sweepNotices(source) {
  const { defaultBranch, hasSweep } = await source.overview();
  if (!hasSweep) return [];
  const query = { branch: defaultBranch, event: 'schedule', per_page: 1 };
  const path = apiPath(`/repos/{owner}/{repo}/actions/workflows/${SWEEP}/runs`, source.repoRef);
  const problem = sweepProblem((await source.client.request('GET', path, { query })).data.workflow_runs[0], source);
  const next = `inspect .github/workflows/${SWEEP}: ${WRAPPER} gh run list --workflow ${SWEEP} --event schedule`;
  return problem ? [{ kind: 'sweep-down', message: `${SWEEP}: ${problem}`, next, by: 'agent' }] : [];
}

function ownerWaitsOf(sections, { shown, createdAt }, now) {
  const toWait = (key) => ({ detail = null, ...item }) => {
    const step = STEP_IN_DETAIL.includes(key) ? detail : null;
    return { ...item, ageHours: hoursSince(createdAt.get(item.url), now), evidence: step ? null : detail, next: step ?? OWNER_STEPS[key], by: 'owner' };
  };
  return sections.map((section) => ({ ...section, items: section.items.filter(({ url }) => !shown.has(url)).map(toWait(section.key)) }))
    .filter(({ items, unreadable }) => items.length > 0 || unreadable);
}

function localWork(branches, now) {
  return branches.map((branch) => ({ ...branch, number: Number(/^issue\/(\d+)$/.exec(branch.name)?.[1]) }))
    .filter(({ number }) => number > 0).sort((a, b) => a.number - b.number)
    .map(({ name, number, committedAt }) => ({ branch: name, ageHours: hoursSince(committedAt, now), next: resumeStep(number), by: 'agent' }));
}

export async function unreachableStatus({ reason, listLocalBranches, now }) {
  const next = 'check the network and https://www.githubstatus.com, then rerun node scripts/gw.mjs status';
  const notice = { kind: UNREACHABLE, message: reason, next, by: 'agent' };
  return { notices: [notice], answered: [], deadWork: [], ownerWaits: [], local: localWork(await listLocalBranches(), now) };
}

export const outageOf = ({ notices }) => notices.find(({ kind }) => kind === UNREACHABLE);

export async function collectStatus({ client, repoRef, config, root, now, listLocalBranches }) {
  const openIssues = openIssueReader({ client, repoRef });
  const source = { client, repoRef, config, now, openIssues, overview: memoize(() => readOverview({ client, repoRef })) };
  const parts = await Promise.allSettled([collectWork(source), collectInbox({ ...source, root }), sweepNotices(source)]);
  const failures = parts.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
  const fault = failures.find((error) => !(error instanceof GitHubError));
  if (fault) throw fault;
  const outage = failures.length > 0 ? await unreachableStatus({ reason: failures[0].message, listLocalBranches, now }) : { notices: [], local: [] };
  const [work = { answered: [], deadWork: [], shown: new Set(), createdAt: new Map() }, sections = [], sweep = []] = parts.map(({ value }) => value);
  const { answered, deadWork } = work;
  return { notices: [...outage.notices, ...sweep], answered, deadWork, ownerWaits: ownerWaitsOf(sections, work, now), local: outage.local };
}

function formatItem({ kind, title, url, ageHours, evidence, next, by }, toAge) {
  const facts = [kind, ageHours === null ? 'age unknown' : toAge(ageHours), evidence].filter(Boolean).join('; ');
  return `  ${title.replaceAll('\n', '\n  ')}\n    ${url}\n    ${facts}\n    next (${by}): ${next}`;
}
const formatWork = (item) => formatItem(item, (hours) => `${hours}h old`);
const formatWait = (item) => formatItem(item, (hours) => `opened ${hours}h ago`);
const formatNotice = ({ kind, message, next, by }) => `  ${kind}: ${message}\n    next (${by}): ${next}`;
const formatLocal = ({ branch, ageHours, next, by }) => `  ${branch}; last commit ${ageHours}h ago\n    next (${by}): ${next}`;
const formatSection = ({ heading, items, unreadable }) => (
  unreadable ? [`  ${heading}: unreadable (${unreadable})`] : [`  ${heading} (${items.length})`, ...items.map(formatWait)]);
const group = (heading, lines) => (lines.length > 0 ? [heading, ...lines] : []);

export function formatStatus(status, { json }) {
  const { notices, answered, deadWork, ownerWaits, local } = status;
  const outage = outageOf(status);
  if (json) return JSON.stringify({ ok: !outage, ...(outage && { reason: outage.message }), notices, answered, deadWork, ownerWaits, local });
  const lines = [
    ...group('Notices', notices.map(formatNotice)),
    ...group(`Answered (${answered.length})`, answered.map(formatWork)),
    ...group(`Dead work (${deadWork.length})`, deadWork.map(formatWork)),
    ...group(`Waiting on the owner (${ownerWaits.flatMap(({ items }) => items).length})`, ownerWaits.flatMap(formatSection)),
    ...group(`Known locally (${local.length})`, local.map(formatLocal)),
  ];
  return lines.length > 0 ? lines.join('\n') : NOTHING_WAITS;
}
