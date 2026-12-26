// The report's text rules, shared by every Look part.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g;
// JSON.stringify already escapes everything below U+0020.
const UNESCAPED = /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;
const REPORT_IT = 'report this answer to the groundwork maintainers';

const escapeCode = (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
export const quote = (value) => JSON.stringify(value ?? null).replace(UNESCAPED, escapeCode);
export const inline = (value) => String(value).replace(CONTROLS, ' ');
export const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
export const decisionRow = (name, state) => `${name} | ${state} | decision: open (keep, merge or add-beside)`;
export const notRead = (field, { status, message }, next) => ({ field, reason: `${status} ${message}`.trim(), by: 'owner', next });

function verdict(findings, unreadable) {
  const blockers = findings.filter(({ blocks }) => blocks).length;
  if (blockers) return `BLOCKED (${blockers} ${blockers === 1 ? 'blocker' : 'blockers'}, ${unreadable.length} unreadable)`;
  return unreadable.length ? `NOT PROVEN (${unreadable.length} unreadable)` : 'READY';
}

function sectionLines({ title, rows }) {
  if (rows === null) return [`${title}: unreadable`];
  if (rows.length === 0) return [`${title}: none`];
  return [`${title}:`, ...rows.map((row) => `  ${row}`)];
}

// The rows of every part in one place; an incomplete part says so instead of passing for none.
function decisionSection(decisions) {
  const rows = decisions.flatMap((decision) => decision.rows).sort(compare);
  if (decisions.some(({ complete }) => !complete)) rows.push('incomplete: see unreadable');
  return { title: 'decisions', rows };
}

const findingRow = ({ blocks, what, why, by, next }) => `[blocks: ${blocks ? 'yes' : 'no'}] WHAT ${what} WHY ${why} NEXT ${by} ${next}`;
const unreadableRow = ({ field, reason, by, next }) => `WHAT ${field} WHY ${reason} NEXT ${by} ${next}`;

// Without an unreadable entry the verdict could say READY above data that is missing.
function assertGapsListed({ unreadable, sections, decisions }) {
  const gap = sections.some(({ rows }) => rows === null) || decisions.some(({ complete }) => !complete);
  if (gap && unreadable.length === 0) throw new Error('a section or a decision list is incomplete and nothing is listed as unreadable');
}

export function renderReport({ target, facts, findings, unreadable, sections, decisions = [] }) {
  assertGapsListed({ unreadable, sections, decisions });
  const ordered = [...findings].sort((a, b) => Number(b.blocks) - Number(a.blocks) || compare(a.what, b.what));
  const missing = [...unreadable].sort((a, b) => compare(a.field, b.field));
  const lines = [`Look ${target}: ${verdict(findings, unreadable)}`, 'facts:', ...facts.map(([name, text]) => `  ${name}: ${text}`),
    ...sectionLines({ title: 'findings', rows: ordered.map(findingRow) }),
    ...sectionLines({ title: 'unreadable', rows: missing.map(unreadableRow) }),
    ...[...sections, decisionSection(decisions)].flatMap(sectionLines)];
  // Every line passes through inline, so no text from the target or the API can start a line of its own.
  return `${lines.map(inline).join('\n')}\n`;
}

function nextStep({ status, message, path }) {
  if (message.startsWith('cannot run gh')) return 'install the GitHub CLI (gh) or put it on PATH, then rerun Look';
  // A page that is not a list has status 0 and a path, like a request that got no answer.
  if (message.includes(': expected an array')) return REPORT_IT;
  if (status === 401) return 'check the agent App key, then rerun Look';
  if (status === 429 || /rate limit/i.test(message)) return 'wait for the rate limit to reset, then rerun Look';
  // Status 0 with a path is a request that got no answer.
  if (status >= 500 || (status === 0 && path)) return 'rerun Look later';
  return REPORT_IT;
}

export function failureText(error) {
  const fromRead = error.field || error.path;
  const next = error.next ?? (fromRead ? nextStep(error) : 'follow WHY, then rerun Look');
  return ['look failed', `WHAT ${error.field ?? error.path ?? 'report'}`, `WHY ${error.message}`, `NEXT ${next}`]
    .map((line) => `${inline(line)}\n`).join('');
}
