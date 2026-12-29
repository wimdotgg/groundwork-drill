import { spawn } from 'node:child_process';
import { ConfigError } from '../lib/config.mjs';
import { GitHubError, apiPath } from '../lib/github.mjs';
import {
  SettingsError, appliesToKind, assertionState, loadDesiredState, namedEventPolicies, readSignals, repoKind, resolvePlaceholders, sameEventPolicy,
} from '../lib/settings.mjs';
import { normalizeLabel, resolveActor } from '../lib/trust.mjs';
import { OLD_CHECKS_VALUE, REQUIRED_CHECKS_ARG, asksForOldChecks, oldRulesets, rulesetsFor } from './gate-rules.mjs';

/** @typedef {import('../lib/github.mjs').GitHubClient} GitHubClient */
/** @typedef {import('../lib/settings.mjs').DesiredState} DesiredState */
/** @typedef {import('../lib/settings.mjs').Signals} Signals */
/** @typedef {{ client: GitHubClient, token: string, org: string, repo: string|null, settingsRoot: string,
 *   config: import('../lib/config.mjs').Config, env: Record<string, string|undefined>, log: (line: string) => void,
 *   recordCall?: (call: { method: string, path: string, status: number|null }) => void }} OpContext */
/** @typedef {{ args: string[], stdin: string, env: Record<string, string|undefined> }} GhInvocation */
/** @typedef {{ spawnGh: (invocation: GhInvocation) => Promise<{ code: number|null, stderr: string }> }} Dependencies */

export const OP = 'apply-settings';
export const TOKEN_SCOPE = 'target';
export const PERMISSIONS = {
  administration: 'write',
  environments: 'write',
  actions_variables: 'write',
  issues: 'write',
  contents: 'read',
  members: 'read',
  actions: 'read',
};

const REPO_TEMPLATE = '/repos/{owner}/{repo}';
const TEAM_REPO_PATH = '/orgs/{org}/teams/{team}/repos/{org}/{repo}';
const ENVIRONMENT_PATH = '/environments/{name}';
const BRANCH_POLICIES_PATH = `${ENVIRONMENT_PATH}/deployment-branch-policies`;
const CODE_SCANNING_SETUP_KEY = 'code_scanning_default_setup';
const CODE_SCANNING_RULE = 'code_scanning';
const MAIN_RULESET = 'main';
const RELEASE_ENVIRONMENT = 'release';
const SECURITY_ENDPOINTS = {
  private_vulnerability_reporting: '/private-vulnerability-reporting',
  vulnerability_alerts: '/vulnerability-alerts',
  automated_security_fixes: '/automated-security-fixes',
};
const ACTIONS_ENDPOINTS = {
  permissions: '/actions/permissions',
  workflow: '/actions/permissions/workflow',
  fork_pr_contributor_approval: '/actions/permissions/fork-pr-contributor-approval',
};
const RELEASE_WRITES = [
  { command: 'secret', name: 'RELEASE_APP_KEY' },
  { command: 'variable', name: 'RELEASE_APP_CLIENT_ID' },
];
const DEPLOYMENT_BRANCH_POLICY = { protected_branches: false, custom_branch_policies: true };
const REPOSITORY_RULESET_SOURCE = 'Repository';
const GH_ENVIRONMENT_ALLOWLIST = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR'];

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const firstLine = (text) => String(text ?? '').trim().split(/\r?\n/)[0] || 'no output';
const refKey = (ref) => `${ref.type}:${ref.name}`;

/**
 * @param {unknown} args parsed JSON object from admin-run
 * @returns {string[]} problems; empty when valid
 */
export function validateArgs(args) {
  if (!isPlainObject(args)) return ['args must be a JSON object'];
  const problems = Object.keys(args).filter((key) => key !== REQUIRED_CHECKS_ARG).map((key) => `unknown key "${key}"`);
  const isKnown = !Object.hasOwn(args, REQUIRED_CHECKS_ARG) || args[REQUIRED_CHECKS_ARG] === OLD_CHECKS_VALUE;
  return isKnown ? problems : [...problems, `${REQUIRED_CHECKS_ARG} must be "${OLD_CHECKS_VALUE}" when given`];
}

