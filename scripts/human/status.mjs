import { GitHubError } from '../lib/github.mjs';
import { sameLogin } from '../lib/trust.mjs';
import { WRAPPER, arrange, asksQuestion, claimStep, deadWorkRows, resumeStep, surveyWork } from './dead-work.mjs';
import { UNREACHABLE, collectInbox, createSource, formatNotices, itemFor, plainLine, sweepNotices, unreachableNotice } from './inbox.mjs';
import { hoursSince, loginOf, newestOf, readDetails } from './work-facts.mjs';

const NOTHING_WAITS = 'nothing waits: no answered question, dead work or owner wait';
// In these sections the inbox detail already is the next step.
const STEP_IN_DETAIL = ['proposed-epics', 'orphaned-claims'];
const NEW_ANSWER_STEP = 'answer the question again in a new comment on this issue; an edited comment does not count';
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
  return plainLine(body.split(/\r?\n/).find((text) => text.trim() !== '' && !text.trimStart().startsWith('>')) ?? '');
}

// The agent App may edit a comment of the owner, so only an answer that nobody edited is shown and acted on.
function answerProblem({ lastEditedAt }) {
  if (lastEditedAt === null) return null;
  return lastEditedAt ? 'the answer was edited' : 'the edits of the answer could not be read';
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
  const row = {
    number, since: answer?.createdAt ?? removedAt, subject: issue, subjectKind: 'issue',
    urls: [issue.html_url, ...pulls.filter(({ lane, task }) => lane === 'issue' && task === number).map(({ url }) => url)],
  };
  const problem = answer && answerProblem(answer);
  if (problem) return { ...row, evidence: `${problem}, so its text is not shown`, next: NEW_ANSWER_STEP, by: 'owner' };
  const unlabel = isLabelled ? `${WRAPPER} gh issue edit ${number} --remove-label needs-decision && ` : '';
  return {
    ...row,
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
  return { notices: [unreachableNotice(reason)], answered: [], deadWork: [], ownerWaits: [], local: localWork(await listLocalBranches(), now) };
}

export const outageOf = ({ notices }) => notices.find(({ kind }) => kind === UNREACHABLE);

export async function collectStatus({ client, repoRef, config, root, now, listLocalBranches }) {
  const source = createSource({ client, repoRef, config, now });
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
const formatLocal = ({ branch, ageHours, next, by }) => `  ${branch}; last commit ${ageHours}h ago\n    next (${by}): ${next}`;
const formatSection = ({ heading, items, unreadable }) => (
  unreadable ? [`  ${heading}: unreadable (${unreadable})`] : [`  ${heading} (${items.length})`, ...items.map(formatWait)]);
const group = (heading, lines) => (lines.length > 0 ? [heading, ...lines] : []);

export function formatStatus(status, { json }) {
  const { notices, answered, deadWork, ownerWaits, local } = status;
  const outage = outageOf(status);
  if (json) return JSON.stringify({ ok: !outage, ...(outage && { reason: outage.message }), notices, answered, deadWork, ownerWaits, local });
  const lines = [
    ...formatNotices(notices),
    ...group(`Answered (${answered.length})`, answered.map(formatWork)),
    ...group(`Dead work (${deadWork.length})`, deadWork.map(formatWork)),
    ...group(`Waiting on the owner (${ownerWaits.flatMap(({ items }) => items).length})`, ownerWaits.flatMap(formatSection)),
    ...group(`Known locally (${local.length})`, local.map(formatLocal)),
  ];
  return lines.length > 0 ? lines.join('\n') : NOTHING_WAITS;
}
