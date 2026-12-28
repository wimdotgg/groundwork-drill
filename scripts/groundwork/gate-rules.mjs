// Which required checks the branch rulesets get. Gate that never answers would stop every merge, so a repository
// keeps the old checks until the keeper has passed a pull request there.
import { apiPath } from '../lib/github.mjs';
import { SettingsError, lookupAppId } from '../lib/settings.mjs';
import { readGateResult } from '../gate/gate-result.mjs';
import { TITLES, checkNames } from '../gate/post.mjs';

export const REQUIRED_CHECKS_ARG = 'requiredChecks';
export const OLD_CHECKS_VALUE = 'old';
const ACTIVE = 'active';
const ENFORCED = 'active';
const GATE_CHECKS = checkNames({ mode: ACTIVE });
const KEEPER_KEY = 'release';
const REQUIRED_CHECKS_RULE = 'required_status_checks';
const GITHUB_ACTIONS_APP_ID = 15368;
const OLD_CHECKS = ['Check', 'PR metadata', 'pr-size'].map((context) => ({ context, integration_id: GITHUB_ACTIONS_APP_ID }));
const RECENT_PULLS = { state: 'all', sort: 'updated', direction: 'desc', per_page: 30 };
const REQUIRE_GATE_STEP = `Next: run \`apply-settings\` without ${REQUIRED_CHECKS_ARG} to require Gate`;
const RULESETS_PATH = '/repos/{owner}/{repo}/rulesets';

const checksOf = (rule) => (rule.type === REQUIRED_CHECKS_RULE ? rule.parameters?.required_status_checks ?? [] : []);
const gateChecksOf = (rule) => checksOf(rule).filter(({ context }) => GATE_CHECKS.includes(context));
export const requiresGate = (ruleset) => (ruleset.rules ?? []).some((rule) => gateChecksOf(rule).length > 0);
const namesOf = (rulesets) => rulesets.filter(requiresGate).map(({ name }) => name).join(', ');

export function assertKeeper(rulesets, keeperId) {
  const gated = rulesets.filter(requiresGate);
  for (const { name, rules } of gated) {
    const foreign = rules.flatMap(gateChecksOf).find((check) => check.integration_id !== keeperId);
    if (!foreign) continue;
    // Numbers first: admin-run cuts a refusal at 200 characters.
    const files = gated.map((ruleset) => `rulesets/${ruleset.name}.json`).join(' and ');
    throw new SettingsError(`rulesets/${name}.json requires Gate from App ${foreign.integration_id}, the keeper is App ${keeperId}: put ${keeperId} in ${files}`);
  }
}

async function isRequiredLive({ client, repoRef, keeperId }) {
  const summaries = await client.paginate(apiPath(RULESETS_PATH, repoRef), { query: { includes_parents: false } });
  for (const { id } of summaries) {
    const { data } = await client.request('GET', apiPath(`${RULESETS_PATH}/{id}`, { ...repoRef, id }));
    const isKeepers = (data.rules ?? []).flatMap(gateChecksOf).some((check) => check.integration_id === keeperId);
    if (isKeepers && data.enforcement === ENFORCED) return true;
  }
  return false;
}

/** How many pull requests were read without a pass; null as soon as one has passed. */
export async function countUnpassed({ client, repoRef, config }) {
  const { data: pulls } = await client.request('GET', apiPath('/repos/{owner}/{repo}/pulls', repoRef), { query: RECENT_PULLS });
  for (const { head, base } of pulls) {
    const result = await readGateResult({ client, repo: repoRef, config }, { headSha: head.sha, baseRef: base.ref, modes: [ACTIVE] });
    if (result?.title === TITLES.pass && !result.hasUnfinished) return null;
  }
  return pulls.length;
}

function replaceGate(ruleset) {
  const rules = ruleset.rules.map((rule) => (gateChecksOf(rule).length === 0 ? rule
    : { ...rule, parameters: { ...rule.parameters, required_status_checks: structuredClone(OLD_CHECKS) } }));
  return { ...ruleset, rules };
}

/**
 * The rulesets this repository gets now, with one line on why when Gate is left out. A live, enforced ruleset that
 * requires Gate from the keeper settles it: old results disappear, and that must not bring the old checks back. The same
 * name from another App says nothing about this Gate.
 * @param {{ client: import('../lib/github.mjs').GitHubClient, repoRef: import('../lib/github.mjs').RepoRef,
 *   config: import('../lib/config.mjs').Config, rulesets: import('../lib/settings.mjs').Ruleset[] }} input
 */
export async function rulesetsFor({ client, repoRef, config, rulesets }) {
  if (!rulesets.some(requiresGate)) return { rulesets, notice: null };
  const keeperId = await lookupAppId(KEEPER_KEY, { client, config });
  assertKeeper(rulesets, keeperId);
  const github = { client, repoRef, config, keeperId };
  const unpassed = await isRequiredLive(github) ? null : await countUnpassed(github);
  if (unpassed === null) return { rulesets, notice: null };
  const notice = `${namesOf(rulesets)} keep the old checks, because the keeper has passed none of the newest pull requests in ${repoRef.owner}/${repoRef.repo} (${unpassed} read). `
    + 'Next: do "Gate sweep: owner only" in docs/setup.md, let Gate pass one pull request, then run `apply-settings` again';
  return { rulesets: rulesets.map((ruleset) => (requiresGate(ruleset) ? replaceGate(ruleset) : ruleset)), notice };
}

/** Only apply-settings accepts the argument; the check that admin-run starts after it reads the same input. */
export const asksForOldChecks = (env) => JSON.parse(env.INPUT_ARGS || '{}')[REQUIRED_CHECKS_ARG] === OLD_CHECKS_VALUE;

/** The way back: only the rulesets that require Gate, and no request, so that no fault of Gate or its settings can block it. */
export function oldRulesets(rulesets) {
  const gated = rulesets.filter(requiresGate);
  if (gated.length === 0) throw new SettingsError(`no ruleset file requires Gate, so ${REQUIRED_CHECKS_ARG} has nothing to put back`);
  const notice = `the old checks are in force on request in ${namesOf(gated)}; only these rulesets were written and compared. ${REQUIRE_GATE_STEP}`;
  return { rulesets: gated.map(replaceGate), notice };
}

/** For a repository where Gate works: the line that explains live rulesets on which the way back was taken. */
export function wayBackNotice(rulesets, live) {
  const hasOldChecks = ({ rules = [] }) => OLD_CHECKS.every(({ context }) => rules.flatMap(checksOf).some((check) => check.context === context));
  const old = rulesets.filter((ruleset) => requiresGate(ruleset) && live.some((entry) => entry.name === ruleset.name && hasOldChecks(entry)));
  if (old.length === 0) return null;
  return `Gate works here and the old checks are in force in ${namesOf(old)}. ${REQUIRE_GATE_STEP}`;
}
