import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CONFIG_DIR = '.github/groundwork';
export const ISSUE_TYPES = ['Epic', 'Feature', 'Bug', 'Chore', 'Spike'];

const CONFIG_FILE = 'config.json';
const HOTSPOTS_FILE = 'hotspots.json';
const SCRIPTS_DIR_NAME = 'scripts';
const SUPPORTED_SCHEMA_VERSION = 1;
const APP_REF_PREFIX = 'app:';
const TOP_LEVEL_KEYS = [
  'schemaVersion', 'org', 'controlRepo', 'accounts', 'apps', 'trustedAuthors', 'labelActors',
  'deploy', 'limits', 'sizeExcludeGlobs', 'generatedGlobs', 'testIntegrity',
];
const OPTIONAL_KEYS = ['issueTypeLabels', 'legacyEpics', 'checks', 'protected', 'dependency', 'staleHours', 'failureAttempts'];
const BOUNDED_SETTINGS = {
  staleHours: { min: 1, max: 168, fallback: 4, why: 'a wrong age lists live work as dead or hides dead work' },
  failureAttempts: { min: 2, max: 5, fallback: 3, why: 'it sets when a worker stops retrying and asks the owner' },
};
const CHECKS_KEYS = ['required'];
const DEPENDENCY_KEYS = ['majorApproval'];
const MAJOR_APPROVALS = ['on', 'off'];
// Gate replaces these, so requiring one as a project check would block what Gate accepts.
const REPLACED_CHECKS = ['Check', 'test-integrity', 'PR metadata', 'pr-size'];
const LIMIT_KEYS = [
  'hierarchyDepth', 'hierarchyDepthWithIntermediate', 'subIssuesPerParent', 'prChangedLines',
  'prFiles', 'tasksPerWorker', 'draftLeaseMinutes', 'claimWithoutPrMinutes',
  'stateLines', 'journalLines', 'resumeLines',
];
// No longer read. Configs written before their removal still carry them.
const LEGACY_LIMIT_KEYS = ['activeWorkers', 'reviewRounds', 'sameFailureAttempts', 'ciReruns'];
const TEST_INTEGRITY_KEYS = ['testGlobs', 'testDeclarationPatterns', 'suppressionPatterns', 'thresholdGlobs'];
const REGEX_LISTS = ['testDeclarationPatterns', 'suppressionPatterns'];
const ACCOUNT_KEYS = ['owner', 'agent'];
const TRUSTED_AUTHOR_KEYS = ['actor', 'scope'];
const SCOPES = ['any', 'issues', 'pull-requests'];
const DEPLOY_MODES = ['scripts', 'none'];
const HOTSPOT_PATTERN = /[*?{}]/;

// groundwork's own settings: another project starts without them, on the loader's defaults.
export const GROUNDWORK_ONLY_KEYS = ['issueTypeLabels', 'legacyEpics', 'checks'];
export const withoutGroundworkOnlyKeys = (config) => Object.fromEntries(
  Object.entries(config).filter(([key]) => !GROUNDWORK_ONLY_KEYS.includes(key)),
);

/** @typedef {'owner'|'agent'|string} ActorRef   'owner', 'agent', 'app:<apps key>', or a literal login */
/** @typedef {{ actor: ActorRef, scope: 'any'|'issues'|'pull-requests' }} TrustedAuthor */
/** @typedef {{ hierarchyDepth: number, hierarchyDepthWithIntermediate: number, subIssuesPerParent: number,
 *   prChangedLines: number, prFiles: number, tasksPerWorker: number, draftLeaseMinutes: number,
 *   claimWithoutPrMinutes: number, stateLines: number, journalLines: number, resumeLines: number }} Limits */
/** @typedef {{ schemaVersion: 1, org: string, controlRepo: string,
 *   accounts: { owner: string, agent: string }, apps: Record<string, string>,
 *   trustedAuthors: TrustedAuthor[], labelActors: Record<string, ActorRef>,
 *   issueTypeLabels?: Record<string, import('./issue-model.mjs').IssueType>,
 *   deploy: 'scripts'|'none', limits: Limits, sizeExcludeGlobs: string[], generatedGlobs: string[],
 *   testIntegrity: { testGlobs: string[], testDeclarationPatterns: string[], suppressionPatterns: string[], thresholdGlobs: string[] },
 *   legacyEpics: number[], checks: { required: string[] }, protected: string[], dependency: { majorApproval: 'on'|'off' },
 *   staleHours: number, failureAttempts: number }} Config */
