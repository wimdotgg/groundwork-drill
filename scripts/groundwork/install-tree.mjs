import { createHash } from 'node:crypto';
import { extname } from 'node:path/posix';
import { ISSUE_TYPES } from '../lib/issue-model.mjs';
import { compare, quote } from '../look-report.mjs';
import { collisionsOf } from '../look-tree.mjs';
import { CODEOWNERS_PATH, KIT_VERSION_PATH } from './bootstrap-tree.mjs';
import { MERGEABLE_PATHS, mergeText } from './install-merge.mjs';

export const KEPT_FILES_PATH = '.github/groundwork/kept-files.json';
export const BESIDE_ROOT = '.groundwork/groundwork/';

const CONFIG_PATH = '.github/groundwork/config.json';
const SETTINGS_PATH = '.github/groundwork/settings.json';
const PR_METADATA_PATH = '.github/workflows/pr-metadata.yml';
const INSTALLED_PATHS = [KIT_VERSION_PATH, CONFIG_PATH, '.github/groundwork/adoption.json', KEPT_FILES_PATH];
// Without these two, groundwork is not installed.
const REQUIRED_PATHS = [CONFIG_PATH, KIT_VERSION_PATH];
const RETIRED_PATHS = [PR_METADATA_PATH, '.github/workflows/protected-labels.yml', 'scripts/ci/protected-labels.mjs',
  'scripts/ci/protected-labels.test.mjs', 'scripts/ci/fixtures/protected-labels.json'];
const RELEASE_PATHS = ['release-please-config.json', '.release-please-manifest.json', 'version.txt', 'CHANGELOG.md',
  '.github/workflows/release-please.yml'];
