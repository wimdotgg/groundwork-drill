import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { CONFIG_DIR, loadConfig, repoRoot } from './lib/config.mjs';
import { GitHubError, apiPath, createClient, currentRepo, repoFromEnv } from './lib/github.mjs';

/** @typedef {import('./lib/github.mjs').GitHubClient} GitHubClient */
/** @typedef {{ path: string, mode: string, sha: string }} TreeBlob */
/** @typedef {{ content: Buffer, executable: boolean }} FileWrite */

const execFileAsync = promisify(execFile);

/** Kit paths (spec 13.1): directory prefixes end in `/`, `*` matches within one path segment. */
export const KIT_PATHS = [
  '.github/ISSUE_TEMPLATE/',
  '.github/pull_request_template.md',
  '.github/groundwork/templates/',
  '.github/groundwork/rulesets/epic-branches.json',
  '.github/workflows/issue-format.yml',
  '.github/workflows/pr-metadata.yml',
  '.github/workflows/protected-labels.yml',
  '.github/workflows/plan-lint.yml',
  '.github/workflows/release-please.yml',
  '.github/workflows/failure-alert.yml',
  '.github/workflows/gate.yml',
  '.github/workflows/gate-signal.yml',
  '.github/workflows/gate-sweep.yml',
  '.github/workflows/gate-sweep-pr.yml',
  '.github/workflows/release-sweep.yml',
  'scripts/agent/',
  'scripts/human/',
  'scripts/admin/',
  'scripts/ci/',
  'scripts/gate/',
  'scripts/lib/',
  'scripts/gw.mjs',
  'scripts/gw.test.mjs',
  'scripts/kit-update.mjs',
  'scripts/kit-update.test.mjs',
  '.claude/skills/groundwork-*/',
];

/**
 * Paths under a `KIT_PATHS` pattern that stay in the control repo (`[control]`, spec 13.1). Listed here, not imported
 * from `CONTROL_PATHS`, because `scripts/groundwork/` never reaches a project; a test there keeps them in step. A copy a
 * project already holds is removed on update.
 */
export const KIT_EXCLUDED_PATHS = ['.claude/skills/groundwork-setup/'];

/** Copied only while the project's file equals the old tag's; else reported in `skipped`. */
export const UNMODIFIED_ONLY_PATHS = ['.github/dependabot.yml', '.claude/settings.json', 'AGENTS.md', 'CLAUDE.md'];

/** Copied only into a project that has no such file; an existing one is never touched. */
export const CREATE_ONLY_PATHS = ['.github/workflows/deploy.yml'];

