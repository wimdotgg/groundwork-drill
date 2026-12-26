import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { GitHubError, apiPath } from '../lib/github.mjs';
import { validateIssueSyntax } from '../lib/issue-model.mjs';
import { SettingsError, rulesetNameLiteral } from '../lib/settings.mjs';
import { normalizeLabel, sameLogin } from '../lib/trust.mjs';
import { ADOPT_KEPT_PATHS, ADOPT_UNWRITTEN_PATHS, CODEOWNERS_PATH, SYMLINK_MODE } from './bootstrap-tree.mjs';

// Same value as bootstrap-tree.mjs (#144); the integration task (#149) may share one export.
const KIT_VERSION_PATH = '.github/groundwork/kit-version.txt';
const DEFAULT_BRANCH = 'main';
const TAG_PATTERN = /^v(\d+)\.(\d+)\.(\d+)$/;
const TAG_REF_PREFIX = 'refs/tags/';
const FRESH_ROOT_FILE = 'README.md';
// GitHub's secondary limit on content creation: 60 blob POSTs per minute.
const BLOB_POST_SPACING_MS = 1000;

function repoPath(org, repo, suffix) {
  return `${apiPath('/repos/{org}/{repo}', { org, repo })}${suffix}`;
}

// Slashes stay literal: the contents endpoint takes a nested path, not one encoded segment.
function contentsPath(org, repo, filePath) {
  const encoded = filePath.split('/').map(encodeURIComponent).join('/');
  return repoPath(org, repo, `/contents/${encoded}`);
}

function decodeBase64(text) {
  return Buffer.from(String(text ?? ''), 'base64').toString('utf8');
}

