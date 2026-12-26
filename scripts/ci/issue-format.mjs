import { pathToFileURL } from 'node:url';
import { adoptionStateOf, readAdoption } from '../lib/adoption.mjs';
import { runValidator } from '../lib/ci.mjs';
import { apiPath } from '../lib/github.mjs';
import { IssueTypeError, resolveIssueType, validateIssueSyntax } from '../lib/issue-model.mjs';
import { hasMarker } from '../lib/markdown.mjs';
import { sameLogin } from '../lib/trust.mjs';

/** @typedef {import('../lib/ci.mjs').ValidatorContext} ValidatorContext */
/** @typedef {import('../lib/ci.mjs').ValidatorResult} ValidatorResult */
/** @typedef {{ eventName: string, action: string, issue: { number: number|null, author: string, type: string|null, body: string, labels: string[], typeConflict?: string },
 *   markerCommentExists: boolean, checkedLabelEvent?: boolean, baselined?: true }} IssueFormatFacts   markerCommentExists is false without a read for skipped events */

export const name = 'issue-format';

const ISSUES_EVENT = 'issues';
const HANDLED_ACTIONS = ['opened', 'edited', 'reopened', 'typed', 'untyped'];
const LABEL_ACTIONS = ['labeled', 'unlabeled'];
const BOT_LOGIN = 'github-actions[bot]';
const MARKER = 'issue-format';
const NEEDS_FORMAT_LABEL = 'needs-format';
const COMMENTS_PATH = '/repos/{owner}/{repo}/issues/{number}/comments';
const NO_ERRORS_BODY = 'No format errors.';
const MAX_RENDERED_ERRORS = 20;
const MAX_ERROR_LENGTH = 200;

function isSkipped({ eventName, action, issue, checkedLabelEvent }) {
  if (eventName !== ISSUES_EVENT || sameLogin(issue.author, BOT_LOGIN)) return true;
  return !HANDLED_ACTIONS.includes(action) && !checkedLabelEvent;
}

// A label cannot change a native type, and needs-format is the result of the check itself.
function isCheckedLabelEvent({ action, issue, label }) {
  return LABEL_ACTIONS.includes(action) && !issue?.type && label?.name !== NEEDS_FORMAT_LABEL;
}

// Returned, not thrown: a skipped event must not fail on a conflict.
function typeOf(raw, config) {
  try {
    return { type: resolveIssueType(raw, config) };
  } catch (error) {
    if (!(error instanceof IssueTypeError)) throw error;
    return { type: null, typeConflict: error.message };
  }
}

/**
 * @param {ValidatorContext} ctx
 * @returns {Promise<IssueFormatFacts>}
 */
export async function collect(ctx) {
  const action = ctx.payload?.action ?? '';
  const raw = ctx.payload?.issue ?? {};
  const issue = {
    number: raw.number ?? null,
    author: raw.user?.login ?? '',
    ...typeOf(raw, ctx.config),
    body: raw.body ?? '',
    labels: (raw.labels ?? []).map((label) => label.name),
  };
  const facts = { eventName: ctx.eventName, action, issue, markerCommentExists: false, checkedLabelEvent: isCheckedLabelEvent(ctx.payload ?? {}) };
  if (isSkipped(facts)) return facts;
  if (!Number.isInteger(issue.number)) throw new Error('issues payload has no issue.number');
  if (adoptionStateOf(await readAdoption({ root: ctx.root }), raw) === 'baselined') return { ...facts, baselined: true };
  const comments = await ctx.client.paginate(apiPath(COMMENTS_PATH, { ...ctx.repo, number: issue.number }));
  facts.markerCommentExists = comments.some((comment) => sameLogin(comment.user?.login, BOT_LOGIN) && hasMarker(comment.body ?? '', MARKER));
  return facts;
}

function result(conclusion, details, actions = []) {
  return { conclusion, errors: [], warnings: [], details, actions };
}

// Errors quote issue text, so each goes in a code span: mentions, links, HTML and cross-references stay inert.
function renderError(error) {
  const flat = error.replace(/\s+/g, ' ').replaceAll('`', "'");
  const capped = flat.length > MAX_ERROR_LENGTH ? `${flat.slice(0, MAX_ERROR_LENGTH)}...` : flat;
  return `- \`${capped}\``;
}

function renderErrors(errors) {
  const lines = errors.slice(0, MAX_RENDERED_ERRORS).map(renderError);
  if (errors.length > MAX_RENDERED_ERRORS) lines.push(`... and ${errors.length - MAX_RENDERED_ERRORS} more`);
  return lines.join('\n');
}

function invalidResult(number, errors) {
  const body = `Issue format errors:\n\n${renderErrors(errors)}`;
  return result('pass', `Issue ${number} has ${errors.length} format error(s); marking ${NEEDS_FORMAT_LABEL}.`, [
    { kind: 'add-label', number, label: NEEDS_FORMAT_LABEL },
    { kind: 'upsert-comment', number, marker: MARKER, body },
  ]);
}

/**
 * @param {IssueFormatFacts} facts
 * @returns {ValidatorResult}
 */
export function evaluate(facts) {
  const { issue } = facts;
  if (isSkipped(facts)) {
    return result('skip', `Nothing to check for ${facts.eventName} ${facts.action}.`);
  }
  if (facts.baselined) return result('skip', `Issue ${issue.number} is in the adoption baseline.`);
  const validation = issue.typeConflict ? { ok: false, errors: [issue.typeConflict] } : validateIssueSyntax({ type: issue.type, body: issue.body });
  if (!validation.ok) return invalidResult(issue.number, validation.errors);
  // Always clear: the payload labels can be stale, and applyActions tolerates a missing label (404).
  const actions = [{ kind: 'remove-label', number: issue.number, label: NEEDS_FORMAT_LABEL }];
  if (facts.markerCommentExists) actions.push({ kind: 'upsert-comment', number: issue.number, marker: MARKER, body: NO_ERRORS_BODY });
  return result('pass', `Issue ${issue.number} format is valid.`, actions);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runValidator({ name, collect, evaluate }, { argv: process.argv, env: process.env, scriptUrl: import.meta.url });
}
