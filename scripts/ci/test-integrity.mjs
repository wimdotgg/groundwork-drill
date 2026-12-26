import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runValidator } from '../lib/ci.mjs';
import { apiPath } from '../lib/github.mjs';
import { normalizeLabel, validLabels } from '../lib/trust.mjs';

/** @typedef {import('../lib/ci.mjs').ValidatorContext} ValidatorContext */
/** @typedef {import('../lib/ci.mjs').ValidatorResult} ValidatorResult */
/** @typedef {{ filename: string, previousFilename: string|null, status: string, additions: number, deletions: number, patch: string|null, patchSource: 'github'|'content' }} PrFile   patch null when GitHub omits it and the content could not be fetched; 'content' means synthesised from an added file's content at the head SHA */
/** @typedef {{ eventName: string, validLabels: string[], files: PrFile[] }} TestIntegrityFacts */

export const name = 'test-integrity';

const PULL_REQUEST_EVENT = 'pull_request';
const EXCEPTION_LABEL = 'integrity-exception';
const REPO_PATH = '/repos/{owner}/{repo}';
const COMMENT_LINE_PATTERN = /^\s*(?:\/\/|#|\*|\/\*)/;
const REMOVED_STATUS = 'removed';
const RENAMED_STATUS = 'renamed';
const ADDED_STATUS = 'added';
const HTTP_OK = 200;
const CONTENT_UNAVAILABLE_STATUSES = [403, 404];
const GUARDED_KINDS = [{ label: 'test', matches: 'isTestPath' }, { label: 'threshold', matches: 'isThresholdPath' }];
const OMITTED_PATCH_HELP = `GitHub leaves the diff out when a file's change or the whole PR is too large, so the check cannot see which lines changed. Split the change over smaller PRs until GitHub shows the diff, or ask the owner for the ${EXCEPTION_LABEL} label.`;

function emptyFacts(eventName) {
  return { eventName, validLabels: [], files: [] };
}

function toPrFile(file) {
  return {
    filename: file.filename,
    previousFilename: file.previous_filename ?? null,
    status: file.status,
    additions: file.additions ?? 0,
    deletions: file.deletions ?? 0,
    patch: typeof file.patch === 'string' ? file.patch : null,
    patchSource: 'github',
  };
}

function addedFilePatch(text) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}`;
}

/** Added files over GitHub's patch limit have no patch; read them at the head SHA instead. Fails closed (patch stays null) when the content is unavailable. */
async function withContentPatch(file, ctx, headSha) {
  if (file.status !== ADDED_STATUS || file.patch !== null) return file;
  const encodedPath = file.filename.split('/').map(encodeURIComponent).join('/');
  const path = `${apiPath(`${REPO_PATH}/contents`, ctx.repo)}/${encodedPath}`;
  const response = await ctx.client.request('GET', path, { query: { ref: headSha }, okStatuses: CONTENT_UNAVAILABLE_STATUSES });
  const { content, encoding } = response.data ?? {};
  if (response.status !== HTTP_OK || encoding !== 'base64' || typeof content !== 'string') return file;
  return { ...file, patch: addedFilePatch(Buffer.from(content, 'base64').toString('utf8')), patchSource: 'content' };
}

const labelName = (label) => (typeof label === 'string' ? label : label?.name);

/**
 * @param {ValidatorContext} ctx
 * @returns {Promise<TestIntegrityFacts>}
 */
export async function collect(ctx) {
  if (ctx.eventName !== PULL_REQUEST_EVENT) return emptyFacts(ctx.eventName);
  const params = { ...ctx.repo, number: ctx.payload.pull_request.number };
  const [issue, timeline, files] = await Promise.all([
    ctx.client.request('GET', apiPath(`${REPO_PATH}/issues/{number}`, params)),
    ctx.client.paginate(apiPath(`${REPO_PATH}/issues/{number}/timeline`, params)),
    ctx.client.paginate(apiPath(`${REPO_PATH}/pulls/{number}/files`, params)),
  ]);
  const labels = (issue.data?.labels ?? []).map(labelName).filter(Boolean);
  return {
    eventName: ctx.eventName,
    validLabels: validLabels({ labels, timeline }, ctx.config),
    files: await Promise.all(files.map((file) => withContentPatch(toPrFile(file), ctx, ctx.payload.pull_request.head.sha))),
  };
}

function matcherFor(globs) {
  return (path) => globs.some((glob) => posix.matchesGlob(path, glob));
}

const anyMatch = (patterns) => (line) => patterns.some((pattern) => pattern.test(line));

/** GitHub patches carry no file headers, so the first character alone classifies a line. */
function patchLines(patch, marker) {
  return patch
    .split('\n')
    .filter((line) => line.startsWith(marker))
    .map((line) => line.slice(1));
}

const collapseWhitespace = (line) => line.replace(/\s+/g, ' ').trim();
const hasNumber = (line) => /\d*\.?\d+/.test(line);

function hasThresholdChange(removed, added) {
  const keptLines = new Set(added.map(collapseWhitespace));
  return removed.some((line) => hasNumber(line) && !keptLines.has(collapseWhitespace(line)));
}

const isCommentLine = (line) => COMMENT_LINE_PATTERN.test(line);
const KEY_HELP = 'Any added skip or todo key on a test path fails whatever its value; leave the key out. A data key or type field with that name must be renamed; only the owner can grant an exception.';

function parsePatch(patch) {
  const hunks = [[]];
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@') && hunks.at(-1).length > 0) hunks.push([]);
    if (line.startsWith('@@')) continue;
    if (/^[ +\-]/.test(line)) hunks.at(-1).push({ marker: line[0], content: line.slice(1) });
  }
  return hunks;
}

const viewFor = (hunk, marker) => hunk.filter((entry) => entry.marker === ' ' || entry.marker === marker);

const QUOTED = String.raw`'(?:\\(?:[\s\S]|$)|[^'\\\n])*(?:'|(?=\n|$))|"(?:\\(?:[\s\S]|$)|[^"\\\n])*(?:"|(?=\n|$))`;
const TEMPLATE = '`(?:\\\\(?:[\\s\\S]|$)|[^`\\\\])*(?:`|$)';
// Regex classes are capped at 200 characters: without a cap, many unclosed ones on a line take quadratic time.
const TOKEN_PATTERNS = {
  javascript: new RegExp(String.raw`//[^\n]*|/\*[\s\S]*?(?:\*/|$)|${QUOTED}|${TEMPLATE}|/(?<!\*\/)(?<!(?:\+\+|--)\s*\/)(?<=(?:[([{=,:;!&|?+\-*%^~<>]|\breturn|^|\n)\s*/)(?:\\[^\n]|\[(?:\\[^\n]|[^\]\\\n]){0,200}\]|[^/\\\n\[])*(?:/|[^\n]*)`, 'g'),
  python: new RegExp(String.raw`'''[\s\S]*?(?:'''|$)|"""[\s\S]*?(?:"""|$)|#[^\n]*|${QUOTED}`, 'g'),
};
const KEY_PATTERN = /(?:\b(?:skip|todo)\b|(['"])(?:skip|todo)\1|\[\s*(['"])(?:skip|todo)\2\s*\])\s*:/g;
function maskToken(token) {
  if (/^(['"])\w+\1$/.test(token)) return token;
  const quote = /['"`]/.test(token[0]) ? token[0] : null;
  return token.replace(/[^\n]/g, (character, position) => {
    const tokenBoundary = position === 0 || position === token.length - 1;
    return character === quote && tokenBoundary ? character : ' ';
  });
}

function maskText(text, language, scan = { starts: {} }) {
  return text.replace(TOKEN_PATTERNS[language], (token, index) => {
    const delimiter = language === 'javascript' ? (token[0] === '`' ? '`' : null) : /^(?:'''|""")/.exec(token)?.[0] ?? null;
    if (delimiter) scan.starts[delimiter] ??= index;
    scan.lastDelimiter = delimiter;
    scan.lastClosed = delimiter && token.length >= delimiter.length * 2 && token.endsWith(delimiter);
    // No later slash on the line: a division or a closing tag, not a regular expression.
    if (token[0] === '/' && token[1] !== '*' && !token.includes('/', 1)) return `/${maskText(token.slice(1), language)}`;
    return maskToken(token);
  });
}

function asReading(view, masked) {
  const lines = masked.split('\n');
  return view.map((entry, index) => ({ ...entry, masked: lines[index] }));
}

function readingFor(view, language, startMode) {
  const text = view.map((entry) => entry.content).join('\n');
  const scan = { starts: {} };
  const code = maskText(text, language, scan);
  if (startMode === 'code') return asReading(view, code);
  const evidence = startMode === 'block' ? code.includes('*/') : scan.lastDelimiter && !scan.lastClosed;
  if (!evidence) return asReading(view, code);
  const end = startMode === 'block' ? code.indexOf('*/') + 2 : scan.starts[scan.lastDelimiter] + scan.lastDelimiter.length;
  const blanked = text.slice(0, end).replace(/[^\n]/g, ' ') + text.slice(end);
  return asReading(view, maskText(blanked, language));
}

const declarationFlags = (reading, marker, rules) => reading.filter((entry) => entry.marker === marker).map((entry) => rules.isDeclaration(entry.masked) && (marker === '-' || !isCommentLine(entry.content)));

function countDeclarations(oldReading, newReading, rules) {
  const removed = declarationFlags(oldReading, '-', rules).filter(Boolean).length;
  const added = declarationFlags(newReading, '+', rules).filter(Boolean).length;
  const oldContext = declarationFlags(oldReading, ' ', rules);
  const newContext = declarationFlags(newReading, ' ', rules);
  const contextLost = oldContext.filter((flag, index) => flag && !newContext[index]).length;
  const contextGained = newContext.filter((flag, index) => flag && !oldContext[index]).length;
  return { lost: removed + contextLost, gained: added + contextGained };
}

function hunkCounts(hunk, language, rules) {
  // A hunk can begin inside a construct whose opener is above the visible diff.
  const oldView = viewFor(hunk, '-');
  const newView = viewFor(hunk, '+');
  let best = { lost: 0, gained: 0, difference: -Infinity };
  for (const startMode of ['code', 'block', 'template']) {
    const counts = countDeclarations(readingFor(oldView, language, startMode), readingFor(newView, language, startMode), rules);
    const difference = counts.lost - counts.gained;
    if (difference > best.difference) best = { ...counts, difference };
  }
  return best;
}

const lexicalCounts = (hunks, language, rules) => hunks.map((hunk) => hunkCounts(hunk, language, rules))
  .reduce((sum, counts) => ({ lost: sum.lost + counts.lost, gained: sum.gained + counts.gained }), { lost: 0, gained: 0 });

function previousSignificantIndex(text, index) {
  let cursor = index - 1;
  while (cursor >= 0 && /\s/.test(text[cursor])) cursor -= 1;
  return cursor;
}

function addedKeyEntries(view, language, startMode) {
  const masked = readingFor(view, language, startMode).map((entry) => entry.masked).join('\n');
  const entries = new Set();
  const lineStarts = [0];
  for (let index = 0; index < masked.length; index += 1) {
    if (masked[index] === '\n') lineStarts.push(index + 1);
  }
  let line = 0;
  for (const match of masked.matchAll(KEY_PATTERN)) {
    while (lineStarts[line + 1] <= match.index) line += 1;
    const previousIndex = previousSignificantIndex(masked, match.index);
    const previous = masked[previousIndex];
    const lineStart = lineStarts[line];
    if (previous === '?' || !['{', ','].includes(previous) && previousIndex >= lineStart) continue;
    const colonLine = line + (match[0].match(/\n/g) ?? []).length;
    const entry = view[line].marker === '+' ? view[line] : view[colonLine];
    if (entry.marker === '+') entries.add(entry);
  }
  return entries;
}

const keyEntries = (hunks, language) => new Set(hunks.flatMap((hunk) => ['code', 'template']
  .flatMap((startMode) => [...addedKeyEntries(viewFor(hunk, '+'), language, startMode)])));

function renameProblem(file, rules) {
  if (file.status !== RENAMED_STATUS || !file.previousFilename) return null;
  const left = GUARDED_KINDS.find(({ matches }) => rules[matches](file.previousFilename) && !rules[matches](file.filename));
  return left ? `${file.previousFilename}: ${left.label} file renamed to non-guarded path ${file.filename}` : null;
}

function deletionProblem(file, rules) {
  if (file.status !== REMOVED_STATUS) return null;
  const kind = GUARDED_KINDS.find(({ matches }) => rules[matches](file.filename));
  return kind ? `${file.filename}: ${kind.label} file deleted` : null;
}

const rawCounts = (removed, added, rules) => ({ lost: removed.filter(rules.isDeclaration).length, gained: added.filter((line) => !isCommentLine(line) && rules.isDeclaration(line)).length });

function patchProblems(file, patch, rules) {
  const added = patchLines(patch, '+');
  const removed = patchLines(patch, '-');
  const problems = [];
  const hunks = parsePatch(patch);
  const testPath = rules.isTestPath(file.filename);
  const language = file.filename.endsWith('.py') ? 'python' : 'javascript';
  if (testPath) {
    const raw = rawCounts(removed, added, rules);
    const lexical = lexicalCounts(hunks, language, rules);
    const counts = raw.lost > raw.gained ? raw : lexical;
    if (counts.lost > counts.gained) problems.push(`${file.filename}: test declarations dropped (${counts.lost} removed, ${counts.gained} added)`);
  }
  const keys = testPath ? keyEntries(hunks, language) : new Set();
  for (const hunk of hunks) {
    for (const entry of hunk.filter((line) => line.marker === '+')) {
      if (keys.has(entry)) problems.push(`${file.filename}: suppression added: ${entry.content.trim()}. ${KEY_HELP}`);
      else if (rules.isSuppression(entry.content)) problems.push(`${file.filename}: suppression added: ${entry.content.trim()}`);
    }
  }
  if (rules.isThresholdPath(file.filename) && hasThresholdChange(removed, added)) {
    problems.push(`${file.filename}: threshold value changed or removed`);
  }
  return problems;
}

// A guarded file also needs its removed lines checked.
function needsPatch(file, rules) {
  if (file.status === REMOVED_STATUS) return false;
  if (file.additions > 0) return true;
  return file.deletions > 0 && GUARDED_KINDS.some(({ matches }) => rules[matches](file.filename));
}

const omittedPatchProblem = (file) => `${file.filename}: patch omitted by GitHub, cannot verify (+${file.additions} -${file.deletions}). ${OMITTED_PATCH_HELP}`;

function fileProblems(file, rules) {
  const deletion = deletionProblem(file, rules);
  if (deletion) return [deletion];
  const problems = [renameProblem(file, rules)].filter(Boolean);
  if (file.patch !== null) return [...problems, ...patchProblems(file, file.patch, rules)];
  if (needsPatch(file, rules)) problems.push(omittedPatchProblem(file));
  return problems;
}

function compileRules(config) {
  const { testGlobs, thresholdGlobs, testDeclarationPatterns, suppressionPatterns } = config.testIntegrity;
  return {
    isTestPath: matcherFor(testGlobs),
    isThresholdPath: matcherFor(thresholdGlobs),
    isDeclaration: anyMatch(testDeclarationPatterns.map((pattern) => new RegExp(pattern))),
    isSuppression: anyMatch(suppressionPatterns.map((pattern) => new RegExp(pattern, 'i'))),
  };
}

function result(conclusion, { errors = [], warnings = [], details = '' }) {
  return { conclusion, errors, warnings, details, actions: [] };
}

/**
 * @param {TestIntegrityFacts} facts
 * @param {import('../lib/config.mjs').Config} config
 * @returns {ValidatorResult}
 */
export function evaluate(facts, config) {
  if (facts.eventName !== PULL_REQUEST_EVENT) return result('skip', { details: `Not a pull request event (${facts.eventName}).` });
  const rules = compileRules(config);
  const problems = facts.files.flatMap((file) => fileProblems(file, rules));
  const fromContent = facts.files.filter((file) => file.patchSource === 'content').map((file) => file.filename);
  const contentNote = fromContent.length > 0 ? ` Checked from content (GitHub omitted the patch): ${fromContent.join(', ')}.` : '';
  if (problems.length === 0) return result('pass', { details: `${facts.files.length} files checked.${contentNote}` });
  if (facts.validLabels.some((label) => normalizeLabel(label) === EXCEPTION_LABEL)) {
    return result('pass', { warnings: problems, details: `${EXCEPTION_LABEL} label applied: failures reported as warnings.` });
  }
  return result('fail', { errors: problems });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runValidator({ name, collect, evaluate }, { argv: process.argv, env: process.env, scriptUrl: import.meta.url });
}
