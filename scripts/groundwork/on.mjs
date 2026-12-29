// The step from an installed project to an enforced one: every check first, then the ruleset files that the owner imports.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadAdoption } from '../lib/adoption.mjs';
import { CONFIG_DIR, loadConfig } from '../lib/config.mjs';
import { createMissingLabels, loadDesiredState, lookupAppId, resolvePlaceholders } from '../lib/settings.mjs';
import { normalizeLabel, sameLogin } from '../lib/trust.mjs';
import { look } from '../look.mjs';
import { readOnly, readText } from '../look-read.mjs';
import { quote } from '../look-report.mjs';
import { assertKeeper, countUnpassed, requiresGate } from './gate-rules.mjs';
import { refusalText as installRefusalText, refuse, requireTarget } from './install-preview.mjs';
import { requireAgent } from './install-write.mjs';
import { requireOnRules } from './live-rules.mjs';

const PROJECT_CONFIG = `${CONFIG_DIR}/config.json`;
const KEEPER_KEY = 'release';
const MAIN = 'main';
const ON_PREFIX = 'groundwork-';
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/;
// A blocker about a ruleset is only about its name, and the import has its own. An unread installation can mean the token of another project.
const BLOCKER = /^ {2}(?:\[blocks: yes\] (?!WHAT ruleset )|WHAT agent App installation )/;
const UNREAD = /^ {2}(?=WHAT )/;
// Rules for a keeper, an agent or an owner that this checkout does not know would trust somebody else.
const SAME_IDENTITY = [['apps', 'agent'], ['apps', KEEPER_KEY], ['accounts', 'owner']];
const MERGE_SETTINGS = ['allow_squash_merge', 'allow_merge_commit', 'squash_merge_commit_title', 'squash_merge_commit_message', 'allow_auto_merge',
  'allow_update_branch', 'allow_rebase_merge', 'delete_branch_on_merge'];

export const refusalText = (error) => installRefusalText(error).replace(/^install refused/, 'on refused');

const isSameName = (a, b) => a.toLowerCase() === b.toLowerCase();
const hasOnPrefix = (name) => name.toLowerCase().startsWith(ON_PREFIX);

/** The name in the project per kit ruleset. */
export function chooseNames(kits, pairs) {
  const given = pairs.map((pair) => /^(?<kit>[^=]*)=(?<name>.*)$/s.exec(pair)?.groups ?? { kit: pair, name: '' });
  const unknown = given.find(({ kit }, index) => !kits.includes(kit) || given.findIndex((other) => other.kit === kit) !== index);
  if (unknown) refuse(`--name got ${quote(unknown.kit)}, which is no kit ruleset or came before`, `use KIT=NAME with each of ${kits.join(', ')} at most once`);
  const wrong = given.find(({ name }) => !NAME.test(name));
  if (wrong) refuse(`--name cannot use ${quote(wrong.name)}`, 'use 1 to 100 letters, digits, spaces, dots, underscores and hyphens, a letter or digit first');
  const names = new Map(kits.map((kit) => [kit, given.find((pair) => pair.kit === kit)?.name ?? `${ON_PREFIX}${kit}`]));
  const all = [...names.values()];
  const twice = all.find((name, index) => all.findIndex((other) => isSameName(other, name)) !== index);
  if (twice) refuse(`two rulesets would have the name ${quote(twice)}`, 'pass another --name');
  return names;
}

/** The names in the project of the kit rulesets for branches. */
export const branchNamesOf = (rulesets, chosen) => rulesets.filter(({ target }) => target === 'branch').map(({ name }) => chosen.get(name));

/** Only a name of this run with the prefix of On may be disabled: any other is not known to be On's, so its ruleset stays on. */
export function splitByOn(names, chosen) {
  const isOn = (name) => hasOnPrefix(name) && [...chosen.values()].some((other) => isSameName(other, name));
  return { mayDisable: names.filter(isOn), stayOn: names.filter((name) => !isOn(name)) };
}

function openProject(client, target) {
  const read = readOnly(client);
  const base = `/repos/${target}`;
  const dataOf = (what, { denied, data }) =>
    denied ? refuse(`could not read the ${what} of ${target}: ${denied}`, 'check the access of the agent App, then rerun') : data;
  return {
    get: async (what, route = '') => dataOf(what, await read.get(`${base}${route}`)),
    list: async (what, query) => dataOf(what, await read.list(`${base}/${what}`, { query })),
    text: async (file, branch) => dataOf(file, await readText(read, { target, path: file, branch })),
  };
}

