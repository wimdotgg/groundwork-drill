import { setTimeout as delay } from 'node:timers/promises';
import { SettingsError, createMissingLabels, loadDesiredState, repoKind } from '../lib/settings.mjs';
import { applySections, requireReleaseValues, rulesetNameLiteral } from './apply-settings.mjs';
import {
  commitAdoptTree, commitBootstrapTree, createRepo, inspectRepo, latestReleaseTag, readAdoptionGaps, readAdoptionReport, readBlobContents,
  readBlobTexts, readKitVersion, readReleaseTree, readRepositoryRulesets, requireMainHead, requireReplacedRulesets, resolveTagCommit, rulesetRows,
} from './bootstrap-repo.mjs';
import { CODEOWNERS_PATH, adoptTreeEntries, buildBootstrapTree, contentPaths, settingsFiles } from './bootstrap-tree.mjs';
import { findSetupEpic, openSetupEpic, parseSetupTemplates } from './setup-epic.mjs';

const SETUP_TEMPLATES_DIR = 'scripts/groundwork/stubs/setup/';
const LABELS_PATH = '.github/groundwork/labels.json';
const RULESETS_PREFIX = '.github/groundwork/rulesets/';

/** Op identity, read by admin-run (12.1). */
export const OP = 'bootstrap';

/** The repository does not exist when the run starts, so the op mints through `ctx.withToken` (12.1). */
export const TOKEN_SCOPE = 'deferred';

/** Token for everything after the repository exists; shown in `plan`. Keys are the snake_case names of 12.1. */
export const PERMISSIONS = {
  administration: 'write',
  contents: 'write',
  workflows: 'write',
  environments: 'write',
  actions_variables: 'write',
  issues: 'write',
  members: 'read',
  actions: 'read',
};

/** Token for the `POST /orgs/{org}/repos` call alone (2.4). */
export const CREATE_PERMISSIONS = { administration: 'write' };

/** Token for reading `groundwork` and the target's existence, both public data (12.1). */
export const CONTROL_READ_PERMISSIONS = { contents: 'read' };

export const DESCRIPTION_MAX_LENGTH = 350;

const ACCEPTED_LABEL = 'accepted';
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;
const ALLOWED_KEYS = new Set(['description', 'adopt', 'replaceRulesets']);
const NOTHING_TO_ADOPT = new Set(['absent', 'fresh']);

/**
 * @param {object} args parsed JSON object from the dispatch input
 * @returns {string[]} one error per problem; empty when valid
 */
export function validateArgs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return ['args must be a JSON object'];
  const unknown = Object.keys(args).filter((key) => !ALLOWED_KEYS.has(key)).map((key) => `unknown argument "${key}"`);
  // An adopt key with any value but true is reported beside the unknown keys.
  if (Object.hasOwn(args, 'adopt') && args.adopt !== true) unknown.push('adopt must be true when given');
  if (Object.hasOwn(args, 'replaceRulesets')) unknown.push(...replaceRulesetsProblems(args));
  const { description } = args;
  if (typeof description !== 'string' || description === '') return [...unknown, 'description is required: a non-empty string'];
  if (description.length > DESCRIPTION_MAX_LENGTH) return [...unknown, `description must be at most ${DESCRIPTION_MAX_LENGTH} characters`];
  if (!PRINTABLE_ASCII.test(description)) return [...unknown, 'description must be printable ASCII'];
  return unknown;
}

function replaceRulesetsProblems({ adopt, replaceRulesets }) {
  if (adopt !== true) return ['replaceRulesets is only allowed with adopt: true'];
  const valid = Array.isArray(replaceRulesets) && replaceRulesets.every((name) => typeof name === 'string' && name !== '');
  return valid ? [] : ['replaceRulesets must be an array of non-empty strings'];
}

/** @param {Record<string, string|undefined>} env the dispatch input, re-validated because `ctx` carries no args */
function readArgs(env) {
  let args;
  try {
    args = JSON.parse(env.INPUT_ARGS);
  } catch {
    throw new SettingsError('bootstrap: INPUT_ARGS is not valid JSON');
  }
  const problems = validateArgs(args);
  if (problems.length > 0) throw new SettingsError(`bootstrap: ${problems.join('; ')}`);
  return args;
}

function setupTemplateFiles(contents) {
  return Object.fromEntries(Object.entries(contents)
    .filter(([path]) => path.startsWith(SETUP_TEMPLATES_DIR))
    .map(([path, text]) => [path.slice(SETUP_TEMPLATES_DIR.length), text]));
}