/** @typedef {{ name: string, paths: string[] }} Hotspot */

export class ConfigError extends Error {
  /**
   * @param {string} message one-line description
   * @param {string} [file] path of the offending file
   */
  constructor(message, file) {
    super(message.replace(/\s+/g, ' ').trim());
    this.name = 'ConfigError';
    this.file = file;
  }
}

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';
const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');
const isNonBlankList = (value) => Array.isArray(value) && value.every(isNonEmptyString);
const isUnique = (list) => new Set(list).size === list.length;
const isIssueNumber = (value) => Number.isSafeInteger(value) && value > 0;

function fail(file, message) {
  throw new ConfigError(`${path.basename(file)}: ${message}`, file);
}

async function readJson(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new ConfigError(`${path.basename(file)}: cannot read file (${error.message})`, file);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`${path.basename(file)}: invalid JSON (${error.message})`, file);
  }
}

function lowerLogin(login) {
  return login.trim().toLowerCase();
}

/** Trims, classifies `owner`, `agent` and `app:` case-insensitively, lower-cases literal logins; app keys keep their case. */
function canonicalActorRef(ref) {
  const trimmed = ref.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'owner' || lower === 'agent') return lower;
  if (lower.startsWith(APP_REF_PREFIX)) return APP_REF_PREFIX + trimmed.slice(APP_REF_PREFIX.length).trim();
  return lower;
}

function checkActorRef(file, ref, where, apps) {
  if (!isNonEmptyString(ref)) fail(file, `${where} must be a non-empty string`);
  const canonical = canonicalActorRef(ref);
  if (!canonical.startsWith(APP_REF_PREFIX)) return;
  const key = canonical.slice(APP_REF_PREFIX.length);
  if (!Object.hasOwn(apps, key)) fail(file, `${where} refers to unknown app "${key}"`);
}

function checkTopLevel(file, raw) {
  if (!isPlainObject(raw)) fail(file, 'top level must be an object');
  const unknown = Object.keys(raw).filter((key) => ![...TOP_LEVEL_KEYS, ...OPTIONAL_KEYS].includes(key));
  if (unknown.length > 0) fail(file, `unknown top-level key "${unknown[0]}"`);
  const missing = TOP_LEVEL_KEYS.filter((key) => !Object.hasOwn(raw, key));
  if (missing.length > 0) fail(file, `missing top-level key "${missing[0]}"`);
  if (raw.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    fail(file, `schemaVersion must be ${SUPPORTED_SCHEMA_VERSION}`);
  }
}

function checkStrings(file, raw) {
  if (!isNonEmptyString(raw.org)) fail(file, 'org must be a non-empty string');
  if (!isNonEmptyString(raw.controlRepo)) fail(file, 'controlRepo must be a non-empty string');
  if (!DEPLOY_MODES.includes(raw.deploy)) fail(file, `deploy must be one of ${DEPLOY_MODES.join(', ')}`);
  for (const key of ['sizeExcludeGlobs', 'generatedGlobs']) {
    if (!isStringArray(raw[key])) fail(file, `${key} must be an array of strings`);
  }
}

function checkAccountsAndApps(file, raw) {
  if (!isPlainObject(raw.accounts)) fail(file, 'accounts must be an object');
  const unknownAccount = Object.keys(raw.accounts).filter((key) => !ACCOUNT_KEYS.includes(key));
  if (unknownAccount.length > 0) fail(file, `unknown accounts key "${unknownAccount[0]}"`);
  for (const key of ['owner', 'agent']) {
    if (!isNonEmptyString(raw.accounts[key])) fail(file, `accounts.${key} must be a non-empty string`);
  }
  if (!isPlainObject(raw.apps)) fail(file, 'apps must be an object');
  for (const [key, slug] of Object.entries(raw.apps)) {
    if (!isNonEmptyString(slug)) fail(file, `apps.${key} must be a non-empty string`);
  }
}