function compareVersions(left, right) {
  for (let part = 1; part <= 3; part += 1) {
    const difference = Number(left[part]) - Number(right[part]);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * @param {{ client: import('../lib/github.mjs').GitHubClient, org: string, controlRepo: string }} options
 * @returns {Promise<string>} the highest vMAJOR.MINOR.PATCH tag
 */
export async function latestReleaseTag({ client, org, controlRepo }) {
  const refs = await client.paginate(repoPath(org, controlRepo, '/git/matching-refs/tags/v'));
  const versions = refs
    .map((ref) => TAG_PATTERN.exec(String(ref.ref ?? '').slice(TAG_REF_PREFIX.length)))
    .filter(Boolean);
  if (versions.length === 0) throw new GitHubError(`${org}/${controlRepo} has no vMAJOR.MINOR.PATCH release tag`);
  versions.sort(compareVersions);
  return versions.at(-1)[0];
}

const MAX_TAG_DEREFERENCES = 5;

/**
 * Annotated tags are dereferenced, so the result is always a commit SHA.
 * @param {{ client: import('../lib/github.mjs').GitHubClient, org: string, controlRepo: string, tag: string }} options
 * @returns {Promise<string>} the commit the tag points at
 */
export async function resolveTagCommit({ client, org, controlRepo, tag }) {
  const { data } = await client.request('GET', repoPath(org, controlRepo, `/git/ref/tags/${encodeURIComponent(tag)}`));
  let target = data?.object;
  for (let depth = 0; depth < MAX_TAG_DEREFERENCES && target?.type === 'tag'; depth += 1) {
    const { data: annotated } = await client.request('GET', repoPath(org, controlRepo, `/git/tags/${encodeURIComponent(target.sha)}`));
    target = annotated?.object;
  }
  if (target?.type !== 'commit') throw new GitHubError(`tag ${tag} of ${org}/${controlRepo} does not resolve to a commit`);
  return target.sha;
}

/**
 * Reads the tree by the tag's commit SHA, the same SHA the workflow refs are pinned to.
 * @param {{ client: import('../lib/github.mjs').GitHubClient, org: string, controlRepo: string, commitSha: string }} options
 * @returns {Promise<Array<{ path: string, mode: string, sha: string }>>} blobs only
 */
export async function readReleaseTree({ client, org, controlRepo, commitSha }) {
  const path = repoPath(org, controlRepo, `/git/trees/${encodeURIComponent(commitSha)}`);
  const { data } = await client.request('GET', path, { query: { recursive: 1 } });
  if (data?.truncated) throw new GitHubError(`release tree of ${org}/${controlRepo} at ${commitSha} is truncated`);
  return (data?.tree ?? [])
    .filter((entry) => entry.type === 'blob')
    .map(({ path: entryPath, mode, sha }) => ({ path: entryPath, mode, sha }));
}

/**
 * @param {{ client: import('../lib/github.mjs').GitHubClient, org: string, controlRepo: string,
 *   entries: Array<{ path: string, sha: string }>, paths: string[] }} options
 * @returns {Promise<Record<string, string>>} UTF-8 text by path
 */
export async function readBlobTexts({ client, org, controlRepo, entries, paths }) {
  const shaByPath = new Map(entries.map((entry) => [entry.path, entry.sha]));
  const texts = {};
  for (const path of paths) {
    const sha = shaByPath.get(path);
    if (sha === undefined) throw new GitHubError(`${path} is not in the release tree of ${org}/${controlRepo}`);
    const { data } = await client.request('GET', repoPath(org, controlRepo, `/git/blobs/${encodeURIComponent(sha)}`));
    texts[path] = decodeBase64(data?.content);
  }
  return texts;
}

async function hasKitVersion({ client, org, repo, ref }) {
  const { status } = await client.request('GET', contentsPath(org, repo, KIT_VERSION_PATH), {
    query: { ref },
    okStatuses: [404, 409],
  });
  return status === 200;
}

async function isFreshAutoInit({ client, org, repo, adminBot }) {
  const { status, data: commits } = await client.request('GET', repoPath(org, repo, '/commits'), {
    query: { per_page: 2 },
    okStatuses: [409],
  });
  if (status === 409 || commits.length !== 1) return false;
  if (!sameLogin(commits[0].author?.login ?? '', adminBot)) return false;
  const { data: root } = await client.request('GET', repoPath(org, repo, '/contents/'));
  return Array.isArray(root) && root.length === 1 && root[0].name === FRESH_ROOT_FILE;
}

/**
 * @param {{ client: import('../lib/github.mjs').GitHubClient, org: string, repo: string, adminBot: string }} options
 * @returns {Promise<'absent'|'fresh'|'ours'|'foreign'>}
 */
export async function inspectRepo({ client, org, repo, adminBot }) {
  const { status, data: repository } = await client.request('GET', repoPath(org, repo, ''), { okStatuses: [404] });
  if (status === 404) return 'absent';
  if (await hasKitVersion({ client, org, repo })) return 'ours';
  if (repository.default_branch !== DEFAULT_BRANCH) return 'foreign';
  return (await isFreshAutoInit({ client, org, repo, adminBot })) ? 'fresh' : 'foreign';
}

/**
 * @param {{ client: import('../lib/github.mjs').GitHubClient, org: string, repo: string }} options
 * @returns {Promise<string>} the vX.Y.Z tag pinned in the repository's kit-version file
 */
export async function readKitVersion({ client, org, repo }) {
  const { data } = await client.request('GET', contentsPath(org, repo, KIT_VERSION_PATH), { query: { ref: DEFAULT_BRANCH } });
  const tag = decodeBase64(data?.content).trim();
  if (!TAG_PATTERN.test(tag)) throw new GitHubError(`${org}/${repo} ${KIT_VERSION_PATH} does not hold a vX.Y.Z tag`);
  return tag;
}

/**
 * Creates the repository with a token restricted to the control repository (V7: GitHub accepts it, so no
 * installation-wide variant exists).
 * @param {{ withToken: Function, org: string, controlRepo: string, repo: string, description: string,
 *   permissions: Record<string, string> }} options
 * @returns {Promise<void>}
 */
export async function createRepo({ withToken, org, controlRepo, repo, description, permissions }) {
  const body = { name: repo, description, private: false, auto_init: true };
  await withToken({ repositories: [controlRepo], permissions }, ({ client }) => (
    client.request('POST', apiPath('/orgs/{org}/repos', { org }), { body })
  ));
}

/**
 * Raw blobs for the tree entries that keep a control-repository `sha`; the target holds no such objects.
 * @param {{ client: import('../lib/github.mjs').GitHubClient, org: string, controlRepo: string,
 *   entries: Array<{ path: string, sha?: string, content?: string }> }} options
 * @returns {Promise<Map<string, string>>} base64 content by path
 */
export async function readBlobContents({ client, org, controlRepo, entries }) {
  const blobs = new Map();
  for (const { path, sha, content } of entries) {
    if (sha === undefined || content !== undefined) continue;
    const { data } = await client.request('GET', repoPath(org, controlRepo, `/git/blobs/${encodeURIComponent(sha)}`));
    if (typeof data?.content !== 'string') throw new SettingsError(`control blob ${sha} for ${path} has no content`);
    blobs.set(path, data.content.replace(/\s+/g, ''));
  }
  return blobs;
}

async function createTargetBlobs({ client, org, repo, treeEntries, blobs, sleep }) {
  const resolved = [];
  let posted = 0;
  for (const entry of treeEntries) {
    if (entry.sha === undefined) {
      resolved.push({ ...entry, type: 'blob' });
      continue;
    }
    const content = blobs?.get(entry.path);
    if (content === undefined) throw new SettingsError(`no base64 content for ${entry.path}`);
    if (posted > 0) await sleep(BLOB_POST_SPACING_MS);
    const body = { content, encoding: 'base64' };
    const { data } = await client.request('POST', repoPath(org, repo, '/git/blobs'), { body });
    posted += 1;
    if (data.sha !== entry.sha) throw new SettingsError(`blob ${entry.path} came back as ${data.sha}, expected ${entry.sha}`);
    resolved.push({ path: entry.path, mode: entry.mode, sha: data.sha, type: 'blob' });
  }
  return resolved;
}

/**
 * @param {{ client: import('../lib/github.mjs').GitHubClient, org: string, repo: string, tag: string,
 *   treeEntries: Array<{ path: string, mode: string, sha?: string, content?: string }>,
 *   blobs: Map<string, string>, sleep?: (ms: number) => Promise<unknown> }} options
 *   `blobs` is `readBlobContents` output; `sleep` spaces the blob POSTs.
 * @returns {Promise<{ sha: string, created: boolean }>} `created` is false when the kit-version file is already on main
 */
export async function commitBootstrapTree({ client, org, repo, tag, treeEntries, blobs, sleep = delay }) {
  const head = await readMainHead({ client, org, repo });
  if (await hasKitVersion({ client, org, repo, ref: DEFAULT_BRANCH })) return { sha: head, created: false };
  const tree = await createTargetBlobs({ client, org, repo, treeEntries, blobs, sleep });
  return { sha: await pushCommit({ client, org, repo, tag, head, tree: { tree } }), created: true };
}

/**
 * The kit merge of spec 14.4: `treeEntries` (`adoptTreeEntries` output) written over the tree the preflight read,
 * as one commit whose parent is that head. A `main` that moved since the preflight refuses before any git write.
 * @param {{ client: import('../lib/github.mjs').GitHubClient, org: string, repo: string, tag: string,
 *   pin: { headSha: string, treeSha: string }, treeEntries: Array<{ path: string, mode: string, sha?: string, content?: string }>,
 *   blobs: Map<string, string>, sleep?: (ms: number) => Promise<unknown> }} options `pin` is `readAdoptionGaps` output
 * @returns {Promise<{ sha: string, created: boolean }>}
 */
export async function commitAdoptTree({ client, org, repo, tag, pin, treeEntries, blobs, sleep = delay }) {
  const head = await requireMainHead({ client, org, repo, headSha: pin.headSha });
  const tree = await createTargetBlobs({ client, org, repo, treeEntries, blobs, sleep });
  return { sha: await pushCommit({ client, org, repo, tag, head, tree: { base_tree: pin.treeSha, tree } }), created: true };
}

/**
 * Spec 14.4: an adopt run checks `main` against the head its preflight read before its first write and again before
 * the commit, so a moved target refuses.
 * @param {{ client: import('../lib/github.mjs').GitHubClient, org: string, repo: string, headSha: string }} options
 * @returns {Promise<string>} the head, equal to `headSha`
 */
export async function requireMainHead({ client, org, repo, headSha }) {
  const head = await readMainHead({ client, org, repo });
  if (head !== headSha) throw new SettingsError(`${org}/${repo} main moved from ${headSha} to ${head} after the adopt preflight; no commit was made, rerun bootstrap`);
  return head;
}

/**
 * Spec 14.4: before the kit merge an adopted repository only gains the kit labels it lacks (Dependabot needs
 * `dependencies`), so a refused commit leaves no project label changed or deleted.
 * @param {{ client: import('../lib/github.mjs').GitHubClient, org: string, repo: string,
 *   labels: Array<{ name: string, color: string, description: string }> }} options the kit labels
 * @returns {Promise<number>} how many were created
 */
export async function createMissingLabels({ client, org, repo, labels }) {
  const live = new Set((await client.paginate(repoPath(org, repo, '/labels'))).map((label) => normalizeLabel(label.name)));
  const missing = labels.filter((label) => !live.has(normalizeLabel(label.name)));
  for (const { name, color, description } of missing) {
    await client.request('POST', repoPath(org, repo, '/labels'), { body: { name, color, description } });
  }
  return missing.length;
}

async function readMainHead({ client, org, repo }) {
  const { data: ref } = await client.request('GET', repoPath(org, repo, `/git/ref/heads/${DEFAULT_BRANCH}`));
  return ref.object.sha;
}

async function pushCommit({ client, org, repo, tag, head, tree }) {
  const { data: createdTree } = await client.request('POST', repoPath(org, repo, '/git/trees'), { body: tree });
  const message = `chore: bootstrap from groundwork ${tag}`;
  const { data: commit } = await client.request('POST', repoPath(org, repo, '/git/commits'), {
    body: { message, tree: createdTree.sha, parents: [head] },
  });
  // 422: main is no longer the parent, so the update is not a fast forward.
  const { status } = await client.request('PATCH', repoPath(org, repo, `/git/refs/heads/${DEFAULT_BRANCH}`), {
    body: { sha: commit.sha, force: false },
    okStatuses: [422],
  });
  if (status === 422) throw new SettingsError(`${org}/${repo} main moved during the commit; no ref update was made, rerun bootstrap`);
  return commit.sha;
}

// GitHub reads the first of these after .github/CODEOWNERS, so the kit file would shadow them.
const SHADOWED_CODEOWNERS = ['CODEOWNERS', 'docs/CODEOWNERS'];
const ROOT_LICENSE = /^(licen[cs]e|copying|unlicense)([.-][^/]*)?$/i;
// admin-run cuts a plan fact at 200 characters; this budget leaves room for the row name and the count.
const LIST_BUDGET = 120;
const NOT_CHECKED_EMPTY = 'not checked: empty repository';
// applyRulesets deletes or replaces only these; organization rulesets stay.
const REPOSITORY_RULESET_SOURCE = 'Repository';
// An `evaluate` ruleset only reports, so it cannot be what protects main.
const ACTIVE_ENFORCEMENT = 'active';
// A ruleset row fits one 200-character fact below this detail length; a longer name moves to part rows.
const RULESET_DETAIL_BUDGET = 160;
const RULESET_NAME_PART_LENGTH = 150;

const gapRow = (name, fail, detail) => ({ name, fail, detail });

function listNames(names) {
  if (names.length === 0) return 'none';
  let shown = 0;
  while (shown < names.length && names.slice(0, shown + 1).join(', ').length <= LIST_BUDGET) shown += 1;
  // A first name over the budget still shows, cut, so the row never reads only `and N more`.
  const listed = shown === 0 ? capName(names[0]) : names.slice(0, shown).join(', ');
  const hidden = names.length - Math.max(shown, 1);
  return hidden === 0 ? listed : `${listed} and ${hidden} more`;
}

/** One target-chosen name, cut to the list budget like a list. */
const capName = (name) => (name.length <= LIST_BUDGET ? name : `${name.slice(0, LIST_BUDGET)}...`);

const gitBlobSha = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');

/**
 * The target's own rulesets, the ones the settings sync deletes or replaces (spec 14.4). GET only.
 * @param {{ client: import('../lib/github.mjs').GitHubClient, org: string, repo: string }} options
 * @returns {Promise<Array<{ name: string, enforcement: string, target: string }>>}
 */
export async function readRepositoryRulesets({ client, org, repo }) {
  const live = await client.paginate(repoPath(org, repo, '/rulesets'), { query: { includes_parents: false } });
  return live.filter((ruleset) => ruleset.source_type === REPOSITORY_RULESET_SOURCE);
}

/**
 * Spec 14.4: the sync deletes only the rulesets the owner named, so apply refuses before its first write unless the
 * live repository rulesets carry exactly the names copied from the plan row.
 * @param {{ client: import('../lib/github.mjs').GitHubClient, org: string, repo: string, names?: string[] }} options
 * @returns {Promise<string[]>} the live names, equal to `names` as a set
 */
export async function requireReplacedRulesets({ client, org, repo, names }) {
  const live = (await readRepositoryRulesets({ client, org, repo })).map((ruleset) => ruleset.name);
  const advice = 'no write was made, copy the names from the plan rows rulesets the sync deletes';
  const literals = (list) => list.map(rulesetNameLiteral).join(', ');
  if (names === undefined) {
    if (live.length === 0) return live;
    throw new SettingsError(`${org}/${repo} has repository rulesets and replaceRulesets is missing; ${advice}: ${literals(live)}`);
  }
  const unnamed = live.filter((name) => !names.includes(name));
  const absent = names.filter((name) => !live.includes(name));
  if (unnamed.length === 0 && absent.length === 0) return live;
  const differences = [absent.length > 0 && `named but absent: ${literals(absent)}`, unnamed.length > 0 && `not named: ${literals(unnamed)}`].filter(Boolean);
  throw new SettingsError(`${org}/${repo} repository rulesets differ from replaceRulesets; ${advice}; ${differences.join('; ')}`);
}

/** `protection.enabled` is the classic rule; a protected branch without it is held by an enforced ruleset. */
function protectionSource(branch, rulesets) {
  if (branch?.protection?.enabled === true) return 'set by a classic branch protection rule: delete it in settings/branches';
  const literals = rulesets.filter((ruleset) => ruleset.target === 'branch' && ruleset.enforcement === ACTIVE_ENFORCEMENT).map((ruleset) => rulesetNameLiteral(ruleset.name));
  if (literals.length === 0) return 'set by a ruleset outside this repository: exclude the repository from it';
  if (literals.join(', ').length <= LIST_BUDGET) return `set by a ruleset: ${literals.join(', ')}; disable it and name it in replaceRulesets`;
  return `set by ${literals.length} repository ruleset(s), see the rulesets the sync deletes rows; disable and name each in replaceRulesets`;
}

/**
 * One row per ruleset, never cut: the owner copies each name literal into `replaceRulesets`. A literal too long for one
 * fact continues on `ruleset name part i/n` rows, bracketed so no part loses an edge space; joined, they parse as JSON.
 * @param {Array<{ name: string, enforcement: string, target: string }>} rulesets
 * @param {string} rowName
 * @param {Set<string>} [kitNames] rulesets the kit declares, marked as kept: the sync updates them in place
 * @returns {Array<{ name: string, detail: string }>}
 */
export function rulesetRows(rulesets, rowName, kitNames = new Set()) {
  if (rulesets.length === 0) return [{ name: rowName, detail: 'none' }];
  return rulesets.flatMap(({ name, enforcement, target }) => {
    const meta = `${kitNames.has(name) ? 'kit ruleset, kept, ' : ''}enforcement ${enforcement}, target ${target}, name`;
    const literal = rulesetNameLiteral(name);
    if (meta.length + literal.length < RULESET_DETAIL_BUDGET) return [{ name: rowName, detail: `${meta} ${literal}` }];
    const parts = literal.match(new RegExp(`.{1,${RULESET_NAME_PART_LENGTH}}`, 'g'));
    const partRows = parts.map((part, index) => ({ name: `ruleset name part ${index + 1}/${parts.length}`, detail: `[${part}]` }));
    return [{ name: rowName, detail: `${meta} in parts below` }, ...partRows];
  });
}

async function readMainProtection({ client, org, repo, rulesets }) {
  const { status, data } = await client.request('GET', repoPath(org, repo, `/branches/${DEFAULT_BRANCH}`), { okStatuses: [404] });
  const isProtected = status === 200 && data?.protected === true;
  return gapRow('protected main', isProtected, isProtected ? protectionSource(data, rulesets) : 'not set');
}

const ancestorsOf = (path) => path.split('/').slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('/'));

const withAncestors = (path) => [...ancestorsOf(path), path];

/** Lower-cased path to every spelling the target holds, folders included. */
function spellingsByLowerCase(targetPaths) {
  const spellings = new Map();
  for (const path of new Set(targetPaths.flatMap(withAncestors))) {
    const key = path.toLowerCase();
    spellings.set(key, [...(spellings.get(key) ?? []), path]);
  }
  return spellings;
}

/** The target's spelling of the kit path, or of one of its folders, that differs only in case. */
const caseTwinOf = (kitPath, spellings) => withAncestors(kitPath)
  .flatMap((path) => (spellings.get(path.toLowerCase()) ?? []).filter((spelling) => spelling !== path))[0];

/**
 * A kit path collides when the target holds it, or a folder of it, spelled in another case (a case-insensitive
 * checkout would merge them), holds it as a symlink or other non-blob, holds an ancestor as a non-tree, or holds other
 * content. The first case twin along a path is the one reported, so a twin folder gives one row.
 */
function collisionsOf(kitEntries, targetByPath) {
  const collisions = new Set();
  const spellings = spellingsByLowerCase([...targetByPath.keys()]);
  for (const entry of kitEntries) {
    // The merge writes nothing at these paths, and every case twin of README.md is a root readme it keeps.
    if (ADOPT_UNWRITTEN_PATHS.has(entry.path)) continue;
    const twin = caseTwinOf(entry.path, spellings);
    if (twin !== undefined) {
      collisions.add(`${twin} differs only in case from a kit path`);
      // The twin row already fails the preflight, so the exact spelling's type rows wait for the rerun.
      continue;
    }
    for (const ancestor of ancestorsOf(entry.path)) {
      const type = targetByPath.get(ancestor)?.type;
      if (type !== undefined && type !== 'tree') collisions.add(`${ancestor} is a ${type}`);
    }
    const target = targetByPath.get(entry.path);
    if (target === undefined) continue;
    if (target.mode === SYMLINK_MODE) collisions.add(`${entry.path} is a symlink`);
    else if (target.type !== 'blob') collisions.add(`${entry.path} is a ${target.type}`);
    else if (!ADOPT_KEPT_PATHS.has(entry.path) && target.sha !== (entry.content === undefined ? entry.sha : gitBlobSha(entry.content))) collisions.add(entry.path);
  }
  // Refused rather than appended in place: check and kit-update read .github/CODEOWNERS, and moving the file keeps its rules.
  if (kitEntries.some((entry) => entry.path === CODEOWNERS_PATH) && !targetByPath.has(CODEOWNERS_PATH)) {
    for (const path of SHADOWED_CODEOWNERS.filter((candidate) => targetByPath.has(candidate))) collisions.add(`${path} would be shadowed by ${CODEOWNERS_PATH}, move it there`);
  }
  return [...collisions];
}

/**
 * Reads the tree of the head commit, so a tag named like the branch cannot answer and the kit merge reuses the head and
 * tree. The tree SHA comes from the commit: `git/trees/<commit SHA>` echoes the commit SHA as its `sha`.
 */
async function readCollisions({ client, org, repo, branch, kitEntries }) {
  const { data: ref } = await client.request('GET', repoPath(org, repo, `/git/ref/heads/${encodeURIComponent(branch)}`));
  const headSha = ref?.object?.sha;
  if (typeof headSha !== 'string') return { row: gapRow('collisions', true, `heads/${capName(branch)} has no commit SHA`) };
  const { data: commit } = await client.request('GET', repoPath(org, repo, `/git/commits/${encodeURIComponent(headSha)}`));
  const treeSha = commit?.tree?.sha;
  // Without it the merge would post no base_tree and drop every project file.
  if (typeof treeSha !== 'string') return { row: gapRow('collisions', true, `head commit ${headSha} has no tree SHA`), headSha };
  const { data } = await client.request('GET', repoPath(org, repo, `/git/trees/${encodeURIComponent(treeSha)}`), { query: { recursive: 1 } });
  if (data?.truncated) return { row: gapRow('collisions', true, 'target tree is truncated, so it cannot be compared'), headSha };
  if (!Array.isArray(data?.tree)) return { row: gapRow('collisions', true, 'target tree response has no tree list'), headSha };
  const collisions = collisionsOf(kitEntries, new Map(data.tree.map((entry) => [entry.path, entry])));
  return { row: gapRow('collisions', collisions.length > 0, listNames(collisions)), headSha, treeSha, tree: data.tree };
}

/**
 * The failing rows of spec 14.4 against the built kit tree, from GET calls. `headSha` is the commit the tree was read
 * at; `treeSha` and `tree` (the recursive entries) come only when the tree was read whole. `rulesets` is
 * `readRepositoryRulesets` output.
 */
export async function readAdoptionGaps({ client, org, repo, kitEntries }) {
  const { data: repository } = await client.request('GET', repoPath(org, repo, ''));
  const branch = repository.default_branch;
  const { status } = await client.request('GET', repoPath(org, repo, '/commits'), { query: { per_page: 1 }, okStatuses: [409] });
  const empty = status === 409;
  const rulesets = await readRepositoryRulesets({ client, org, repo });
  const rows = [
    gapRow('default branch', branch !== DEFAULT_BRANCH, branch === DEFAULT_BRANCH ? branch : `${capName(branch)}, must be ${DEFAULT_BRANCH}`),
    gapRow('empty repository', empty, empty ? 'yes' : 'no'),
    gapRow('archived', repository.archived === true, repository.archived === true ? 'yes' : 'no'),
  ];
  if (empty) return { rows: [...rows, gapRow('protected main', false, NOT_CHECKED_EMPTY), gapRow('collisions', false, NOT_CHECKED_EMPTY)], empty, rulesets };
  rows.push(await readMainProtection({ client, org, repo, rulesets }));
  const { row, ...pin } = await readCollisions({ client, org, repo, branch, kitEntries });
  return { rows: [...rows, row], empty, rulesets, ...pin };
}

/** Owner decision (#258): adopt never adds a LICENSE, so the report names the project's or says none is there. */
function licenseDetail(tree) {
  if (tree === undefined) return 'not checked: no tree read';
  const licenses = tree.filter((entry) => ROOT_LICENSE.test(entry.path)).map((entry) => entry.path);
  return licenses.length > 0 ? listNames(licenses) : 'none; adopt adds none, the repository owner picks one';
}

/**
 * The reported rows of spec 14.4, which never fail; merge settings and secret names are not read. `tree` is the
 * `readAdoptionGaps` tree, absent when it was not read whole; `rulesets` its rulesets, one uncut row each.
 */
export async function readAdoptionReport({ client, org, repo, kitLabels, empty, tree, rulesets }) {
  const kept = new Set(kitLabels.map(normalizeLabel));
  const labels = (await client.paginate(repoPath(org, repo, '/labels'))).map((label) => label.name).filter((name) => !kept.has(normalizeLabel(name)));
  const tags = empty ? [] : (await client.paginate(repoPath(org, repo, '/git/matching-refs/tags/v'))).map((ref) => String(ref.ref).slice(TAG_REF_PREFIX.length));
  const environments = await client.paginate(repoPath(org, repo, '/environments'), { itemsKey: 'environments' });
  const issues = (await client.paginate(repoPath(org, repo, '/issues'), { query: { state: 'open' } })).filter((issue) => !issue.pull_request);
  const unformatted = issues.filter((issue) => !validateIssueSyntax({ type: issue.type?.name ?? null, body: issue.body ?? '' }).ok);
  return [
    ...rulesetRows(rulesets, 'rulesets the sync deletes'),
    { name: 'labels the sync deletes', detail: listNames(labels) },
    { name: 'v* tags', detail: listNames(tags) },
    { name: 'environments', detail: listNames(environments.map((environment) => environment.name)) },
    { name: 'open issues failing issue-format', detail: String(unformatted.length) },
    { name: 'license', detail: licenseDetail(tree) },
    { name: 'secrets', detail: 'not read; check them in the browser' },
    { name: 'merge settings', detail: 'not read; pass 1 sets squash-only' },
  ];
}