// GitHub shows one readme on the front page, from any of these places.
const README = /^(?:\.github\/|docs\/)?readme(\.[^/]*)?$/i;
const GITATTRIBUTES_PATH = '.gitattributes';
const WORKFLOW = /^\.github\/workflows\/[^/]+\.yml$/;
const READS_ONE = 'GitHub reads only one';
// Our path, the places where theirs does the same job, and what GitHub does with both. Source, GitHub Docs: About code owners,
// Creating a pull request template, About READMEs, Adding a security policy, Workflow syntax. No page covers dependabot.yaml
// and config.yaml: a precaution, where a wrong row only asks for one decision too many.
const SAME_JOB = [
  [CODEOWNERS_PATH, /^(?:docs\/)?codeowners$/i, READS_ONE],
  ['.github/dependabot.yml', /^\.github\/dependabot\.yaml$/i, READS_ONE],
  ['.github/pull_request_template.md', /^(?:docs\/|\.github\/)?pull_request_template(?:\.[^/]*)?$/i, READS_ONE],
  ['.github/pull_request_template.md', /^(?:docs\/|\.github\/)?pull_request_template\//i, 'GitHub offers both'],
  ['.github/ISSUE_TEMPLATE/config.yml', /^\.github\/issue_template\/config\.yaml$/i, READS_ONE],
  ['SECURITY.md', /^(?:docs|\.github)\/security\.md$/i, READS_ONE],
];
const LEFT_OUT = {
  retired: 'retired, groundwork no longer offers it',
  license: 'the project chooses its own license',
  readme: 'the project has its own readme',
  lineEndings: 'ours would change the line endings of the project files',
  release: 'the project has its own release files or a v* tag, so it gets no release pull requests, version file or changelog from groundwork; '
    + 'its own release process stays',
  chosen: 'left out by decision',
  eventPolicy: 'actions.eventPolicies is retired, it only served protected-labels.yml',
};

/** Every reason the install cannot be planned, one line each. */
export class InstallPlanError extends Error {
  constructor(problems) {
    super(problems.join('\n'));
    this.name = 'InstallPlanError';
    this.problems = problems;
  }
}

const own = (object, key) => Object.hasOwn(object, key) ? object[key] : undefined;
const orList = (words) => words.join(', ').replace(/, ([^,]*)$/, ' or $1');
const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;
const blobSha = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
const byPath = (a, b) => compare(a.path, b.path);

function kitText(entry, kitTexts) {
  const text = entry.content ?? own(kitTexts, entry.path);
  if (typeof text !== 'string') throw new Error(`the kit text of ${entry.path} is missing`);
  return text;
}

function installedProblems(entries) {
  return entries.filter(({ path }) => INSTALLED_PATHS.includes(path.toLowerCase()))
    .map(({ path }) => `${quote(path)}: groundwork is already installed here; update it with kit-update`);
}

function leaveOutProblem(path, kitPaths) {
  if (REQUIRED_PATHS.includes(path)) return `${quote(path)}: cannot be left out, groundwork does not work without it; remove it from leaveOut`;
  return kitPaths.has(path) ? [] : `${quote(path)}: is not a kit file; remove it from leaveOut`;
}

function labelProblems(typeLabels, labels) {
  const pairs = Object.entries(typeLabels);
  const unknown = pairs.filter(([label]) => !labels.includes(label))
    .map(([label]) => `label ${quote(label)}: the project has no label of that exact name; use an existing one, case included`);
  const mistyped = pairs.filter(([, type]) => !ISSUE_TYPES.includes(type))
    .map(([label, type]) => `label ${quote(label)}: ${quote(type)} is no issue type; use ${orList(ISSUE_TYPES)}`);
  const doubled = ISSUE_TYPES.map((type) => [type, pairs.filter((pair) => pair[1] === type).map(([label]) => quote(label))])
    .filter(([, names]) => names.length > 1).map(([type, names]) => `type ${type}: has ${names.join(', ')}; use one label`);
  return [...unknown, ...mistyped, ...doubled];
}

function leftOutReasons(kitPaths, target, leaveOut) {
  const targetPaths = target.entries.flatMap(({ path, type }) => type === 'blob' ? path.toLowerCase().replace(/\.yaml$/, '.yml') : []);
  const releases = target.tags.some((tag) => tag.startsWith('v')) || RELEASE_PATHS.some((path) => targetPaths.includes(path.toLowerCase()));
  const reasons = new Map([
    ...leaveOut.map((path) => [path, LEFT_OUT.chosen]),
    ...(releases ? RELEASE_PATHS.map((path) => [path, LEFT_OUT.release]) : []),
    ...(targetPaths.some((path) => README.test(path)) ? [['README.md', LEFT_OUT.readme]] : []),
    ...(targetPaths.includes(GITATTRIBUTES_PATH) ? [] : [[GITATTRIBUTES_PATH, LEFT_OUT.lineEndings]]),
    ['LICENSE', LEFT_OUT.license], ...RETIRED_PATHS.map((path) => [path, LEFT_OUT.retired])]);
  return new Map([...reasons].filter(([path]) => kitPaths.has(path)));
}

function projectEntry(entry, kitTexts, typeLabels) {
  if (entry.path === SETTINGS_PATH) {
    const settings = JSON.parse(kitText(entry, kitTexts));
    if (settings.actions?.eventPolicies === undefined) return entry;
    const { eventPolicies: _retired, ...actions } = settings.actions;
    return { path: entry.path, mode: entry.mode, content: jsonText({ ...settings, actions }) };
  }
  const pairs = Object.entries(typeLabels).sort(([a], [b]) => compare(a, b));
  if (entry.path !== CONFIG_PATH || pairs.length === 0) return entry;
  const config = { ...JSON.parse(kitText(entry, kitTexts)), issueTypeLabels: Object.fromEntries(pairs) };
  return { path: entry.path, mode: entry.mode, content: jsonText(config) };
}

const nameKey = (path) => path.slice(0, path.length - extname(path).length).toLowerCase();

// Catches what SAME_JOB does not know, such as an issue form of theirs in Markdown.
function sameNamePairs(offered, theirs) {
  const byName = Map.groupBy(theirs, ({ path }) => nameKey(path));
  return offered.flatMap((path) => (byName.get(nameKey(path)) ?? [])
    .map((entry) => ({ path, place: entry.path, note: 'has the same name apart from the extension' })));
}

// Not in Look: these paths differ, so only adding ours makes them compete.
function competingCollisions(kitPaths, leftOut, entries) {
  const taken = new Set(entries.map(({ path }) => path.toLowerCase()));
  // A path that is always left out never competes; a chosen one keeps its row, so leaveOut never makes a row superfluous.
  const offered = [...kitPaths].filter((path) => [undefined, LEFT_OUT.chosen].includes(leftOut.get(path)) && !taken.has(path.toLowerCase()));
  const theirs = entries.filter(({ type }) => type === 'blob');
  const workflows = offered.filter((path) => WORKFLOW.test(path))
    .map((path) => [path, new RegExp(`^${RegExp.escape(path.replace(/yml$/, 'yaml'))}$`, 'i'), 'GitHub runs both']);
  const rules = [...SAME_JOB, ...workflows].filter(([path]) => offered.includes(path));
  const sameJob = rules.flatMap(([path, places, note]) => theirs.filter((entry) => places.test(entry.path))
    .map((entry) => ({ path, place: entry.path, note: `does the same job, and ${note}` })));
  const isNew = (pair) => !sameJob.some(({ path, place }) => path === pair.path && place === pair.place);
  return [...sameJob, ...sameNamePairs(offered, theirs).filter(isNew)]
    .map(({ path, place, note }) => ({ path, state: `theirs in ${quote(place)} ${note}` }));
}

const projectKit = (kit, kitTexts, typeLabels) => new Map(kit.map((entry) => [entry.path, projectEntry(entry, kitTexts, typeLabels)]));

function allowedDecisions({ path, state }, { ours, leftOut }) {
  if (REQUIRED_PATHS.includes(path)) return [];
  if (!ours.has(path) || leftOut.has(path)) return ['keep'];
  // Only a regular file at the exact path gives this state alone.
  return MERGEABLE_PATHS.includes(path) && state === 'differs' ? ['keep', 'merge', 'add-beside'] : ['keep', 'add-beside'];
}

/**
 * Every path that needs a decision, once and sorted, with the words that are valid for it. No word at all means that
 * groundwork needs the path, so theirs has to move first. Takes the options of `planInstall`.
 * @returns {{ path: string, state: string, allowed: string[] }[]}
 */
export function installCollisions({ kit, kitTexts, target, decisions: { leaveOut, typeLabels } }) {
  const ours = projectKit(kit, kitTexts, typeLabels);
  const kitPaths = new Set(ours.keys());
  const leftOut = leftOutReasons(kitPaths, target, leaveOut);
  const hashed = [...ours.values()].map((entry) => ({ ...entry, sha: entry.sha ?? blobSha(entry.content) }));
  const states = Map.groupBy([...collisionsOf(hashed, target.entries), ...competingCollisions(kitPaths, leftOut, target.entries)], ({ path }) => path);
  const collisions = [...states].map(([path, rows]) => ({ path, state: rows.map(({ state }) => state).join('; ') })).sort(byPath);
  return collisions.map((collision) => ({ ...collision, allowed: allowedDecisions(collision, { ours, leftOut }) }));
}

function mergeTheirs(ours, { target, kitTexts }) {
  const { path } = ours;
  const theirs = own(target.texts, path);
  const { problem, result, content } = mergeText({ path, theirs, ours: kitText(ours, kitTexts) });
  if (problem || theirs.equals(Buffer.from(content))) return { problem, result };
  return { result, entry: { path, mode: target.entries.find((entry) => entry.path === path).mode, content } };
}

function placeBeside(ours, { target }) {
  const { path } = ours;
  const place = `${BESIDE_ROOT}${path}`;
  const isTaken = collisionsOf([{ path: place }], target.entries).some((collision) => collision.path === place);
  return isTaken ? { problem: `the place ${quote(place)} is taken` } : { result: `ours added as ${place}`, entry: { ...ours, path: place } };
}

const ACTIONS = { keep: () => ({ result: 'theirs stays unchanged' }), merge: mergeTheirs, 'add-beside': placeBeside };

function decide({ path, state, allowed }, context) {
  if (allowed.length === 0) return { problem: `${quote(path)}: ${state}, and groundwork needs this path; rename or move theirs first` };
  const decision = own(context.files, path) ?? (path === PR_METADATA_PATH ? 'keep' : undefined);
  const refuse = (what, words) => ({ problem: `${quote(path)}: ${what}; use ${orList(words)}` });
  if (decision === undefined) return refuse(`${state}, and has no decision`, allowed);
  if (!allowed.includes(decision)) return refuse(`${state}, and ${quote(decision)} is not possible`, allowed);
  const { problem, result, entry } = ACTIONS[decision](context.ours.get(path), context);
  if (problem) return refuse(problem, allowed.filter((word) => word !== decision));
  return { row: { path, state, decision, result }, entry };
}

/**
 * The additive install as data: no I/O, and nothing of the project changes without a decision.
 * @param {{ kit: import('./bootstrap-tree.mjs').TreeEntry[], kitTexts: Record<string, string>,
 *   target: { entries: { path: string, type: string, mode: string, sha: string }[], texts: Record<string, Buffer>,
 *     tags: string[], labels: string[] },
 *   decisions: { files: Record<string, string>, leaveOut: string[], typeLabels: Record<string, string> } }} options
 * @throws {InstallPlanError} with every problem at once
 */
export function planInstall({ kit, kitTexts, target, decisions }) {
  const { files, leaveOut, typeLabels } = decisions;
  const installed = installedProblems(target.entries);
  if (installed.length > 0) throw new InstallPlanError(installed);

  const kitPaths = new Set(kit.map(({ path }) => path));
  const leftOut = leftOutReasons(kitPaths, target, leaveOut);
  const ours = projectKit(kit, kitTexts, typeLabels);
  const collisions = installCollisions({ kit, kitTexts, target, decisions });
  const colliding = new Set(collisions.map(({ path }) => path));
  const outcomes = collisions.map((collision) => decide(collision, { files, ours, target, kitTexts }));
  const problems = [...leaveOut.flatMap((path) => leaveOutProblem(path, kitPaths)), ...labelProblems(typeLabels, target.labels),
    ...outcomes.flatMap(({ problem }) => problem ?? []),
    ...Object.keys(files).filter((path) => !colliding.has(path)).map((path) => `${quote(path)}: has no collision; remove the row`)];
  if (problems.length > 0) throw new InstallPlanError(problems);

  const table = outcomes.map(({ row }) => row);
  const unmerged = table.filter(({ decision }) => decision !== 'merge').map(({ path }) => path);
  // Without a collision, a path the project already has is identical to ours.
  const present = new Set(target.entries.map(({ path }) => path));
  const kept = [...new Set([...unmerged, ...leftOut.keys(), ...(present.has(PR_METADATA_PATH) ? [PR_METADATA_PATH] : [])])].sort(compare);
  const added = [...ours.values()].filter(({ path }) => !colliding.has(path) && !leftOut.has(path) && !present.has(path));
  const keptFile = { path: KEPT_FILES_PATH, mode: '100644', content: jsonText({ schemaVersion: 1, kept }) };
  // A settings entry that was rewritten lost its event policy.
  const policyRow = kit.includes(ours.get(SETTINGS_PATH)) ? [] : [{ path: SETTINGS_PATH, reason: LEFT_OUT.eventPolicy }];
  return {
    entries: [...added, ...outcomes.flatMap(({ entry }) => entry ?? []), keptFile].sort(byPath),
    table,
    leftOut: [...[...leftOut].map(([path, reason]) => ({ path, reason })), ...policyRow].sort(byPath),
    kept,
  };
}