function parseConfig(text) {
  try {
    return JSON.parse(text);
  } catch {
    return refuse(`${PROJECT_CONFIG} of the project is not valid JSON`, 'repair it on the default branch, then rerun');
  }
}

function requireConfig(theirs, ours) {
  const required = theirs?.checks?.required;
  const hasChecks = Array.isArray(required) && required.length > 0 && required.every((name) => typeof name === 'string' && name.trim() !== '');
  if (!hasChecks) refuse(`checks.required in ${PROJECT_CONFIG} of the project names no checks`, 'name the checks that Gate has to wait for there, then rerun');
  const other = SAME_IDENTITY.find(([group, key]) => !sameLogin(theirs[group]?.[key], ours[group][key]));
  if (!other) return;
  const [group, key] = other;
  refuse(`${group}.${key} of the project is ${quote(theirs[group]?.[key])}, of this checkout ${quote(ours[group][key])}`,
    'rerun from the checkout that the project was installed from');
}

/** What Look could not read; a blocker refuses. */
async function requireNoBlocker(request) {
  const rows = (await look(request)).split('\n');
  const blockers = rows.filter((row) => BLOCKER.test(row));
  if (blockers.length > 0) refuse(`Look found what stops On:\n${blockers.join('\n')}`, '\nrepair each as its NEXT says, unset GH_TOKEN, then rerun');
  return rows.filter((row) => UNREAD.test(row)).map((row) => row.trimStart());
}

async function requireGatePassed(request) {
  const unpassed = await countUnpassed(request);
  if (unpassed === null) return;
  refuse(`Gate has passed none of the newest pull requests of the project (${unpassed} read), so the rules would stop every merge`,
    'in this order: the environment with the key of the keeper App, GATE_MODE active, one pull request that Gate passes, then this command and the import');
}

/** A personal account has no organization administrator to bypass `main`, and code scanning is not set up yet. */
const forProject = (ruleset) => (ruleset.name !== MAIN ? ruleset
  : { ...ruleset, bypass_actors: [], rules: ruleset.rules.filter(({ type }) => type !== 'code_scanning') });

/** The rulesets of the kit itself, as a project can use them, with the ids of the Apps. */
async function deriveRulesets(kits, github) {
  const hasQueue = kits.some(({ rules }) => rules.some(({ type }) => type === 'merge_queue'));
  const strictRules = kits.find(({ name }) => name === MAIN).rules.filter(({ parameters }) => parameters?.strict_required_status_checks_policy === true);
  // Every Gate check in the files is the keeper's after this, but a file without one passes.
  assertKeeper(kits, await lookupAppId(KEEPER_KEY, github));
  if (hasQueue || !requiresGate({ rules: strictRules })) refuse('too old or altered checkout: a merge queue, or a main that does not strictly require Gate',
    'rerun from a newer, unchanged groundwork checkout');
  return Promise.all(kits.map((ruleset) => resolvePlaceholders(forProject(ruleset), github)));
}

/** One live ruleset; `kit` is the kit ruleset whose name it has. */
function liveRow({ name, target, enforcement }, kit) {
  const row = `${quote(name)} | target: ${quote(target)} | enforcement: ${quote(enforcement)}`;
  // Not offered, because GitHub refuses to import a ruleset under a name that exists.
  if (kit) return `${row} | live, not compared: only the drill proves its rules. If no earlier import made it, pass --name ${kit}=NAME`;
  return target === 'tag' ? `${row} | the keeper App also needs a place in its bypass list, or no release can be tagged: the owner reads that list` : row;
}

function mergeRows(repo, wanted) {
  const liveOf = (key) => (repo[key] == null ? 'unreadable' : quote(repo[key]));
  return MERGE_SETTINGS.filter((key) => repo[key] !== wanted[key])
    .map((key) => `${key} | wanted: ${quote(wanted[key])} | live: ${liveOf(key)} | https://github.com/${repo.full_name}/settings`);
}

function writeRulesets(folder, { kits, files }) {
  const fileOf = (kit) => path.join(folder, `${kit}.json`);
  for (const kit of kits) rmSync(fileOf(kit), { force: true });
  if (files.length > 0) mkdirSync(folder, { recursive: true });
  for (const { kit, ruleset } of files) writeFileSync(fileOf(kit), `${JSON.stringify(ruleset, null, 2)}\n`);
  return files.map(({ kit }) => fileOf(kit));
}

/** Only the drill proves the rules, so what speaks against them here is told and does not stop the run. */
async function liveRulesRow({ client, config, target, branchNames }) {
  try {
    await requireOnRules({ client, base: `/repos/${target}`, keeperId: await lookupAppId(KEEPER_KEY, { client, config }), branchNames });
    return 'they hold for the agent App';
  } catch (error) {
    return `not proven: ${quote(error.message)}`;
  }
}