function checkTrustedAuthors(file, raw) {
  if (!Array.isArray(raw.trustedAuthors)) fail(file, 'trustedAuthors must be an array');
  raw.trustedAuthors.forEach((entry, index) => {
    const where = `trustedAuthors[${index}]`;
    if (!isPlainObject(entry)) fail(file, `${where} must be an object`);
    const unknown = Object.keys(entry).filter((key) => !TRUSTED_AUTHOR_KEYS.includes(key));
    if (unknown.length > 0) fail(file, `${where} has unknown key "${unknown[0]}"`);
    checkActorRef(file, entry.actor, `${where}.actor`, raw.apps);
    if (!SCOPES.includes(entry.scope)) fail(file, `${where}.scope must be one of ${SCOPES.join(', ')}`);
  });
}

function checkLabelActors(file, raw) {
  if (!isPlainObject(raw.labelActors)) fail(file, 'labelActors must be an object');
  const seen = new Set();
  for (const [label, actor] of Object.entries(raw.labelActors)) {
    const folded = label.toLowerCase();
    if (seen.has(folded)) fail(file, `labelActors key "${label}" differs from another key only by case`);
    seen.add(folded);
    const star = label.indexOf('*');
    if (star !== -1 && star !== label.length - 1) {
      fail(file, `labelActors key "${label}" may only use "*" at the end`);
    }
    checkActorRef(file, actor, `labelActors["${label}"]`, raw.apps);
  }
}

// JSON.parse keeps the last of two equal keys, so only the raw text still shows a label written twice.
function writtenLabels(text) {
  const labels = [];
  let depth = 0, inMapping = false;
  for (const [token, string, colon] of text.matchAll(/("(?:\\.|[^"\\])*")(\s*:)?|[{}[\]]/g)) {
    if (!string) depth += '{['.includes(token) ? 1 : -1;
    else if (colon && depth === 1) inMapping = JSON.parse(string) === 'issueTypeLabels';
    else if (colon && depth === 2 && inMapping) labels.push(JSON.parse(string));
  }
  return labels;
}

async function checkIssueTypeLabels(file, raw) {
  if (!Object.hasOwn(raw, 'issueTypeLabels')) return;
  const refuse = (problem) => refuseSetting(file, 'issueTypeLabels', problem);
  if (!isPlainObject(raw.issueTypeLabels)) refuse('issueTypeLabels must be an object');
  const labels = Object.keys(raw.issueTypeLabels);
  const folded = labels.map((label) => label.toLowerCase());
  for (const label of labels) {
    if (label === '' || label !== label.trim()) refuse(`label "${label}" must be non-blank, without spaces at an end`);
    if (!ISSUE_TYPES.includes(raw.issueTypeLabels[label])) refuse(`label "${label}" must map to one of ${ISSUE_TYPES.join(', ')}`);
  }
  const clash = labels.find((_, index) => folded.indexOf(folded[index]) !== index);
  if (clash !== undefined) refuse(`label "${clash}" differs from another label only by case`);
  const written = writtenLabels(await readFile(file, 'utf8'));
  const twice = written.find((label, index) => written.indexOf(label) !== index);
  if (twice !== undefined) refuse(`label "${twice}" is written twice`);
}

function checkLimits(file, raw) {
  if (!isPlainObject(raw.limits)) fail(file, 'limits must be an object');
  const unknown = Object.keys(raw.limits).filter((key) => ![...LIMIT_KEYS, ...LEGACY_LIMIT_KEYS].includes(key));
  if (unknown.length > 0) fail(file, `unknown limits key "${unknown[0]}"`);
  const present = LEGACY_LIMIT_KEYS.filter((key) => Object.hasOwn(raw.limits, key));
  for (const key of [...LIMIT_KEYS, ...present]) {
    if (!Number.isInteger(raw.limits[key]) || raw.limits[key] < 0) {
      fail(file, `limits.${key} must be a non-negative integer`);
    }
  }
}