/** @returns {Promise<{ code: number|null, stderr: string }>} */
function spawnGh({ args, stdin, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', args, { env, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => reject(new GitHubError(`cannot run gh: ${firstLine(error.message)}`)));
    child.on('close', (code) => resolve({ code, stderr }));
    // EPIPE when gh exits before reading stdin; the failure surfaces through the exit code.
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

const DEFAULT_DEPENDENCIES = { spawnGh };

function repoRequest(context, { method, suffix = '', params = {}, body }) {
  const path = apiPath(`${REPO_TEMPLATE}${suffix}`, { ...params, ...context.repoRef });
  return context.client.request(method, path, body === undefined ? {} : { body });
}

function repoList(context, { suffix, itemsKey, params = {}, query }) {
  const path = apiPath(`${REPO_TEMPLATE}${suffix}`, { ...params, ...context.repoRef });
  return context.client.paginate(path, { itemsKey, query });
}

function describeCounts(counts) {
  const parts = Object.entries(counts).filter(([, count]) => count > 0).map(([name, count]) => `${count} ${name}`);
  return parts.length > 0 ? parts.join(', ') : 'nothing to change';
}

async function applyRepository(context) {
  const { settings } = context.desired;
  const body = { ...settings.repository, ...(context.kind === 'control' ? settings.controlRepository : {}) };
  if (Object.keys(body).length === 0) return 'nothing to send';
  await repoRequest(context, { method: 'PATCH', body });
  return 'settings patched';
}

async function applyTeamAccess(context) {
  const teams = context.desired.settings.teamAccess ?? [];
  for (const { team, permission } of teams) {
    const path = apiPath(TEAM_REPO_PATH, { org: context.org, team, repo: context.repoRef.repo });
    await context.client.request('PUT', path, { body: { permission } });
  }
  return `${teams.length} team(s) granted`;
}

function assertKnownKeys(section, values, known) {
  const unknown = Object.keys(values).find((key) => !known.includes(key));
  if (unknown !== undefined) throw new SettingsError(`settings.json: unknown ${section} key "${unknown}"`);
}

/** Code scanning default setup is never sent: it needs a pass 2 decision (spec 10). */
async function applySecurity(context) {
  const security = context.desired.settings.security ?? {};
  assertKnownKeys('security', security, [...Object.keys(SECURITY_ENDPOINTS), CODE_SCANNING_SETUP_KEY]);
  let applied = 0;
  for (const [key, suffix] of Object.entries(SECURITY_ENDPOINTS)) {
    if (security[key] === undefined) continue;
    if (typeof security[key] !== 'boolean') throw new SettingsError(`settings.json: security.${key} must be a boolean`);
    await repoRequest(context, { method: security[key] ? 'PUT' : 'DELETE', suffix });
    applied += 1;
  }
  return `${applied} switch(es) applied`;
}

/** Resolves the only permitted policy before any apply write; unrelated policies are never read by id. */
async function planEventPolicy(context) {
  const [desired] = context.desired.settings.actions?.eventPolicies ?? [];
  if (!desired) return null;
  const live = await repoList(context, { suffix: '/actions/policies', itemsKey: 'policies', query: { has_parents: false } });
  const matches = namedEventPolicies(live, desired.name);
  if (matches.length === 0) return { action: 'created', body: desired };
  const [existing] = matches;
  const invalid = matches.length > 1 || existing.name !== desired.name || existing.source_type !== REPOSITORY_RULESET_SOURCE
    || !Number.isInteger(existing.id);
  if (invalid) throw new SettingsError(`live Actions policy ${desired.name} is unusable: duplicate, case variant, non-Repository source or non-integer id`);
  const detail = (await repoRequest(context, { method: 'GET', suffix: '/actions/policies/{id}', params: { id: existing.id } })).data;
  if (detail.name !== desired.name || detail.source_type !== REPOSITORY_RULESET_SOURCE) {
    throw new SettingsError(`live Actions policy ${existing.id} changed identity`);
  }
  return { action: sameEventPolicy(detail, desired) ? 'unchanged' : 'updated', id: existing.id, body: desired };
}

async function applyActions(context) {
  const actions = context.desired.settings.actions ?? {};
  assertKnownKeys('actions', actions, [...Object.keys(ACTIONS_ENDPOINTS), 'eventPolicies']);
  let applied = 0;
  for (const [key, suffix] of Object.entries(ACTIONS_ENDPOINTS)) {
    if (actions[key] === undefined) continue;
    await repoRequest(context, { method: 'PUT', suffix, body: actions[key] });
    applied += 1;
  }
  const plan = context.eventPolicyPlan;
  if (plan?.action === 'created') await repoRequest(context, { method: 'POST', suffix: '/actions/policies', body: plan.body });
  if (plan?.action === 'updated') {
    await repoRequest(context, { method: 'PUT', suffix: '/actions/policies/{id}', params: { id: plan.id }, body: plan.body });
  }
  const endpoints = `${applied} endpoint(s) applied`;
  return plan ? `${endpoints}; event policy: 1 ${plan.action}` : endpoints;
}

async function applyVariables(context) {
  const wanted = Object.entries(context.desired.settings.variables ?? {})
    .filter(([, spec]) => assertionState(spec.assertWhen, context) === 'hold');
  const counts = { created: 0, updated: 0 };
  if (wanted.length === 0) return describeCounts(counts);
  const live = await repoList(context, { suffix: '/actions/variables', itemsKey: 'variables' });
  for (const [name, spec] of wanted) {
    const entry = live.find((candidate) => candidate.name === name);
    if (!entry) {
      await repoRequest(context, { method: 'POST', suffix: '/actions/variables', body: { name, value: spec.value } });
      counts.created += 1;
    } else if (entry.value !== spec.value) {
      await repoRequest(context, {
        method: 'PATCH', suffix: '/actions/variables/{name}', params: { name }, body: { name, value: spec.value },
      });
      counts.updated += 1;
    }
  }
  return describeCounts(counts);
}

async function lookupUserId(context, login) {
  const response = await context.client.request('GET', apiPath('/users/{login}', { login }));
  if (!Number.isInteger(response.data?.id)) throw new SettingsError(`user ${login} returned no integer id`);
  return response.data.id;
}

async function resolveReviewers(context, reviewers) {
  const resolved = [];
  for (const reviewer of reviewers) {
    resolved.push({ type: 'User', id: await lookupUserId(context, resolveActor(reviewer, context.config)) });
  }
  return resolved;
}

async function syncDeploymentRefs(context, name, desiredRefs) {
  const live = await repoList(context, { suffix: BRANCH_POLICIES_PATH, itemsKey: 'branch_policies', params: { name } });
  const liveKeys = new Set(live.map(refKey));
  const desiredKeys = new Set(desiredRefs.map(refKey));
  const missing = desiredRefs.filter((ref) => !liveKeys.has(refKey(ref)));
  const extras = live.filter((ref) => !desiredKeys.has(refKey(ref)));
  // Add before removing so the environment is never left without a policy that admits main.
  for (const ref of missing) {
    await repoRequest(context, { method: 'POST', suffix: BRANCH_POLICIES_PATH, params: { name }, body: { name: ref.name, type: ref.type } });
  }
  for (const ref of extras) {
    await repoRequest(context, {
      method: 'DELETE', suffix: `${BRANCH_POLICIES_PATH}/{id}`, params: { name, id: ref.id },
    });
  }
  return { added: missing.length, removed: extras.length };
}

async function applyEnvironments(context) {
  const selected = Object.entries(context.desired.settings.environments ?? {})
    .filter(([, spec]) => appliesToKind(spec.repos, context.kind));
  const counts = { environments: selected.length, 'refs added': 0, 'refs removed': 0 };
  for (const [name, spec] of selected) {
    const body = {
      reviewers: await resolveReviewers(context, spec.reviewers ?? []),
      prevent_self_review: spec.prevent_self_review,
      can_admins_bypass: spec.can_admins_bypass,
      deployment_branch_policy: DEPLOYMENT_BRANCH_POLICY,
    };
    await repoRequest(context, { method: 'PUT', suffix: ENVIRONMENT_PATH, params: { name }, body });
    const refs = await syncDeploymentRefs(context, name, spec.deployment_refs ?? []);
    counts['refs added'] += refs.added;
    counts['refs removed'] += refs.removed;
  }
  return describeCounts(counts);
}

/** The child gets an allowlisted environment, so admin keys and the release values never reach it; only stdin carries the latter. */
function ghEnvironment({ env, token }) {
  const childEnv = { GH_PROMPT_DISABLED: '1', GH_TOKEN: token };
  for (const name of GH_ENVIRONMENT_ALLOWLIST) {
    if (env[name] !== undefined) childEnv[name] = env[name];
  }
  return childEnv;
}

export function requireReleaseValues(env) {
  const missing = RELEASE_WRITES.find(({ name }) => !env[name]);
  if (missing) throw new SettingsError(`${missing.name} is not set in the environment`);
}

/** Records the call even when the spawn itself fails (gh missing), with a null status. */
async function spawnRecorded(context, invocation) {
  const call = { method: 'gh', path: invocation.args.join(' ') };
  try {
    const result = await context.dependencies.spawnGh(invocation);
    context.recordCall?.({ ...call, status: result.code });
    return result;
  } catch (error) {
    context.recordCall?.({ ...call, status: null });
    throw error;
  }
}

async function applyReleaseEnvironment(context) {
  requireReleaseValues(context.env);
  const target = `${context.org}/${context.repoRef.repo}`;
  for (const { command, name } of RELEASE_WRITES) {
    const args = [command, 'set', name, '--env', RELEASE_ENVIRONMENT, '--repo', target];
    const { code, stderr } = await spawnRecorded(context, { args, stdin: context.env[name], env: ghEnvironment(context) });
    if (code !== 0) throw new GitHubError(`gh ${command} set ${name} failed: ${firstLine(stderr)}`);
  }
  return `${RELEASE_WRITES.map(({ name }) => name).join(', ')} written to ${RELEASE_ENVIRONMENT}`;
}

async function applyLabels(context) {
  const desired = context.desired.labels;
  const live = await repoList(context, { suffix: '/labels' });
  const liveByName = new Map(live.map((label) => [normalizeLabel(label.name), label]));
  const wanted = new Set(desired.map((label) => normalizeLabel(label.name)));
  const counts = { created: 0, updated: 0, deleted: 0 };
  for (const label of desired) {
    const entry = liveByName.get(normalizeLabel(label.name));
    const body = { color: label.color, description: label.description };
    if (!entry) {
      await repoRequest(context, { method: 'POST', suffix: '/labels', body: { name: label.name, ...body } });
      counts.created += 1;
    } else if (normalizeLabel(entry.color) !== normalizeLabel(label.color) || (entry.description ?? '') !== label.description) {
      await repoRequest(context, { method: 'PATCH', suffix: '/labels/{name}', params: { name: entry.name }, body });
      counts.updated += 1;
    }
  }
  for (const entry of live.filter((label) => !wanted.has(normalizeLabel(label.name)))) {
    await repoRequest(context, { method: 'DELETE', suffix: '/labels/{name}', params: { name: entry.name } });
    counts.deleted += 1;
  }
  return describeCounts(counts);
}

/** Spec 9.1: `main` goes out without code_scanning until CodeQL is configured or pass 2 has run. */
function withoutDeferredRules(ruleset, signals) {
  const deferred = ruleset.name === MAIN_RULESET && signals.pass2Ran === false && signals.codeScanningConfigured === false;
  if (!deferred) return ruleset;
  return { ...ruleset, rules: ruleset.rules.filter((rule) => rule.type !== CODE_SCANNING_RULE) };
}

const hasCodeScanning = (ruleset) => ruleset.rules.some((rule) => rule.type === CODE_SCANNING_RULE);

/**
 * Fails closed before any write, so deleting undeclared rulesets or a stale template never drops `main` or its
 * code_scanning rule. Only a readable "pass 2 has not run" lets a main without code_scanning through.
 */
function assertPass2Gate(desiredRulesets, signals) {
  const desiredMain = desiredRulesets.find((ruleset) => ruleset.name === MAIN_RULESET);
  if (!desiredMain) throw new SettingsError(`no ${MAIN_RULESET} ruleset is desired; refusing to apply rulesets that would delete it`);
  if (!hasCodeScanning(desiredMain)) {
    if (signals.pass2Ran === false) return;
    throw new SettingsError('pass 2 has run or its state is unreadable, and the desired main ruleset has no code_scanning rule; refusing to remove it');
  }
  if (signals.pass2Ran === null || signals.codeScanningConfigured === null) {
    throw new SettingsError('code_scanning signals are unreadable; not sending the main ruleset');
  }
}

/** A case-only difference misses the exact-name match in applyRulesets, so the apply would create a second ruleset or fail on a name clash. */
function assertNoCaseOnlyNameClash(live, bodies) {
  for (const body of bodies) {
    const clash = live.find((candidate) => candidate.name !== body.name && candidate.name.toLowerCase() === body.name.toLowerCase());
    if (clash) throw new SettingsError(`live ruleset "${clash.name}" differs from desired "${body.name}" only by case; rename one`);
  }
}

/**
 * A ruleset name as an ASCII JSON string literal that pastes into `--args`: run pages show printable ASCII only and turn
 * `<>|` and backticks into quotes, so those characters and every non-ASCII one become `\u` escapes.
 */
export const rulesetNameLiteral = (name) => JSON.stringify(name).replace(/[^\x20-\x7e]|[`<>|]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Bootstrap passes `replaceRulesets` (spec 14.4); routine runs pass none and keep deleting undeclared rulesets. */
function assertNamedForDeletion(undeclared, replaceRulesets) {
  if (replaceRulesets === undefined) return;
  const unnamed = undeclared.filter((candidate) => !replaceRulesets.includes(candidate.name));
  if (unnamed.length === 0) return;
  // Names last: admin-run cuts a refusal at 200 characters, and a cut then costs only names the plan rows carry.
  const reason = 'undeclared repository rulesets not named in replaceRulesets, no ruleset was changed; rerun with adopt: true and replaceRulesets, or delete them in settings/rules';
  throw new SettingsError(`${reason}: ${unnamed.map((candidate) => rulesetNameLiteral(candidate.name)).join(', ')}`);
}

async function applyRulesets(context) {
  const { rulesets } = context.desired;
  const chosen = context.isWayBack ? oldRulesets(rulesets) : await rulesetsFor({ ...context, rulesets });
  const bodies = [];
  for (const ruleset of chosen.rulesets) {
    const resolved = await resolvePlaceholders(ruleset, context);
    bodies.push(withoutDeferredRules(resolved, context.signals));
  }
  const live = await repoList(context, { suffix: '/rulesets', query: { includes_parents: false } });
  assertNoCaseOnlyNameClash(live, bodies);
  const desiredNames = new Set(bodies.map((body) => body.name));
  const undeclared = context.isWayBack ? [] : live.filter((candidate) => candidate.source_type === REPOSITORY_RULESET_SOURCE && !desiredNames.has(candidate.name));
  assertNamedForDeletion(undeclared, context.replaceRulesets);
  const counts = { created: 0, updated: 0, deleted: 0 };
  for (const body of bodies) {
    const existing = live.find((candidate) => candidate.name === body.name);
    if (existing) {
      await repoRequest(context, { method: 'PUT', suffix: '/rulesets/{id}', params: { id: existing.id }, body });
      counts.updated += 1;
    } else {
      await repoRequest(context, { method: 'POST', suffix: '/rulesets', body });
      counts.created += 1;
    }
  }
  for (const entry of undeclared) {
    await repoRequest(context, { method: 'DELETE', suffix: '/rulesets/{id}', params: { id: entry.id } });
    counts.deleted += 1;
  }
  return chosen.notice ? `${describeCounts(counts)}; ${chosen.notice}` : describeCounts(counts);
}

/** `settings` is repository, team access, security, Actions and environments (spec 13.1). */
export const SECTION_GROUPS = ['labels', 'settings', 'variables', 'rulesets'];

// One list for every caller: `run` keeps this order, and a subset keeps the relative order.
const STEPS = [
  { name: 'repository', group: 'settings', apply: applyRepository },
  { name: 'teamAccess', group: 'settings', apply: applyTeamAccess },
  { name: 'security', group: 'settings', apply: applySecurity },
  { name: 'actions', group: 'settings', apply: applyActions },
  { name: 'variables', group: 'variables', apply: applyVariables },
  { name: 'environments', group: 'settings', apply: applyEnvironments },
  { name: 'release environment', group: 'settings', apply: applyReleaseEnvironment },
  { name: 'labels', group: 'labels', apply: applyLabels },
  { name: 'rulesets', group: 'rulesets', apply: applyRulesets },
];

function nameStep(label, error) {
  if (error instanceof GitHubError) return new GitHubError(`${label}: ${error.message}`, error);
  if (error instanceof SettingsError || error instanceof ConfigError) return new SettingsError(`${label}: ${error.message}`, error.file);
  return error;
}

async function runStep(log, label, action) {
  log(label);
  try {
    return await action();
  } catch (error) {
    throw nameStep(label, error);
  }
}

function assertKnownGroups(groups) {
  const unknown = groups.find((group) => !SECTION_GROUPS.includes(group));
  if (unknown !== undefined) throw new SettingsError(`${OP}: unknown section group "${unknown}"`);
  if (groups.length === 0) throw new SettingsError(`${OP}: no section group named`);
}

/**
 * Syncs only the named groups of the target repository to the settings files in `settingsRoot`, in the
 * order of `run`. Stops at the first failed call; every completed step was logged before its calls, so
 * re-running is the recovery path.
 * @param {OpContext} ctx
 * @param {string[]} groups subset of `SECTION_GROUPS`
 * @param {Dependencies} [dependencies] test seam for the `gh` subprocess
 * @returns {Promise<{ ok: boolean, summary: string }>}
 */
export async function applySections(ctx, groups, dependencies = DEFAULT_DEPENDENCIES) {
  if (typeof ctx.repo !== 'string' || ctx.repo === '') throw new SettingsError(`${OP} needs a target repository`);
  assertKnownGroups(groups);
  if (groups.includes('settings')) requireReleaseValues(ctx.env);
  const repoRef = { owner: ctx.org, repo: ctx.repo };
  const kind = repoKind(ctx.repo, ctx.config);
  const desired = await loadDesiredState({ root: ctx.settingsRoot });
  const signals = await runStep(ctx.log, 'reading live signals', () => readSignals(ctx.client, repoRef, { repoKind: kind }));
  if (groups.includes('rulesets')) assertPass2Gate(desired.rulesets, signals);
  const context = { ...ctx, desired, kind, repoRef, dependencies, signals };
  context.eventPolicyPlan = groups.includes('settings') ? await planEventPolicy(context) : null;
  const selected = STEPS.filter((step) => groups.includes(step.group));
  const outcomes = [];
  for (const [index, step] of selected.entries()) {
    const label = `step ${index + 1}/${selected.length} ${step.name}`;
    outcomes.push(`- ${step.name}: ${await runStep(ctx.log, label, () => step.apply(context))}`);
  }
  return { ok: true, summary: [`### ${OP} ${ctx.org}/${ctx.repo}`, '', ...outcomes].join('\n') };
}

/** Syncs every group, in the fixed step order. The way back runs the rulesets step alone, so that no other step can stop it. */
export function run(ctx, dependencies = DEFAULT_DEPENDENCIES) {
  if (asksForOldChecks(ctx.env)) return applySections({ ...ctx, isWayBack: true }, ['rulesets'], dependencies);
  return applySections(ctx, SECTION_GROUPS, dependencies);
}