const section = (title, rows) => [`${title}:`, ...(rows.length > 0 ? rows : ['none']).map((row) => `  ${row}`)];

/**
 * Checks the project and writes the files for the import below `.artifacts/on`. Reads only, unless `createLabels` asks for the missing labels.
 * @param {{ target: string, names: string[], createLabels: boolean }} request each name is KIT=NAME
 * @param {{ client: import('../lib/github.mjs').GitHubClient, root: string }} deps
 * @returns {Promise<{ text: string }>}
 */
export async function planOn({ target, names, createLabels }, { client, root }) {
  requireTarget(target);
  const [config, desired] = await Promise.all([loadConfig({ root }), loadDesiredState({ root })]);
  const kits = desired.rulesets.map(({ name }) => name);
  const chosen = chooseNames(kits, names);
  // Also when nothing is created: what a login of the owner can read says nothing about the agent App.
  await requireAgent({ client, root });
  const project = openProject(client, target);
  const repo = await project.get('settings');
  if (!sameLogin(repo.full_name, target)) refuse(`${target} is now ${quote(repo.full_name)}`, 'rerun with that name');
  const [owner, name] = target.split('/');
  const repoRef = { owner, repo: name };
  const { adopted } = await loadAdoption(client, repoRef);
  if (!adopted) refuse(`groundwork is not installed on the default branch of ${target}`, 'merge the pull request of gw install first');
  const theirs = parseConfig(await project.text(PROJECT_CONFIG, repo.default_branch));
  requireConfig(theirs, config);
  const unread = await requireNoBlocker({ client, target, config, desired, typeLabels: theirs.issueTypeLabels ?? {} });
  await requireGatePassed({ client, repoRef, config });

  const page = `https://github.com/${target}/settings/rules`;
  const rulesets = await deriveRulesets(desired.rulesets, { client, config });
  const live = await project.list('rulesets', { includes_parents: true });
  const kitOf = (entry) => kits.find((kit) => isSameName(chosen.get(kit), entry.name));
  const taken = new Set(live.map(kitOf));
  const unmarked = kits.find((kit) => !taken.has(kit) && !hasOnPrefix(chosen.get(kit)));
  if (unmarked) refuse(`no live ruleset has the name ${quote(chosen.get(unmarked))}, and a new one needs a name that begins with ${ON_PREFIX}`,
    `pass a name with the prefix, for example --name ${unmarked}=${ON_PREFIX}${unmarked}-2`);
  const wayBack = splitByOn([...chosen.values()], chosen);
  const present = new Set((await project.list('labels')).map((label) => normalizeLabel(label.name)));
  const missing = desired.labels.filter((label) => !present.has(normalizeLabel(label.name)));
  if (createLabels) await createMissingLabels({ client, org: owner, repo: name, labels: desired.labels });

  const files = rulesets.filter((ruleset) => !taken.has(ruleset.name)).map((ruleset) => ({ kit: ruleset.name, ruleset: { ...ruleset, name: chosen.get(ruleset.name) } }));
  const liveRules = files.length > 0 ? [] : section('live rules of main and the release tags', [await liveRulesRow({ client, config, target, branchNames: branchNamesOf(rulesets, chosen) })]);
  const written = writeRulesets(path.join(root, '.artifacts/on', owner, name), { kits, files });
  return { text: [
    ...section('ruleset files', written),
    files.length > 0 ? `to import them, the owner opens ${page}, New ruleset, Import a ruleset, one file at a time; then the drill of docs/adopt.md, with the same --name`
      : 'nothing to import; next is the drill of docs/adopt.md, with the same --name',
    ...liveRules,
    `way back: set these names to Disabled at ${page}, repair, then run Look again`,
    ...section('names', wayBack.mayDisable.map(quote)),
    ...(wayBack.stayOn.length > 0 ? [`left out of the names, because these are the project's own and stay on: ${wayBack.stayOn.map(quote).join(', ')}`] : []),
    ...section('live rulesets, untouched', live.map((entry) => liveRow(entry, kitOf(entry)))),
    ...section('merge settings to change by hand', mergeRows(repo, desired.settings.repository)),
    ...section(createLabels ? 'labels created' : 'labels the project lacks, --create-labels creates them', missing.map((label) => quote(label.name))),
    ...section('Look could not read, for the owner to check', unread),
    createLabels ? 'the rulesets, workflows, environments and deploys of the project stay as they are, and its existing labels are unchanged'
      : 'the rulesets, workflows, labels, environments and deploys of the project stay as they are', ''].join('\n') };
}
