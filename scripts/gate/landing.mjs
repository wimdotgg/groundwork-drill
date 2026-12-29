// The landing rules of #481: no open task (AC1), no hidden text in or above Release notes (AC2), reasons (AC3).
// The rule of #571: the tasks below the Epic are the tasks of its approved plan.
// Known limit: above the section link titles, image texts, tag attributes and folded text pass; none of it reaches the commit.
import { normalizeIssueBody } from '../lib/issue-model.mjs';
import { parseSections } from '../lib/markdown.mjs';
import { gateResult } from './evaluate.mjs';
import { isList } from './facts.mjs';
import { RERUN_STEP, createFailure, quote, stepAfterError, thenPushed, thenRerun } from './guidance.mjs';
import { CODE, HIDDEN, PARTIAL, SEEN, viewLines } from './visibility.mjs';

const NAME = 'landing';
const COMPLETED = 'completed';
const RELEASE_NOTES = 'Release notes';
const URL_TEXT = /^https:\/\/\S+$/;
const PR_TEMPLATE = '.github/groundwork/templates/pull-request.md';
const RESTORE_TEMPLATE_STEP = thenRerun(`Restore \`${PR_TEMPLATE}\` on the default branch through a PR of its own, which Gate can pass. `
  + 'A kit update brings it in the same merge as the scripts.');