function checkTestIntegrity(file, raw) {
  const section = raw.testIntegrity;
  if (!isPlainObject(section)) fail(file, 'testIntegrity must be an object');
  const unknown = Object.keys(section).filter((key) => !TEST_INTEGRITY_KEYS.includes(key));
  if (unknown.length > 0) fail(file, `unknown testIntegrity key "${unknown[0]}"`);
  for (const key of TEST_INTEGRITY_KEYS) {
    if (!isStringArray(section[key])) fail(file, `testIntegrity.${key} must be an array of strings`);
  }
  for (const key of REGEX_LISTS) {
    for (const pattern of section[key]) {
      try {
        new RegExp(pattern);
      } catch {
        fail(file, `testIntegrity.${key} has a pattern that does not compile: ${pattern}`);
      }
    }
  }
}

function refuseBecause(file, key, { problem, why }) {
  fail(file, `WHAT: ${problem}. WHY: ${why}. `
    + `NEXT: fix ${key} in ${CONFIG_DIR}/${CONFIG_FILE} through a PR the owner reviews.`);
}

function refuseSetting(file, key, problem) {
  refuseBecause(file, key, { problem, why: 'Gate must not guess a setting that decides merges' });
}

function checkSection(file, raw, { key, known }) {
  if (!isPlainObject(raw[key])) refuseSetting(file, key, `${key} must be an object`);
  const unknown = Object.keys(raw[key]).filter((name) => !known.includes(name));
  if (unknown.length > 0) refuseSetting(file, key, `unknown ${key} key "${unknown[0]}"`);
}

function checkLegacyEpics(file, raw) {
  if (!Object.hasOwn(raw, 'legacyEpics')) return;
  const epics = raw.legacyEpics;
  if (Array.isArray(epics) && epics.every(isIssueNumber) && isUnique(epics)) return;
  refuseSetting(file, 'legacyEpics', 'legacyEpics must be an array of unique positive integers');
}

function checkRequiredName(file, name) {
  if (name !== name.trim()) refuseSetting(file, 'checks.required', `checks.required name "${name}" has spaces at an end`);
  if (REPLACED_CHECKS.includes(name)) refuseSetting(file, 'checks.required', `checks.required names "${name}", which Gate replaces`);
}

function checkRequiredChecks(file, raw) {
  if (!Object.hasOwn(raw, 'checks')) return;
  checkSection(file, raw, { key: 'checks', known: CHECKS_KEYS });
  const { required } = raw.checks;
  if (!isNonBlankList(required) || required.length === 0 || !isUnique(required)) {
    refuseSetting(file, 'checks.required', 'checks.required must be a non-empty array of unique, non-blank names');
  }
  for (const name of required) checkRequiredName(file, name);
}

function checkProtectedPaths(file, raw) {
  if (!Object.hasOwn(raw, 'protected') || isNonBlankList(raw.protected)) return;
  refuseSetting(file, 'protected', 'protected must be an array of non-blank paths');
}

function checkDependency(file, raw) {
  if (!Object.hasOwn(raw, 'dependency')) return;
  checkSection(file, raw, { key: 'dependency', known: DEPENDENCY_KEYS });
  const { majorApproval = 'on' } = raw.dependency;
  if (MAJOR_APPROVALS.includes(majorApproval)) return;
  refuseSetting(file, 'dependency.majorApproval', `dependency.majorApproval must be one of ${MAJOR_APPROVALS.join(', ')}`);
}

function checkBoundedSettings(file, raw) {
  for (const [key, { min, max, why }] of Object.entries(BOUNDED_SETTINGS)) {
    if (!Object.hasOwn(raw, key)) continue;
    if (Number.isInteger(raw[key]) && raw[key] >= min && raw[key] <= max) continue;
    refuseBecause(file, key, { problem: `${key} must be an integer from ${min} to ${max}`, why });
  }
}

function normalize(raw) {
  return {
    ...raw,
    limits: Object.fromEntries(Object.entries(raw.limits).filter(([key]) => !LEGACY_LIMIT_KEYS.includes(key))),
    accounts: { owner: lowerLogin(raw.accounts.owner), agent: lowerLogin(raw.accounts.agent) },
    apps: Object.fromEntries(Object.entries(raw.apps).map(([key, slug]) => [key, lowerLogin(slug)])),
    trustedAuthors: raw.trustedAuthors.map((entry) => ({ ...entry, actor: canonicalActorRef(entry.actor) })),
    labelActors: Object.fromEntries(
      Object.entries(raw.labelActors).map(([label, actor]) => [label, canonicalActorRef(actor)]),
    ),
    legacyEpics: raw.legacyEpics ?? [],
    checks: raw.checks ?? { required: [] },
    protected: raw.protected ?? [],
    dependency: { majorApproval: 'on', ...raw.dependency },
    staleHours: raw.staleHours ?? BOUNDED_SETTINGS.staleHours.fallback,
    failureAttempts: raw.failureAttempts ?? BOUNDED_SETTINGS.failureAttempts.fallback,
  };
}