/** @returns {string|undefined} why the target state rules the run out */
function refusal(state, { org, repo, adopt }) {
  // Both bootstrap tokens read public data only, so a private repository inspects as absent.
  if (adopt && NOTHING_TO_ADOPT.has(state)) return `adopt: ${org}/${repo} is ${state === 'absent' ? 'absent or private (these tokens read public data only)' : state}, nothing to adopt`;
  if (state === 'foreign' && !adopt) return `${org}/${repo} exists and is neither a groundwork project nor a fresh auto_init repository`;
  return undefined;
}

/** The built kit tree of 14.2 step 5 for `tag`. */
async function readKit({ client, org, controlRepo, repo, description, tag }) {
  const tagSha = await resolveTagCommit({ client, org, controlRepo, tag });
  const entries = await readReleaseTree({ client, org, controlRepo, commitSha: tagSha });
  const contents = await readBlobTexts({ client, org, controlRepo, entries, paths: contentPaths(entries) });
  const treeEntries = buildBootstrapTree({ entries, contents, org, controlRepo, repo, description, tag, tagSha });
  return { treeEntries, contents };
}

const gapLine = ({ name, fail, detail }) => `${fail ? 'FAIL' : 'ok'} ${name}: ${detail}`;

async function readTargetCodeowners({ client, org, repo, tree }) {
  if (!tree.some((entry) => entry.path === CODEOWNERS_PATH)) return undefined;
  const texts = await readBlobTexts({ client, org, controlRepo: repo, entries: tree, paths: [CODEOWNERS_PATH] });
  return texts[CODEOWNERS_PATH];
}

/** Spec 14.4: apply repeats the failing rows and stops on any; otherwise the kit entries to merge over the tree it read. */
async function readAdoption({ client, org, repo, kit, log }) {
  const { rows, headSha, treeSha, tree } = await readAdoptionGaps({ client, org, repo, kitEntries: kit.treeEntries });
  for (const row of rows) log(gapLine(row));
  const failing = rows.filter((row) => row.fail);
  if (failing.length > 0) throw new SettingsError(`adopt preflight failed: ${failing.map(({ name, detail }) => `${name}: ${detail}`).join('; ')}`);
  const codeowners = await readTargetCodeowners({ client, org, repo, tree });
  const treeEntries = adoptTreeEntries({ treeEntries: kit.treeEntries, contents: kit.contents, target: { tree, codeowners } });
  return { treeEntries, pin: { headSha, treeSha }, gaps: rows };
}

/** Steps 1 and 2 of 14.2 plus everything derived from the release tree, so a bad template fails before any write. */
async function readSource({ client, org, controlRepo, repo, args, adminBot, log }) {
  const { description } = args;
  const state = await inspectRepo({ client, org, repo, adminBot });
  const refused = refusal(state, { org, repo, adopt: args.adopt === true });
  if (refused !== undefined) throw new SettingsError(refused);
  if (state === 'ours') await refuseAfterSetupAcceptance({ client, org, repo, adminBot });
  const tag = state === 'ours'
    ? await readKitVersion({ client, org, repo })
    : await latestReleaseTag({ client, org, controlRepo });
  const kit = await readKit({ client, org, controlRepo, repo, description, tag });
  const templates = parseSetupTemplates(setupTemplateFiles(kit.contents), { org, repo, description });
  // An adopted repository never gets the full-tree commit: its kit entries are merged over the tree the preflight read.
  const adoption = state === 'foreign' ? await readAdoption({ client, org, repo, kit, log }) : undefined;
  const treeEntries = adoption?.treeEntries ?? kit.treeEntries;
  // An `ours` repository already holds the commit, which reads no blob.
  const blobs = state === 'ours' ? new Map() : await readBlobContents({ client, org, controlRepo, entries: treeEntries });
  return { state, tag, treeEntries, contents: kit.contents, templates, blobs, pin: adoption?.pin, gaps: adoption?.gaps, replaceRulesets: args.replaceRulesets };
}

/**
 * Spec 14.4 preflight, printed in admin-run `plan` before the owner approves. GET calls only, with the `plan` job's
 * token; failing rows do not fail `plan`, because `apply` repeats them and stops.
 */
export async function plan({ client, org, controlRepo, request, config }) {
  if (request.args.adopt !== true) return {};
  try {
    return await adoptionPlan({ client, org, controlRepo, request, config });
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    return { problem: error.message };
  }
}