// Mirrors GROUNDWORK_ONLY_KEYS in scripts/lib/config.mjs (#382). Not imported: a project's first update can run this
// script beside its old config.mjs.
const GROUNDWORK_ONLY_KEYS = ['issueTypeLabels', 'legacyEpics', 'checks'];
const CREDENTIALS_IN_URL = /(\w+:\/\/)[^\s/]+@/g;
// Git reads a path argument as a pattern, so `[a].mjs` would also name a project's `a.mjs`.
const LITERAL_PATHS = '--literal-pathspecs';
const TAG_PATTERN = /^v(\d+)\.(\d+)\.(\d+)$/;
const BRANCH_PATTERN = /^issue\/\d+$/;
const KIT_VERSION_PATH = `${CONFIG_DIR}/kit-version.txt`;
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const KEPT_FILES_PATH = `${CONFIG_DIR}/kept-files.json`;
const KEPT_FILES_SCHEMA = 1;
const CUTOVER_PATH = `${CONFIG_DIR}/gate-cutover.json`;
const CUTOVER_SCHEMA = 1;
const CUTOVER_ISSUE_TYPE = 'Chore';
const DELETIONS_FLAG = '--allow-deletions';
const GATE_STEPS = '"Gate in a project" in docs/setup.md of the control repository';
const DELETIONS_NEXT = `These files go only after this project's Gate cutover. Finish the Chore for it (${GATE_STEPS}), which records itself in ${CUTOVER_PATH}, then rerun with ${DELETIONS_FLAG}`;
const NEVER_KEPT_PATHS = [KIT_VERSION_PATH, CONFIG_PATH, KEPT_FILES_PATH];
const MAIN_RULESET_PATH = `${CONFIG_DIR}/rulesets/main.json`;
const EPIC_RULESET_PATH = `${CONFIG_DIR}/rulesets/epic-branches.json`;
// The names that scripts/gate/post.mjs posts. Not imported: a project's first update can run this script without it.
const GATE_CHECK = 'Gate';
const GATE_EPIC_CHECK = 'Gate (epic)';
const EPIC_RULESET_HELD = `${EPIC_RULESET_PATH}: not written, because it requires ${GATE_EPIC_CHECK} and this project's rulesets/main.json does not require Gate yet. When Gate has passed a pull request here, take rulesets/main.json from the control repository in a PR; the next update to a newer release then writes this file`;
const CODEOWNERS_PATH = '.github/CODEOWNERS';
const REGULAR_MODE = '100644';
const EXECUTABLE_MODE = '100755';
const USAGE = `usage: kit-update.mjs <vX.Y.Z> [${DELETIONS_FLAG}] [--json]`;
const MAX_TAG_DEREFERENCES = 5;
const KIT_PATH_MATCHERS = KIT_PATHS.map(toMatcher);
const WORKFLOWS_DIR = '.github/workflows';
const GATE_WORKFLOW_PATH = `${WORKFLOWS_DIR}/gate.yml`;
const GATE_ARRIVED = `${GATE_WORKFLOW_PATH}: Gate arrived switched off; the owner's steps to switch it on are under ${GATE_STEPS}`;
const CI_WORKFLOW_PATH = `${WORKFLOWS_DIR}/ci.yml`;
const LOCAL_REFERENCE = /\.\/\.github\/workflows\/(reusable-[\w-]+\.yml)([ \t]*# zizmor: ignore\[self-repository\][^\r\n]*)?/g;

export class KitUpdateRefusal extends Error {}

function toMatcher(pattern) {
  const source = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
  return new RegExp(pattern.endsWith('/') ? `^${source}` : `^${source}$`);
}

function isExcludedPath(filePath) {
  return KIT_EXCLUDED_PATHS.some((excluded) => filePath.startsWith(excluded));
}

/** @param {string} filePath */
export function isKitPath(filePath) {
  if (isExcludedPath(filePath)) return false;
  return KIT_PATH_MATCHERS.some((matcher) => matcher.test(filePath));
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Three-way merge by key, recursing into objects; arrays are values. A key equal to base takes theirs, a key the
 * project changed or deleted keeps ours, a key only in theirs is added.
 * @param {{ base: object, ours: object, theirs: object }} versions
 * @returns {object}
 */
export function mergeConfig({ base, ours, theirs }) {
  const merged = {};
  for (const key of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
    const value = mergeValue({ base: base[key], ours: ours[key], theirs: theirs[key] });
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

function mergeValue({ base, ours, theirs }) {
  const bothObjects = isPlainObject(ours) && isPlainObject(theirs);
  if (bothObjects && (base === undefined || isPlainObject(base))) return mergeConfig({ base: base ?? {}, ours, theirs });
  return sameValue(ours, base) ? theirs : ours;
}

/** `mergeConfig` without groundwork's own keys, so a project never gains them and never loses its own. */
export function mergeProjectConfig({ base, ours, theirs }) {
  const shared = (config) => Object.fromEntries(Object.entries(config).filter(([key]) => !GROUNDWORK_ONLY_KEYS.includes(key)));
  return mergeConfig({ base: shared(base), ours, theirs: shared(theirs) });
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Points every existing `uses: [quote]<org>/<controlRepo>/.github/workflows/reusable-*.yml@<ref>[quote]` at the tag's
 * commit with the tag as the trailing comment (spec 8.6), as `bootstrap` writes it. Any other trailing comment on a
 * pin is replaced. Other `uses:` lines, local `./.github/...` references included, are left alone.
 * @param {{ text: string, org: string, controlRepo: string, tag: string, tagSha: string }} options
 * @returns {string}
 */
export function rewritePins({ text, org, controlRepo, tag, tagSha }) {
  const existingPin = new RegExp(
    `(uses:[ \\t]*)(["']?)(${escapeRegExp(org)}/${escapeRegExp(controlRepo)}/\\.github/workflows/reusable-[\\w-]+\\.yml)@[^\\s#"']+\\2[ \\t]*(#[^\\r\\n]*)?`,
    'gi',
  );
  return text.replace(existingPin, `$1$2$3@${tagSha}$2 # ${tag}`);
}

/** The tag's own `ci.yml` calls the reusable workflows locally; `bootstrap` writes them as pins, and so does this. */
function pinLocalReferences({ text, org, controlRepo, tag, tagSha }) {
  return text.replace(
    LOCAL_REFERENCE,
    (_match, name) => `${org}/${controlRepo}/.github/workflows/${name}@${tagSha} # ${tag}`,
  );
}

/** @returns {string} the blob SHA git computes for `content` */
function gitBlobSha(content) {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

function parseTag(tag) {
  const match = TAG_PATTERN.exec(tag ?? '');
  return match ? match.slice(1).map(Number) : null;
}

function compareTags(left, right) {
  const [leftParts, rightParts] = [parseTag(left), parseTag(right)];
  const index = leftParts.findIndex((part, position) => part !== rightParts[position]);
  return index === -1 ? 0 : leftParts[index] - rightParts[index];
}

/** Whether `content` is the tag's blob, byte for byte or after CRLF became LF (a Windows checkout). */
function matchesBlob(content, entry) {
  if (entry === undefined) return false;
  const unix = Buffer.from(content.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
  return [content, unix].some((candidate) => gitBlobSha(candidate) === entry.sha);
}

async function lstatOrNull(target) {
  try {
    return await lstat(target);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Never follows a link. "other" (a link, a directory at a file path, a file as a parent) is never read or written through.
 * @returns {Promise<{ state: 'missing' | 'other' } | { state: 'file', content: Buffer, mode: number }>}
 */
async function inspectLocal(root, filePath) {
  const segments = filePath.split('/');
  for (let length = 1; length < segments.length; length += 1) {
    const parent = await lstatOrNull(path.join(root, ...segments.slice(0, length)));
    if (parent === null) return { state: 'missing' };
    if (!parent.isDirectory()) return { state: 'other' };
  }
  const target = path.join(root, filePath);
  const info = await lstatOrNull(target);
  if (info === null) return { state: 'missing' };
  if (!info.isFile()) return { state: 'other' };
  return { state: 'file', content: await readFile(target), mode: info.mode & 0o777 };
}

async function readLocal(root, filePath) {
  const local = await inspectLocal(root, filePath);
  return local.state === 'file' ? local.content : null;
}

function controlPath({ org, controlRepo }, suffix) {
  return `/repos/${encodeURIComponent(org)}/${encodeURIComponent(controlRepo)}/${suffix}`;
}

async function resolveTagCommit(client, control, tag) {
  const { data } = await client.request('GET', controlPath(control, `git/ref/tags/${encodeURIComponent(tag)}`), { okStatuses: [404] });
  if (data?.object === undefined) throw new KitUpdateRefusal(`tag ${tag} does not exist in ${control.org}/${control.controlRepo}`);
  let target = data.object;
  for (let depth = 0; depth < MAX_TAG_DEREFERENCES && target?.type === 'tag'; depth += 1) {
    ({ data: { object: target } } = await client.request('GET', controlPath(control, `git/tags/${target.sha}`)));
  }
  if (target?.type !== 'commit') throw new GitHubError(`tag ${tag} does not resolve to a commit`);
  return target.sha;
}

function requireInsideRoot(root, entryPath) {
  const relative = path.relative(root, path.resolve(root, entryPath));
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new KitUpdateRefusal(`tree path ${entryPath} leaves the project`);
}

/** @returns {Promise<Map<string, TreeBlob>>} the regular files of the tag's tree by path; symlinks are dropped */
async function readTree({ client, control, root, commitSha }) {
  const { data } = await client.request('GET', controlPath(control, `git/trees/${commitSha}`), { query: { recursive: 1 } });
  if (data?.truncated) throw new GitHubError(`tree at ${commitSha} is truncated`);
  const files = data.tree.filter((entry) => entry.type === 'blob' && [REGULAR_MODE, EXECUTABLE_MODE].includes(entry.mode));
  for (const { path: entryPath } of files) requireInsideRoot(root, entryPath);
  return new Map(files.map(({ path: entryPath, mode, sha }) => [entryPath, { path: entryPath, mode, sha }]));
}

async function readBlob(client, control, entry) {
  const { data } = await client.request('GET', controlPath(control, `git/blobs/${entry.sha}`));
  return Buffer.from(data.content, 'base64');
}

/** `gh` names the repository of the current directory, so elsewhere it would answer with another project's list. */
async function projectRepository({ root, env }) {
  if (env.GITHUB_REPOSITORY) return repoFromEnv(env);
  const fromRoot = path.relative(root, process.cwd());
  if (fromRoot.split(path.sep)[0] === '..' || path.isAbsolute(fromRoot)) throw new KitUpdateRefusal(`run it from inside ${root}`);
  return currentRepo(env);
}

function decodeJsonFile(data) {
  if (data?.type !== 'file' || data.encoding !== 'base64') throw new Error('it is not a readable file');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(data.content, 'base64'))) ?? {};
}

function decodeKeptFiles(data) {
  const { schemaVersion, kept } = decodeJsonFile(data);
  if (schemaVersion !== KEPT_FILES_SCHEMA || !Array.isArray(kept)) throw new Error(`it needs schemaVersion ${KEPT_FILES_SCHEMA} and a kept array`);
  return kept;
}

const isPlainPath = (filePath) =>
  typeof filePath === 'string' && !/[\\:]/.test(filePath) && filePath.split('/').every((segment) => !['', '.', '..'].includes(segment));

// Two spellings that differ only in case are one file on Windows and macOS, so either one keeps it.
const pathKey = (filePath) => filePath.toLowerCase();

/** GitHub also answers 404 to a token that may not see the repository, and then a list could exist. */
async function requireNoList({ client, repoRef, root }) {
  if ((await inspectLocal(root, KEPT_FILES_PATH)).state !== 'missing') {
    throw new KitUpdateRefusal(`${KEPT_FILES_PATH} is on this branch but not on the default branch; merge it there first, then rerun`);
  }
  const { status } = await client.request('GET', apiPath('/repos/{owner}/{repo}', repoRef), { okStatuses: [404] });
  if (status !== 404) return;
  throw new KitUpdateRefusal(`cannot read ${repoRef.owner}/${repoRef.repo} with this token, so ${KEPT_FILES_PATH} may exist; give it access, then rerun`);
}

/**
 * Reads the default branch, so that a pull request cannot un-keep a file before the owner merged it.
 * @returns {Promise<Set<string>>} the path keys of the files that the project keeps; empty without a list
 */
async function readKeptPaths({ client, repoRef, root }) {
  const { status, data } = await client.request('GET', apiPath(`/repos/{owner}/{repo}/contents/${KEPT_FILES_PATH}`, repoRef), { okStatuses: [404] });
  if (status === 404) {
    await requireNoList({ client, repoRef, root });
    return new Set();
  }
  let kept;
  try {
    kept = decodeKeptFiles(data);
  } catch (error) {
    throw new KitUpdateRefusal(`${KEPT_FILES_PATH} on the default branch cannot be used: ${error.message}`, { cause: error });
  }
  const invalid = kept.filter((filePath) => !isPlainPath(filePath) || NEVER_KEPT_PATHS.includes(pathKey(filePath)));
  if (invalid.length === 0) return new Set(kept.map(pathKey));
  throw new KitUpdateRefusal(`${KEPT_FILES_PATH} on the default branch names what a project cannot keep: ${JSON.stringify(invalid)}`);
}

function decodeCutover(data) {
  const { schemaVersion, issue } = decodeJsonFile(data);
  if (schemaVersion !== CUTOVER_SCHEMA || !Number.isSafeInteger(issue)) throw new Error(`it needs schemaVersion ${CUTOVER_SCHEMA} and an issue number`);
  return issue;
}

/**
 * A tag says nothing about the project, so the proof is a record that the owner merged and the closed Chore it links.
 * @returns {Promise<string|null>} what is missing, or null once the cutover is done
 */
async function findCutoverGap({ client, repoRef, config }) {
  const { status, data } = await client.request('GET', apiPath(`/repos/{owner}/{repo}/contents/${CUTOVER_PATH}`, repoRef), { okStatuses: [404] });
  if (status === 404) return `${CUTOVER_PATH} is not on the default branch`;
  let number;
  try {
    number = decodeCutover(data);
  } catch (error) {
    return `${CUTOVER_PATH} on the default branch cannot be used: ${error.message}`;
  }
  const { data: issue } = await client.request('GET', apiPath('/repos/{owner}/{repo}/issues/{number}', { ...repoRef, number }), { okStatuses: [404] });
  const isDone = issue?.state === 'closed' && issue.state_reason === 'completed' && !issue.pull_request;
  if (!isDone) return `the Chore #${number} is not closed as completed`;
  // Loaded late: a project's first update can run this script beside a library without this export.
  const { resolveIssueType } = await import('./lib/issue-model.mjs');
  return resolveIssueType(issue, config) === CUTOVER_ISSUE_TYPE ? null : `#${number} in ${CUTOVER_PATH} is not a Chore`;
}

/** Runs after the audit, which sorted out what stays, and before the first write. */
async function requireDeletionsAllowed({ client, repoRef, config, audit, allowDeletions }) {
  const untracked = audit.untrackedRemovals.map(({ filePath }) => filePath);
  const deletions = [...audit.trackedRemovals, ...untracked].filter(isKitPath).sort();
  if (deletions.length === 0) return;
  const gap = allowDeletions ? await findCutoverGap({ client, repoRef, config }) : `${DELETIONS_FLAG} was not given`;
  if (gap === null) return;
  const lines = deletions.map((filePath) => `  ${filePath}`);
  throw new KitUpdateRefusal([`Nothing was changed: ${gap}, and this update would delete kit files:`, ...lines, DELETIONS_NEXT].join('\n'));
}

/** Takes the kept files out of a finished plan, before the audit, and returns those that the update would have touched. */
function dropKept(keptPaths, { writes, removals, skipped }) {
  const kept = [...new Set([...writes.keys(), ...removals, ...skipped])].filter((filePath) => keptPaths.has(pathKey(filePath))).sort();
  for (const filePath of kept) writes.delete(filePath);
  return { kept, dueRemovals: removals.filter((filePath) => !kept.includes(filePath)) };
}

/**
 * Whether the project's copy of a file may be overwritten: kit paths always, the create-only files when absent, the
 * unmodified-only files while they still equal the old tag's.
 * @returns {{ copy: boolean, skipped: boolean }}
 */
function classify({ filePath, local, oldTree }) {
  if (isKitPath(filePath)) return { copy: true, skipped: false };
  if (CREATE_ONLY_PATHS.includes(filePath)) return { copy: local.state === 'missing', skipped: false };
  if (!UNMODIFIED_ONLY_PATHS.includes(filePath)) return { copy: false, skipped: false };
  const oldEntry = oldTree.get(filePath);
  const untouched = local.state === 'missing' ? oldEntry === undefined : local.state === 'file' && matchesBlob(local.content, oldEntry);
  return { copy: untouched, skipped: !untouched };
}

function parseJsonOrNull(content) {
  try {
    return JSON.parse(content.toString('utf8'));
  } catch {
    return null;
  }
}

/** A missing file, invalid JSON or another shape requires nothing. */
function requiresCheck(content, name) {
  const { rules } = (content && parseJsonOrNull(content)) ?? {};
  return [rules].flat()
    .flatMap((rule) => rule?.parameters?.required_status_checks)
    .some((check) => check?.context === name);
}

/** Without Gate in the project, a ruleset that requires `Gate (epic)` would block every merge into `epic/*`. */
async function holdEpicRuleset({ root, writes, skipped, notices }) {
  const incoming = writes.get(EPIC_RULESET_PATH);
  if (!incoming || !requiresCheck(incoming.content, GATE_EPIC_CHECK)) return;
  if (requiresCheck(await readLocal(root, MAIN_RULESET_PATH), GATE_CHECK)) return;
  writes.delete(EPIC_RULESET_PATH);
  skipped.push(EPIC_RULESET_PATH);
  notices.push(EPIC_RULESET_HELD);
}

async function planFileWrites({ client, control, root, oldTree, newTree }) {
  /** @type {Map<string, FileWrite>} */
  const writes = new Map();
  const skipped = [];
  for (const entry of newTree.values()) {
    const local = await inspectLocal(root, entry.path);
    const { copy, skipped: wasSkipped } = classify({ filePath: entry.path, local, oldTree });
    if (wasSkipped) skipped.push(entry.path);
    if (!copy || (local.state === 'file' && gitBlobSha(local.content) === entry.sha)) continue;
    writes.set(entry.path, { content: await readBlob(client, control, entry), executable: entry.mode === EXECUTABLE_MODE });
  }
  const notices = [];
  await holdEpicRuleset({ root, writes, skipped, notices });
  const removals = [];
  for (const filePath of new Set([...oldTree.keys(), ...newTree.keys()])) {
    const stale = isKitPath(filePath) ? oldTree.has(filePath) && !newTree.has(filePath) : isExcludedPath(filePath);
    if (stale && (await inspectLocal(root, filePath)).state !== 'missing') removals.push(filePath);
  }
  return { writes, removals, skipped, notices };
}

async function planConfigMerge({ client, control, root, oldTree, newTree }) {
  const oursText = (await readLocal(root, CONFIG_PATH)).toString('utf8');
  const ours = JSON.parse(oursText);
  const readTagVersion = async (tree) => {
    if (!tree.has(CONFIG_PATH)) return {};
    return JSON.parse((await readBlob(client, control, tree.get(CONFIG_PATH))).toString('utf8'));
  };
  const [base, theirs] = [await readTagVersion(oldTree), await readTagVersion(newTree)];
  const notices = GROUNDWORK_ONLY_KEYS.filter((key) => key in theirs && !(key in ours)).map(
    (key) => `${CONFIG_PATH}: ${key} was left out because it holds groundwork's own values; copy it by hand if your project needs it`,
  );
  const merged = mergeProjectConfig({ base, ours, theirs });
  if (sameValue(merged, ours)) return { write: null, notices };
  return { write: { content: Buffer.from(`${JSON.stringify(merged, null, 2)}\n`), executable: false }, notices };
}

function codeOwnerPatterns(content) {
  const rules = (content ?? '').toString().split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
  return rules.map((rule) => rule.split(/\s+/)[0]);
}

/** The file is the project's own, so the update only names the patterns that are new in the kit. */
async function listMissingOwnerLines({ client, control, root, oldTree, newTree }) {
  const readTag = async (tree) => codeOwnerPatterns(tree.has(CODEOWNERS_PATH) ? await readBlob(client, control, tree.get(CODEOWNERS_PATH)) : null);
  const known = [...await readTag(oldTree), ...codeOwnerPatterns(await readLocal(root, CODEOWNERS_PATH))];
  const missing = (await readTag(newTree)).filter((pattern) => !known.includes(pattern));
  if (missing.length === 0) return [];
  return [`${CODEOWNERS_PATH}: add a line with the owner for ${missing.join(', ')} in this pull request; the kit's tests and Gate expect them`];
}

/** Copies the tag's `ci.yml` with its local reusable-workflow references pinned, as `bootstrap` writes it (13.1). */
async function planCiWorkflow({ client, control, root, newTree, writes, pinTarget }) {
  if (!newTree.has(CI_WORKFLOW_PATH)) return;
  const original = await readBlob(client, control, newTree.get(CI_WORKFLOW_PATH));
  const content = Buffer.from(pinLocalReferences({ text: original.toString('utf8'), ...pinTarget }));
  const local = await inspectLocal(root, CI_WORKFLOW_PATH);
  if (local.state === 'file' && content.equals(local.content)) return;
  writes.set(CI_WORKFLOW_PATH, { content, executable: newTree.get(CI_WORKFLOW_PATH).mode === EXECUTABLE_MODE });
}

/** Rewrites the pins of every project workflow, on top of the copy this run already plans for it. */
async function planPinRewrites({ root, writes, removals, pinTarget }) {
  const directory = path.join(root, WORKFLOWS_DIR);
  // A link or file in its place is not listed; a planned write under it is refused by the audit.
  if (!(await lstatOrNull(directory))?.isDirectory()) return;
  const names = (await readdir(directory)).filter((name) => name.endsWith('.yml'));
  for (const name of names) {
    const filePath = `${WORKFLOWS_DIR}/${name}`;
    if (removals.includes(filePath)) continue;
    const planned = writes.get(filePath);
    const current = planned?.content ?? (await readLocal(root, filePath));
    if (current === null) continue;
    const rewritten = Buffer.from(rewritePins({ text: current.toString('utf8'), ...pinTarget }));
    if (rewritten.equals(current)) continue;
    writes.set(filePath, { content: rewritten, executable: planned?.executable ?? false });
  }
}

/** `wx` fails on anything that turned up since the audit, so rollback only removes what this run opened. */
async function createFile(target, content, createdTargets) {
  await using file = await open(target, 'wx');
  createdTargets.push(target);
  await file.writeFile(content);
}

async function applyPlan({ root, writes, trackedRemovals, createdPaths, createdTargets }) {
  for (const [filePath, { content, executable }] of writes) {
    const target = path.join(root, filePath);
    await mkdir(path.dirname(target), { recursive: true });
    if (createdPaths.includes(filePath)) await createFile(target, content, createdTargets);
    else await writeFile(target, content);
    if (executable) await chmod(target, 0o755);
  }
  for (const filePath of trackedRemovals) await rm(path.join(root, filePath));
}

async function requireCleanIssueBranch(git) {
  const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  if (!BRANCH_PATTERN.test(branch)) throw new KitUpdateRefusal(`run on an issue/N branch, not ${branch}`);
  const status = await git(['status', '--porcelain', '--untracked-files=all']);
  if (status.trim() !== '') throw new KitUpdateRefusal('working tree has uncommitted changes');
  return branch;
}

async function isAheadOfRemote(git, branch) {
  const remoteRef = `refs/remotes/origin/${branch}`;
  // Without a remote-tracking ref nothing says the commit is on the remote, and pushing an up-to-date branch is a no-op.
  if ((await git(['for-each-ref', '--format=%(objectname)', remoteRef])).trim() === '') return true;
  return Number((await git(['rev-list', '--count', `${remoteRef}..HEAD`])).trim()) > 0;
}

/** `git ls-files -v` tag by path; a path with no entry is untracked. Never lists the whole index (output limit). */
async function trackedTags(git, filePaths) {
  if (filePaths.length === 0) return new Map();
  const listing = await git([LITERAL_PATHS, 'ls-files', '-v', '-z', '--', ...filePaths]);
  return new Map(listing.split('\0').filter(Boolean).map((entry) => [entry.slice(2), entry[0]]));
}

const blockedConflict = (filePath) => `${filePath}: a directory, link or other non-file is in the way; move it away, then rerun`;

function refusal(conflicts) {
  const lines = [...conflicts].sort().map((line) => `  ${line}`);
  return new KitUpdateRefusal(['Nothing was changed. Fix these conflicts, then rerun:', ...lines].join('\n'));
}

/** Checked before anything reads them: a directory or link there would fail as a bare read error or be followed. */
async function requireRegularStateFiles(root) {
  const conflicts = [];
  for (const filePath of [CONFIG_PATH, KIT_VERSION_PATH]) {
    if ((await inspectLocal(root, filePath)).state === 'other') conflicts.push(blockedConflict(filePath));
  }
  if (conflicts.length > 0) throw refusal(conflicts);
}

/** Each path with what the disk, Git and the two tags say about it. */
async function describePaths({ root, git, filePaths, trees }) {
  const files = await Promise.all(filePaths.map(async (filePath) => ({ filePath, local: await inspectLocal(root, filePath) })));
  const gitTags = await trackedTags(git, files.filter(({ local }) => local.state === 'file').map(({ filePath }) => filePath));
  return files.map(({ filePath, local }) => ({
    filePath,
    local,
    gitTag: gitTags.get(filePath),
    isKitContent: local.state === 'file' && [trees.baselines, trees.newTree].some((tree) => matchesBlob(local.content, tree.get(filePath))),
    isInOldTree: trees.baselines.has(filePath),
    isInNewTree: trees.newTree.has(filePath),
  }));
}

/** Any tag but `H` (skip-worktree, assume-unchanged) means `status` would not have shown a local edit. */
const isHidden = ({ gitTag }) => gitTag !== undefined && gitTag !== 'H';
const hiddenConflict = (filePath) =>
  `${filePath}: Git hides local edits to it; run git update-index --no-skip-worktree --no-assume-unchanged ${filePath}, then rerun`;

function noteProjectEdit(audit, { filePath, isInOldTree, isKitContent }, action) {
  if (!isInOldTree || isKitContent) return;
  audit.notices.push(
    `${filePath}: you had changed it and this update ${action} it; your version is in the parent commit, so restore it with git show HEAD~1:${filePath}`,
  );
}

function auditWrite(audit, file) {
  const { filePath, local, gitTag, isKitContent, isInOldTree, isInNewTree } = file;
  if (local.state === 'missing') audit.createdPaths.push(filePath);
  else if (local.state === 'other') audit.conflicts.push(blockedConflict(filePath));
  else if (isHidden(file)) audit.conflicts.push(hiddenConflict(filePath));
  else if (gitTag === undefined && !isKitContent) {
    audit.conflicts.push(`${filePath}: untracked file that matches neither tag; commit it or move it away, then rerun`);
  } else if (gitTag === undefined) audit.restorePoints.push({ filePath, content: local.content, mode: local.mode });
  else if (isKitPath(filePath) && isInNewTree && !isInOldTree && !isKitContent) {
    audit.conflicts.push(`${filePath}: tracked file the kit now uses under this name; rename it, commit, then rerun`);
  } else if (isInNewTree && (isKitPath(filePath) || filePath === CI_WORKFLOW_PATH)) noteProjectEdit(audit, file, 'replaced');
}

function auditRemoval(audit, file) {
  const { filePath, local, gitTag, isKitContent } = file;
  if (local.state === 'other') {
    audit.notices.push(`${filePath}: not a regular file, so it was left in place; delete it by hand if the kit no longer uses it`);
  } else if (isHidden(file)) audit.conflicts.push(hiddenConflict(filePath));
  else if (gitTag === undefined && !isKitContent) {
    audit.notices.push(`${filePath}: untracked and not the kit's content, so it was left in place; delete it by hand if you do not need it`);
  } else if (gitTag === undefined) audit.untrackedRemovals.push({ filePath, content: local.content });
  else {
    audit.trackedRemovals.push(filePath);
    noteProjectEdit(audit, file, 'removed');
  }
}

const NO_TREES = { baselines: new Map(), newTree: new Map() };

/**
 * Sorts the plan's paths before anything is written, and throws every conflict at once. The working tree must be clean.
 * Without `trees` no local file counts as kit content: a tracked file is overwritten, an untracked one is a conflict.
 * @param {{ root: string, git: (args: string[]) => Promise<string>, writes: Map<string, FileWrite>,
 *   removals: string[], trees?: object }} options
 */
export async function auditPlan({ root, git, writes, removals, trees = NO_TREES }) {
  const files = await describePaths({ root, git, filePaths: [...writes.keys(), ...removals], trees });
  const audit = { conflicts: [], notices: [], untrackedRemovals: [], trackedRemovals: [], restorePoints: [], createdPaths: [], createdTargets: [] };
  for (const file of files.slice(0, writes.size)) auditWrite(audit, file);
  for (const file of files.slice(writes.size)) auditRemoval(audit, file);
  if (audit.conflicts.length > 0) throw refusal(audit.conflicts);
  return audit;
}

const oneLine = (text) => text.replace(/\s*\r?\n\s*/g, ' ');

async function restoreFile(root, { filePath, content, mode }) {
  const target = path.join(root, filePath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
  await chmod(target, mode);
}

/**
 * Undoes a failed run and returns the error to throw. `reset` restores what Git tracks; created files are removed
 * and overwritten untracked files are written back. Every step runs even when an earlier one failed.
 */
async function rollBack({ root, git, plan, error }) {
  const steps = [() => git(['reset', '--hard', plan.head])];
  steps.push(...plan.createdTargets.map((target) => () => rm(target, { force: true })));
  steps.push(...plan.restorePoints.map((point) => () => restoreFile(root, point)));
  const failures = [];
  for (const step of steps) await step().catch((failure) => failures.push(failure));
  if (failures.length === 0) {
    return new Error(`${error.message}; the tree was restored, fix the cause and rerun`, { cause: error });
  }
  const message = `${error.message}; restoring the tree also failed: ${failures.map((failure) => failure.message).join('; ')}`;
  return new AggregateError([error, ...failures], oneLine(message));
}

/** Reads the file again first: a commit hook can change it after the audit. */
async function deleteUnchanged({ root, removal: { filePath, content }, outcome }) {
  const local = await inspectLocal(root, filePath);
  if (local.state === 'missing') return;
  if (local.state !== 'file' || !local.content.equals(content)) {
    outcome.notices.push(`${filePath}: changed while the update was committed, so it was left in place; delete it by hand if you do not need it`);
    return;
  }
  await rm(path.join(root, filePath));
  outcome.deleted.push(filePath);
}

/** Removes untracked kit files after the commit; a file that cannot be deleted becomes a notice. */
async function deleteUntracked({ root, removals }) {
  const outcome = { deleted: [], notices: [] };
  for (const removal of removals) {
    await deleteUnchanged({ root, removal, outcome }).catch((error) => {
      outcome.notices.push(`${removal.filePath}: could not delete the untracked kit file (${oneLine(error.message)}); delete it by hand`);
    });
  }
  return outcome;
}

/**
 * Writes, stages and commits an audited plan (`{ writes, ...audit }`); any failure puts the tree back and rejects.
 * The rollback is a hard reset, so the tree must have been clean at the audit.
 */
export async function commitPlan({ root, git, publish, plan, message }) {
  // Rollback resets to this commit, not `HEAD`: `publish` can fail after its commit landed.
  const head = (await git(['rev-parse', 'HEAD'])).trim();
  try {
    await applyPlan({ root, ...plan });
    // --force: a plan path the project gitignores would otherwise make `add` fail.
    await git([LITERAL_PATHS, 'add', '-A', '--force', '--', ...plan.writes.keys(), ...plan.trackedRemovals]);
    await publish(['git', 'commit', '-m', message]);
  } catch (error) {
    throw await rollBack({ root, git, plan: { ...plan, head }, error });
  }
}

/** The rerun after a failed push finds the new version and reports nothing, so this error carries the notices. */
async function pushUpdate({ publish, branch, notices }) {
  try {
    await publish(['git', 'push', 'origin', branch]);
  } catch (error) {
    throw new Error([`${error.message}; the update is committed locally, rerun to push it`, ...notices].join('\n'), { cause: error });
  }
}

async function readCurrentTag(root) {
  const text = (await readLocal(root, KIT_VERSION_PATH))?.toString('utf8').trim();
  if (parseTag(text) === null) throw new KitUpdateRefusal(`${KIT_VERSION_PATH} does not hold a vX.Y.Z tag`);
  return text;
}

/** The old tag's files by path, `ci.yml` as the old kit wrote it (pinned to the old tag), to tell project edits from kit content. */
async function readBaselines({ client, control, oldTree, pinTarget }) {
  const oldCi = oldTree.get(CI_WORKFLOW_PATH);
  if (oldCi === undefined) return oldTree;
  const text = (await readBlob(client, control, oldCi)).toString('utf8');
  return new Map(oldTree).set(CI_WORKFLOW_PATH, { sha: gitBlobSha(Buffer.from(pinLocalReferences({ text, ...pinTarget }))) });
}

/**
 * @param {{ root: string, tag: string, client: GitHubClient,
 *   git: (args: string[]) => Promise<string>, publish: (args: string[]) => Promise<string>,
 *   repository?: () => Promise<{ owner: string, repo: string }>, allowDeletions?: boolean }} options
 *   `git` runs read-only commands and `add`; `publish` runs the commit and push under `token.mjs exec`;
 *   `repository` names the project on GitHub; `allowDeletions` lets kit files go once the Gate cutover is recorded.
 * @returns {Promise<{ ok: true, tag: string, changed: string[], skipped: string[], notices?: string[], kept?: string[], deleted?: string[] }>}
 *   `notices` is absent when the project is already on the tag; `kept` holds the skipped files on the project's list and
 *   `deleted` the changed files that are gone, if any
 * @throws {KitUpdateRefusal} before any write
 */
export async function run({ root, tag, client, git, publish, repository = () => projectRepository({ root, env: process.env }), allowDeletions = false }) {
  if (parseTag(tag) === null) throw new KitUpdateRefusal(`${tag ?? '(none)'} is not a vX.Y.Z tag; ${USAGE}`);
  await requireRegularStateFiles(root);
  const projectConfig = await loadConfig({ root });
  const { org, controlRepo } = projectConfig;
  const control = { org, controlRepo };
  const branch = await requireCleanIssueBranch(git);
  const currentTag = await readCurrentTag(root);
  if (compareTags(tag, currentTag) < 0) throw new KitUpdateRefusal(`${tag} is lower than ${currentTag} in kit-version.txt`);
  if (tag === currentTag) {
    if (await isAheadOfRemote(git, branch)) await publish(['git', 'push', 'origin', branch]);
    return { ok: true, tag, changed: [], skipped: [] };
  }

  const repoRef = await repository();
  const keptPaths = await readKeptPaths({ client, repoRef, root });
  const [tagSha, currentTagSha] = await Promise.all([tag, currentTag].map((name) => resolveTagCommit(client, control, name)));
  const [newTree, oldTree] = await Promise.all([tagSha, currentTagSha].map((commitSha) => readTree({ client, control, root, commitSha })));
  const { writes, removals, skipped, notices: heldNotices } = await planFileWrites({ client, control, root, oldTree, newTree });
  const config = await planConfigMerge({ client, control, root, oldTree, newTree });
  if (config.write) writes.set(CONFIG_PATH, config.write);
  const ownerNotices = await listMissingOwnerLines({ client, control, root, oldTree, newTree });
  const pinTarget = { org, controlRepo, tag, tagSha };
  await planCiWorkflow({ client, control, root, newTree, writes, pinTarget });
  await planPinRewrites({ root, writes, removals, pinTarget });
  const { kept, dueRemovals } = dropKept(keptPaths, { writes, removals, skipped });
  writes.set(KIT_VERSION_PATH, { content: Buffer.from(`${tag}\n`), executable: false });

  const baselines = await readBaselines({ client, control, oldTree, pinTarget: { ...pinTarget, tag: currentTag, tagSha: currentTagSha } });
  const audit = await auditPlan({ root, git, writes, removals: dueRemovals, trees: { baselines, newTree } });
  await requireDeletionsAllowed({ client, repoRef, config: projectConfig, audit, allowDeletions });
  await commitPlan({ root, git, publish, plan: { writes, ...audit }, message: `chore(kit): update to ${tag}` });
  const removed = await deleteUntracked({ root, removals: audit.untrackedRemovals });
  const arrived = audit.createdPaths.includes(GATE_WORKFLOW_PATH) ? [GATE_ARRIVED] : [];
  const notices = [...arrived, ...ownerNotices, ...(kept.includes(EPIC_RULESET_PATH) ? [] : heldNotices), ...config.notices, ...audit.notices, ...removed.notices].sort();
  await pushUpdate({ publish, branch, notices });
  const deleted = [...audit.trackedRemovals, ...removed.deleted].sort();
  const changed = [...writes.keys(), ...deleted].sort();
  const optional = { ...(kept.length > 0 && { kept }), ...(deleted.length > 0 && { deleted }) };
  return { ok: true, tag, changed, skipped: [...new Set([...skipped, ...kept])].sort(), notices, ...optional };
}

function report({ json, result }) {
  if (json) console.log(JSON.stringify(result));
  else if (!result.ok) console.error(result.reason);
  else if (result.changed.length === 0) console.log(`already on ${result.tag}`);
  else {
    const reason = (file) => (result.kept?.includes(file) ? 'the project keeps its own' : 'the project changed it');
    // A held epic ruleset has its own notice, and the project did not change it.
    const explained = result.skipped.filter((file) => file !== EPIC_RULESET_PATH || result.kept?.includes(file));
    const skippedLines = explained.map((file) => `\n  skipped ${file}: ${reason(file)}; compare it with ${result.tag}`).join('');
    const deletedLines = (result.deleted ?? []).map((file) => `\n  deleted ${file}: ${result.tag} does not have it`).join('');
    const noticeLines = result.notices.map((notice) => `\n  ${notice}`).join('');
    console.log(`updated to ${result.tag}: ${result.changed.length} changed, ${result.skipped.length} skipped${skippedLines}${deletedLines}${noticeLines}`);
  }
}

export async function main({ argv, env, scriptUrl = import.meta.url }) {
  const json = argv.includes('--json');
  try {
    const root = repoRoot(scriptUrl);
    const tag = argv.find((argument) => !argument.startsWith('--'));
    const inRoot = async (command, args) => (await execFileAsync(command, args, { cwd: root })).stdout;
    const result = await run({
      root,
      tag,
      client: createClient({ env }),
      git: (args) => inRoot('git', args),
      publish: (args) => inRoot(process.execPath, [path.join(root, 'scripts/agent/token.mjs'), 'exec', '--', ...args]),
      repository: () => projectRepository({ root, env }),
      allowDeletions: argv.includes(DELETIONS_FLAG),
    });
    report({ json, result });
    return 0;
  } catch (error) {
    report({ json, result: { ok: false, reason: error.message.replace(CREDENTIALS_IN_URL, '$1***@') } });
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main({ argv: process.argv.slice(2), env: process.env });
