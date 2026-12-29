import { createFailure, failureFor } from './guidance.mjs';

const CONCLUSIONS = new Set(['pass', 'fail', 'skip', 'pending']);
const SINGLE_LINE_BREAK = /[\r\n\u2028\u2029]/;
const COMPARE_TEXT = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const textOf = (value) => (typeof value === 'string' ? value : typeof value);
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isNonBlankString = (value) => typeof value === 'string' && value.trim() !== '';

export function gateResult(name, { failures = [], warnings = [], details = '' } = {}) {
  if (!Array.isArray(failures) || !Array.isArray(warnings)) {
    throw new TypeError('gateResult failures and warnings must be arrays');
  }
  const conclusion = failures.length === 0 ? 'pass' : 'fail';
  return { name, conclusion, failures: [...failures], warnings: [...warnings], details };
}

function isValidFailure(failure) {
  try {
    createFailure(failure);
    return true;
  } catch {
    return false;
  }
}

function isDenseArray(value, checkItem) {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value) || !checkItem(value[index])) return false;
  }
  return true;
}

function shapeProblem(result) {
  if (!isPlainObject(result)) return 'result must be an object';
  if (!isNonBlankString(result.name)) return 'name must be a non-empty string';
  const { conclusion, failures, warnings, details } = result;
  if (typeof conclusion !== 'string' || !CONCLUSIONS.has(conclusion)) return `unknown conclusion ${textOf(conclusion)}`;
  if (!isDenseArray(failures, isValidFailure)) return 'failures must be valid Failure objects';
  if (!isDenseArray(warnings, (w) => typeof w === 'string')) return 'warnings must be strings';
  if (typeof details !== 'string') return 'details must be a string';
  if ((conclusion === 'pass' || conclusion === 'skip') && failures.length > 0) return `${conclusion} result cannot carry failures`;
  if ((conclusion === 'fail' || conclusion === 'pending') && failures.length === 0) return `${conclusion} result requires at least one failure`;
  return null;
}

function collectValidPayload(result, failures, warnings) {
  if (Array.isArray(result?.failures)) failures.push(...result.failures.filter(isValidFailure));
  if (Array.isArray(result?.warnings)) warnings.push(...result.warnings.filter((w) => typeof w === 'string'));
}

const sortText = (value) => (typeof value === 'string' ? value : { type: typeof value });
const failureKey = (failure) => [failure?.kind, failure?.what, failure?.why, failure?.next, failure?.item].map(sortText);

// JSON keeps text apart from other types and from separators, so only entries with the same verdict compare equal.
function entrySortKey(entry) {
  const failures = Array.isArray(entry?.failures) ? entry.failures.map(failureKey) : '';
  const warnings = Array.isArray(entry?.warnings) ? entry.warnings.map(sortText) : '';
  return JSON.stringify([sortText(entry?.conclusion), sortText(entry?.details), failures, warnings]);
}

const sortEntries = (entries) => [...entries].sort((a, b) => COMPARE_TEXT(entrySortKey(a), entrySortKey(b)));

function processNamed(name, entries, { isRequired, item }, state) {
  if (!entries) {
    state.failures.push(failureFor('missing-result', { name, item }));
    state.detailParts.push(`${name}: missing`);
    return;
  }
  if (entries.length > 1) state.failures.push(failureFor('duplicate-result', { name, item }));
  for (const entry of sortEntries(entries)) {
    const problem = shapeProblem(entry);
    if (problem) {
      collectValidPayload(entry, state.failures, state.warnings);
      state.failures.push(failureFor('malformed-result', { name, detail: problem, item }));
      state.detailParts.push(`${name}: malformed`);
      continue;
    }
    state.failures.push(...entry.failures);
    state.warnings.push(...entry.warnings);
    if (entry.conclusion === 'skip' && isRequired) state.failures.push(failureFor('skipped-required', { name, item }));
    state.detailParts.push(entry.details ? `${name}: ${entry.conclusion} (${entry.details})` : `${name}: ${entry.conclusion}`);
  }
}

function validateRequired(required, item) {
  if (!Array.isArray(required) || required.length === 0) {
    return { names: [], failures: [failureFor('empty-required', { item })] };
  }
  const names = [...new Set(required.filter(isNonBlankString))];
  const malformed = names.length !== required.length;
  return { names, failures: malformed ? [failureFor('malformed-required', { item })] : [] };
}

function partitionResults(results, item) {
  const byName = new Map();
  const unnamed = [];
  if (!Array.isArray(results)) {
    return { byName, unnamed, failures: [failureFor('malformed-result', { name: 'results', detail: 'results must be an array', item })] };
  }
  for (const entry of results) {
    if (!isPlainObject(entry) || !isNonBlankString(entry.name)) unnamed.push(entry);
    else if (byName.has(entry.name)) byName.get(entry.name).push(entry);
    else byName.set(entry.name, [entry]);
  }
  return { byName, unnamed, failures: [] };
}

export function combineResults({ required, results, item } = {}) {
  if (!isNonBlankString(item) || SINGLE_LINE_BREAK.test(item)) {
    throw new TypeError('combineResults item must be a non-empty single-line string');
  }
  const req = validateRequired(required, item);
  const part = partitionResults(results, item);
  const state = { failures: [...req.failures, ...part.failures], warnings: [], detailParts: [] };
  const requiredSet = new Set(req.names);
  const extraNames = [...part.byName.keys()].filter((name) => !requiredSet.has(name)).sort(COMPARE_TEXT);
  for (const name of [...req.names, ...extraNames]) {
    processNamed(name, part.byName.get(name), { isRequired: requiredSet.has(name), item }, state);
  }
  for (const entry of sortEntries(part.unnamed)) {
    collectValidPayload(entry, state.failures, state.warnings);
    state.failures.push(failureFor('malformed-result', { name: '<unnamed>', detail: 'missing or invalid result name', item }));
  }
  return {
    conclusion: state.failures.length === 0 ? 'pass' : 'fail',
    failures: state.failures,
    warnings: state.warnings,
    details: state.detailParts.join('; '),
  };
}