// Anywhere on the line, since comments or instructions may come first; a backtick marks a prose mention.
const RAW_HEADING = /(?<![`#])##[ \t]+Release notes\b/i;
const SECTION_HEADING = /^##[ \t]+Release notes[ \t]*(?:\([^()]*\))?[ \t]*$/;
// Every heading that parseSections may take for the section.
const LIVE_HEADING = /^##[ \t]+Release notes\s*(?:\([^()]*\))?\s*$/;
const NEXT_HEADING = /^##[ \t]+\S/;
const isCommentLine = (line) => line.startsWith('<!--') && line.endsWith('-->');
const MARKER = /^<!-- groundwork:[\w.:-]+ -->$/;
// Copied, like the issue match in givesReason, from scripts/agent/plan-lint.mjs: Gate and plan-lint --close agree.
const NOT_PLANNED_REASON = /not planned|dropped|won'?t|superseded|duplicate|obsolete|no longer|cancel/i;
const REASON_WORDS = '"not planned", "dropped", "won\'t", "superseded", "duplicate", "obsolete", "no longer" or "cancel"';

function unreadable(subject, item, next = RERUN_STEP) {
  return createFailure({
    kind: 'landing-unreadable',
    what: `Could not read ${subject}`,
    why: 'A landing rule cannot pass on a fact that was not read.',
    next,
    item,
  });
}

const withoutTargets = (line) => line.replace(/\]\([^)]*\)/g, ']');
const AUTOLINK = /<(https?:\/\/[^\s<>]+)>/i;
const MARKED_URL = new RegExp(AUTOLINK, 'gi');
/** What a SEEN line shows, without marks; '' for one with a number that marks split, which gives no reason. A URL in <> has no marks. */
function plainText(line) {
  const parts = withoutTargets(line).split(AUTOLINK).map((text, index) => ({ text, isUrl: index % 2 === 1 }));
  if (parts.some(({ text, isUrl }) => !isUrl && /<https?:|[#\d][[\]*_~`]+\d/i.test(text))) return '';
  return parts.map(({ text, isUrl }) => (isUrl ? text : text.replace(/[[\]*_~`]/g, ''))).join('');
}

/** The Decisions lines as plan-lint reads them, each with `seen`: the same line of the body when a reader surely sees it, else ''. */
function readDecisions(epicBody) {
  // The views take a mark in a URL for markup. They also decide which exception lines of the owner count, so the marks go here.
  const body = normalizeIssueBody('Epic', epicBody).replace(MARKED_URL, (url) => url.replace(/[*()@!]/g, '_'));
  const views = viewLines(body);
  const headingUnseen = views.some(({ line, view }) => /^##[ \t]+Decisions\b/.test(line) && view !== SEEN && view !== CODE);
  const isTagged = ({ line, view }) => !headingUnseen && view === SEEN && /#\d/.test(line) && !NEXT_HEADING.test(line);
  const tagged = views.map((view, index) => view.line.replaceAll('\0', '') + (isTagged(view) ? `\0${index}` : ''));
  const entries = (parseSections(tagged.join('\n')).byName.Decisions ?? '').split('\n').map((entry) => entry.split('\0'));
  return entries.map(([text, index]) => ({ text, seen: views[index]?.line ?? '' }));
}

const givesReason = (line, number) => new RegExp(`(?<![\\w/])#${number}(?!\\d)`).test(line) && NOT_PLANNED_REASON.test(line);

function isSettled(task, decisions) {
  if (task.state !== 'closed') return false;
  const isReason = ({ text, seen }) => [text, withoutTargets(seen), plainText(seen)].every((line) => givesReason(line, task.number));
  return task.stateReason === COMPLETED || decisions.some(isReason);
}

function unsettledTaskFailure(task, { epic, decisions }) {
  const reasonLine = `a line in ## Decisions of #${epic} that names #${task.number} and says why with ${REASON_WORDS}`;
  const closed = task.state === 'closed';
  const status = closed ? `closed, not completed, and has no reason in ## Decisions of #${epic}` : 'still open';
  // Closed and unsettled: no seen line counts, so a line plan-lint --close accepts is one the reader does not see.
  const hidden = closed && decisions.find(({ text }) => givesReason(text, task.number))?.text;
  return createFailure({
    kind: 'landing-open-task',
    what: `Task #${task.number} ${quote(task.title)} is ${status}`,
    why: `The main branch must never hold half of Epic #${epic}`,
    next: closed
      ? thenRerun(`Add ${reasonLine}.`)
      : thenRerun(thenPushed(`Finish #${task.number} and merge it into epic/${epic}, or close it as not planned and add ${reasonLine}.`)),
    item: task.url,
    ...(hidden && {
      why: `A reader does not see the reason ${quote(hidden)} in ## Decisions of #${epic}.`,
      next: thenRerun(`Write the reason as a visible line in ## Decisions of #${epic} that names #${task.number}: plain text, inline code and links [text](url), no HTML, image, table or escape.`),
    }),
  });
}

function issueFailures(issue, { epic, decisions }) {
  if (!Number.isInteger(issue.subIssueCount)) return [unreadable(`the sub-issue count of #${issue.number}`, issue.url)];
  // An issue with sub-issues is not a task: only the tasks under it count.
  if (issue.subIssueCount > 0 || isSettled(issue, decisions)) return [];
  return [unsettledTaskFailure(issue, { epic, decisions })];
}

function planFailure({ epic, next, ...fields }) {
  const why = `The owner approved the plan, and the sub-issue links of #${epic} can change without the owner`;
  return createFailure({ kind: 'landing-plan-tasks', why, next: thenRerun(thenPushed(`${next}.`)), ...fields });
}

/** Tasks that only the plan or only the Epic holds. A grouping issue is no task: the plan has to name the tasks under it. */
function planFailures(issues, { epic, plannedTasks, prUrl }) {
  // A listed Epic has no plan file.
  if (plannedTasks === null) return [];
  if (!isList(plannedTasks, Number.isInteger)) return [unreadable(`the tasks of the approved plan of #${epic}`, prUrl)];
  const newPlan = `docs/plans/${epic}.md through a new plan/${epic} PR with the approval of the owner`;
  const editIssue = 'node scripts/agent/token.mjs exec -- gh issue edit';
  if (plannedTasks.length === 0) {
    return [planFailure({ epic, what: `No approved plan of Epic #${epic} that names a task was found`, next: `List each task as \`- #N\` in ${newPlan}`, item: prUrl })];
  }
  const below = new Set([epic, ...issues.map((issue) => issue.number)]);
  const missing = plannedTasks.filter((number) => !below.has(number)).map((number) => planFailure({
    epic,
    what: `The approved plan of Epic #${epic} names #${number}, which is not below Epic #${epic}`,
    next: `Put it back with \`${editIssue} ${number} --parent ${epic}\`, or take #${number} out of ${newPlan}`,
    item: prUrl,
  }));
  const unplanned = issues.filter((issue) => issue.subIssueCount === 0 && !plannedTasks.includes(issue.number)).map(({ number, title, url }) => planFailure({
    epic,
    what: `Task #${number} ${quote(title)} is below Epic #${epic}, but the approved plan does not name it`,
    next: `Take it out with \`${editIssue} ${number} --remove-parent\`, or add #${number} to ${newPlan}`,
    item: url,
  }));
  return [...missing, ...unplanned];
}

function taskFailures({ landing, prUrl, epicBody, descendants, readError, plannedTasks }) {
  if (!Number.isInteger(landing?.epic)) return [unreadable('which Epic this landing is for', prUrl)];
  const { epic, task } = landing;
  if (readError !== null) return [unreadable(`the sub-issues of #${epic}: ${quote(String(readError))}`, prUrl, stepAfterError(String(readError)))];
  // An empty list, or one without the landing's own task, is a partial read.
  const complete = Array.isArray(descendants) && descendants.length > 0
    && (task === null || descendants.some((issue) => issue.number === task));
  if (!complete) return [unreadable(`the sub-issues of #${epic}: the list is missing, empty or incomplete`, prUrl)];
  if (typeof epicBody !== 'string') return [unreadable(`the body of #${epic}`, prUrl)];
  const decisions = readDecisions(epicBody);
  const issues = descendants.map((issue) => ({ ...issue, url: URL_TEXT.test(issue.url) ? issue.url : prUrl }));
  const unsettled = issues.filter((issue) => issue.number !== task).flatMap((issue) => issueFailures(issue, { epic, decisions }));
  return [...unsettled, ...planFailures(issues, { epic, plannedTasks, prUrl })];
}

/** The first line in or above the section that holds hidden text or that the squash drops, and whether the section was reached. */
function findHiddenLine(views, allowed) {
  let inSection = false;
  for (const [index, { line, view }] of views.entries()) {
    if (inSection && view !== HIDDEN && NEXT_HEADING.test(line)) break;
    const isAllowed = MARKER.test(line.trim()) || (!inSection && allowed.has(line.trim()));
    const badHeading = LIVE_HEADING.test(line) && view !== CODE && !(view === SEEN && SECTION_HEADING.test(line));
    // The squash body loses a fence and keeps the marks of any other line that is not plain. Above the section both may stand.
    if (!isAllowed && (view === HIDDEN || badHeading || (inSection && view !== SEEN))) return { index, inSection };
    inSection ||= view === SEEN && SECTION_HEADING.test(line);
  }
  return { index: -1, inSection };
}

function sectionFailure({ index, line, view, inSection, isHeading }, prUrl) {
  // Nothing is hidden here: the heading only stands where Markdown takes it for no heading, or for a folded one.
  const isMisplaced = !inSection && (view === SEEN || view === PARTIAL);
  const problem = isHeading || isMisplaced ? 'is a Release notes heading that opens no section' : 'holds or may hide text a reader does not see';
  const fix = isMisplaced
    ? 'start `## Release notes` at the beginning of a line, outside any <details> or HTML block, and close such a block before it'
    : 'remove the hidden text, or close the comment or fence; in Release notes write an image, HTML or a table as text, inline code or a plain link [text](url)';
  return createFailure({
    kind: 'landing-hidden-text',
    what: `Line ${index + 1} of the PR body ${problem}: ${quote(line)}`,
    why: 'The squash commit on main must hold exactly what a reader of the rendered PR sees',
    next: `Edit line ${index + 1} of the PR body: ${fix}`,
    item: prUrl,
  });
}

function releaseNotesFailures({ pr, prUrl, template }) {
  if (typeof pr?.body !== 'string') return [unreadable('the PR body', prUrl)];
  const views = viewLines(pr.body);
  const heading = views.findIndex(({ line }) => RAW_HEADING.test(line));
  const live = parseSections(pr.body).byName[RELEASE_NOTES] !== undefined;
  if (heading === -1 && !live) return [];
  if (typeof template !== 'string') return [unreadable(PR_TEMPLATE, prUrl, RESTORE_TEMPLATE_STEP)];
  const { index, inSection } = findHiddenLine(views, new Set(template.split('\n').map((line) => line.trim()).filter(isCommentLine)));
  if (index === -1 && live && inSection) return [];
  const at = index === -1 ? heading : index;
  return [sectionFailure({ index: at, ...views[at], inSection, isHeading: index === -1 }, prUrl)];
}

export function evaluateLanding(facts) {
  if (facts.landing === null) return { name: NAME, conclusion: 'skip', failures: [], warnings: [], details: 'not a landing' };
  if (typeof facts.prUrl !== 'string' || !URL_TEXT.test(facts.prUrl)) throw new TypeError('evaluateLanding requires prUrl');
  return gateResult(NAME, { failures: [...taskFailures(facts), ...releaseNotesFailures(facts)] });
}