/**
 * @param {{ root: string }} options
 * @returns {Promise<Config>}
 */
export async function loadConfig({ root }) {
  const file = path.join(root, CONFIG_DIR, CONFIG_FILE);
  const raw = await readJson(file);
  if (raw === undefined) throw new ConfigError(`${CONFIG_FILE}: file not found`, file);
  checkTopLevel(file, raw);
  checkStrings(file, raw);
  checkAccountsAndApps(file, raw);
  checkTrustedAuthors(file, raw);
  checkLabelActors(file, raw);
  await checkIssueTypeLabels(file, raw);
  checkLimits(file, raw);
  checkTestIntegrity(file, raw);
  checkLegacyEpics(file, raw);
  checkRequiredChecks(file, raw);
  checkProtectedPaths(file, raw);
  checkDependency(file, raw);
  checkBoundedSettings(file, raw);
  return normalize(raw);
}

function hotspotSuggestion(entry, patternIndex) {
  const literal = entry.slice(0, patternIndex);
  const slash = Math.max(0, literal.lastIndexOf('/'));
  const directory = path.posix.normalize(literal.slice(0, slash)).replace(/^\//, '');
  if (directory === '' || directory === '.' || directory.startsWith('..') || directory.startsWith('!')) {
    return 'list exact paths or directory prefixes';
  }
  return `write "${directory}" or list exact paths`;
}

function checkHotspotPaths(file, hotspot, hotspotIndex) {
  for (const [pathIndex, entry] of hotspot.paths.entries()) {
    const where = `hotspot "${hotspot.name}" hotspots[${hotspotIndex}].paths[${pathIndex}]`;
    if (entry.trim() === '') {
      fail(file, `${where} is empty or whitespace-only; write an exact path or directory prefix`);
    }
    const pattern = HOTSPOT_PATTERN.exec(entry);
    if (pattern) {
      fail(file, `${where} "${entry}" contains "${pattern[0]}"; hotspot paths match literally, not as globs; ${hotspotSuggestion(entry, pattern.index)}`);
    }
  }
}

/**
 * @param {{ root: string }} options
 * @returns {Promise<Hotspot[]>}
 */
export async function loadHotspots({ root }) {
  const file = path.join(root, CONFIG_DIR, HOTSPOTS_FILE);
  const raw = await readJson(file);
  if (raw === undefined) return [];
  if (!isPlainObject(raw) || raw.schemaVersion !== SUPPORTED_SCHEMA_VERSION || !Array.isArray(raw.hotspots)) {
    fail(file, `must be { "schemaVersion": ${SUPPORTED_SCHEMA_VERSION}, "hotspots": [...] }`);
  }
  raw.hotspots.forEach((hotspot, index) => {
    const valid = isPlainObject(hotspot) && isNonEmptyString(hotspot.name) && isStringArray(hotspot.paths);
    if (!valid) fail(file, `hotspots[${index}] must be { name: string, paths: string[] }`);
    checkHotspotPaths(file, hotspot, index);
  });
  return raw.hotspots;
}

/**
 * Repository root for a module at `scripts/<dir>/<file>.mjs` or `scripts/<file>.mjs`.
 * @param {string} scriptUrl `import.meta.url` of the calling module
 * @returns {string}
 */
export function repoRoot(scriptUrl) {
  let directory;
  try {
    directory = path.dirname(fileURLToPath(scriptUrl));
  } catch {
    throw new ConfigError(`not a file: URL: ${scriptUrl}`);
  }
  while (path.basename(directory) !== SCRIPTS_DIR_NAME) {
    const parent = path.dirname(directory);
    if (parent === directory) throw new ConfigError(`no "${SCRIPTS_DIR_NAME}" directory above ${scriptUrl}`);
    directory = parent;
  }
  return path.dirname(directory);
}