/** Any shape but a list of objects with a string name, unparsable JSON included, is one SettingsError, so `plan` reports a problem. */
function kitLabels(kit) {
  const problem = new SettingsError(`${LABELS_PATH} in the release tree is missing or not a label list`);
  let labels;
  try {
    labels = JSON.parse(settingsFiles(kit.treeEntries, kit.contents)[LABELS_PATH]).labels;
  } catch {
    throw problem;
  }
  if (!Array.isArray(labels) || !labels.every((label) => typeof label?.name === 'string')) throw problem;
  return labels;
}

const reportFacts = (rows) => rows.map(({ name, detail }) => `report ${name}: ${detail}`);

/** Ruleset names the kit declares: each `rulesets/<name>.json` file holds the ruleset of that name. */
function kitRulesetNames(kit) {
  const files = Object.keys(settingsFiles(kit.treeEntries, kit.contents)).filter((path) => path.startsWith(RULESETS_PREFIX));
  return new Set(files.map((path) => path.slice(RULESETS_PREFIX.length, -'.json'.length)));
}

/** A rerun deletes an undeclared ruleset only when replaceRulesets names it, so the owner approves it against this list. */
async function oursPlan({ client, org, controlRepo, repo, description }) {
  const kit = await readKit({ client, org, controlRepo, repo, description, tag: await readKitVersion({ client, org, repo }) });
  const rows = rulesetRows(await readRepositoryRulesets({ client, org, repo }), 'repository rulesets', kitRulesetNames(kit));
  return { facts: ['Adopt: the target is a groundwork project, so bootstrap resumes as usual', ...reportFacts(rows)] };
}

async function adoptionPlan({ client, org, controlRepo, request, config }) {
  const { targetRepo: repo, args } = request;
  const state = await inspectRepo({ client, org, repo, adminBot: `${config.apps.admin}[bot]` });
  if (state === 'ours') return oursPlan({ client, org, controlRepo, repo, description: args.description });
  const refused = refusal(state, { org, repo, adopt: true });
  if (refused !== undefined) return { problem: refused };
  const tag = await latestReleaseTag({ client, org, controlRepo });
  const kit = await readKit({ client, org, controlRepo, repo, description: args.description, tag });
  const { rows, empty, headSha, tree, rulesets } = await readAdoptionGaps({ client, org, repo, kitEntries: kit.treeEntries });
  const report = await readAdoptionReport({ client, org, repo, kitLabels: kitLabels(kit).map((label) => label.name), empty, tree, rulesets });
  const failing = rows.filter((row) => row.fail).length;
  // admin-run cuts each fact at 200 characters, so the outcome is its own fact and neither carries the target name.
  const outcome = failing > 0 ? 'Apply stops before any write' : 'If the target is still foreign when apply runs, apply merges the kit into main at the target head';
  const heading = `Adoption preflight against ${tag}: ${failing} failing row(s)`;
  // Apply reads the head again and prints it, so the owner can compare the two.
  const head = `target head: ${headSha ?? 'none'}`;
  return { facts: [heading, outcome, head, ...rows.map(gapLine), ...reportFacts(report)] };
}

/** @returns {string[]} the `- step: result` lines of an `applySections` summary */
const stepLines = ({ summary }) => summary.split('\n').filter((line) => line.startsWith('- '));

const commitLine = (kind, commit) => `- ${kind} commit: ${commit.created ? `pushed ${commit.sha}` : 'already on main'}`;

/**
 * Steps 4 and 5 of 14.2. An adopted repository gets only its missing kit labels before the kit merge; the full sync,
 * which changes and deletes project labels for good, runs once the ref update landed (14.4).
 */
async function labelsAndCommit({ client, org, repo, source, sleep, sections, settingsRoot }) {
  const kit = { client, org, repo, tag: source.tag, treeEntries: source.treeEntries, blobs: source.blobs, sleep };
  if (source.pin === undefined) {
    const labels = stepLines(await sections(['labels']));
    return [...labels, commitLine('bootstrap', await commitBootstrapTree(kit))];
  }
  // The full sync that validates the settings runs after the commit here, so validate before the first write.
  const { labels } = await loadDesiredState({ root: settingsRoot });
  await requireMainHead({ client, org, repo, headSha: source.pin.headSha });
  const replaced = await requireReplacedRulesets({ client, org, repo, names: source.replaceRulesets });
  const created = await createMissingLabels({ client, org, repo, labels });
  const commit = await commitAdoptTree({ ...kit, pin: source.pin });
  // Target-chosen names go into the markdown summary as escaped literals inside one code span, so they stay inert.
  const named = replaced.length > 0 ? `\`${replaced.map(rulesetNameLiteral).join(', ')}\`` : 'none';
  return [`- rulesets named for replacement: ${named}`, `- labels (missing kit labels): ${created} created`, commitLine('adopt', commit), ...stepLines(await sections(['labels']))];
}

/** Owner decision on #167 (Q4): once the setup epic is accepted or closed, `apply-settings` is the repair path. */
async function refuseAfterSetupAcceptance({ client, org, repo, adminBot }) {
  const epic = await findSetupEpic({ client, org, repo, adminBot });
  if (epic === undefined) return;
  const accepted = (epic.labels ?? []).some((label) => (label.name ?? label) === ACCEPTED_LABEL);
  if (!accepted && epic.state !== 'closed') return;
  throw new SettingsError(`${org}/${repo} setup epic #${epic.number} is ${accepted ? 'accepted' : 'closed'}: bootstrap will not rerun, use apply-settings to repair settings`);
}

async function applyToTarget({ ctx, source, adminBot, minted, seams }) {
  const { client, token } = minted;
  const { sleep, settingsDependencies } = seams;
  const { org, repo } = ctx;
  const { settingsRoot, config } = await ctx.writeSettings(settingsFiles(source.treeEntries, source.contents));
  // Spec 14.4: on every bootstrap path the rulesets step deletes an undeclared ruleset only when the owner named it.
  const targetContext = { ...ctx, client, token, settingsRoot, config, replaceRulesets: source.replaceRulesets ?? [] };
  const sections = (groups) => applySections(targetContext, groups, settingsDependencies);
  const lines = [];

  lines.push(...await labelsAndCommit({ client, org, repo, source, sleep, sections, settingsRoot }));
  for (const groups of [['settings'], ['rulesets'], ['variables']]) lines.push(...stepLines(await sections(groups)));
  const epic = await openSetupEpic({ client, org, repo, templates: source.templates, adminBot, sleep });
  lines.push(`- setup epic: #${epic.epic}, ${epic.created.length} issue(s) created`);
  // GitHub seeds its default labels asynchronously after the repository is created, possibly during the first pass.
  const cleanup = await sections(['labels']);
  lines.push(...stepLines(cleanup).map((line) => line.replace('- labels:', '- labels (final pass):')));
  return lines;
}

/**
 * Pass 1 of spec 14.2, steps 1 to 9; admin-run adds the closing `check`. Every step is idempotent, so a
 * rerun after a failure resumes.
 * @param {object} ctx admin-run context for a `deferred` op
 * @param {{ sleep?: (ms: number) => Promise<unknown>, settingsDependencies?: object }} [seams] tests only
 * @returns {Promise<{ ok: boolean, summary: string }>}
 */
export async function run(ctx, { sleep = delay, settingsDependencies } = {}) {
  const { org, repo } = ctx;
  const { controlRepo, apps } = ctx.config;
  if (repoKind(repo, ctx.config) === 'control') throw new SettingsError(`bootstrap must not target the control repository ${controlRepo}`);
  const args = readArgs(ctx.env);
  const { description } = args;
  // The settings group needs these after the repository and the commit exist; failing here leaves nothing half-made.
  requireReleaseValues(ctx.env);
  const adminBot = `${apps.admin}[bot]`;

  ctx.log('reading the release tree');
  const source = await ctx.withToken(
    { repositories: [controlRepo], permissions: CONTROL_READ_PERMISSIONS },
    ({ client }) => readSource({ client, org, controlRepo, repo, args, adminBot, log: ctx.log }),
  );
  const lines = [`- inspect: ${source.state}`, `- release tag: ${source.tag}`];
  if (source.pin !== undefined) lines.push(`- target head: ${source.pin.headSha}`, ...source.gaps.map((row) => `- ${gapLine(row)}`));
  if (source.state === 'absent') {
    ctx.log('creating the repository');
    await createRepo({ withToken: ctx.withToken, org, controlRepo, repo, description, permissions: CREATE_PERMISSIONS });
  }
  lines.push(`- create repository: ${source.state === 'absent' ? 'created' : 'skipped'}`);
  const applied = await ctx.withToken(
    { repositories: [repo], permissions: PERMISSIONS },
    (minted) => applyToTarget({ ctx, source, adminBot, minted, seams: { sleep, settingsDependencies } }),
  );
  return { ok: true, summary: [`### ${OP} ${org}/${repo}`, '', ...lines, ...applied].join('\n') };
}
