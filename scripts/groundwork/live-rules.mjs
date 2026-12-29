// What a project enforces once the owner has imported the rulesets of `gw on`. The drill asks this before its first write:
// with a loose rule its own forbidden tag or merge would go through. The caller quotes what it prints, names and errors included.
import { isList, isText } from '../gate/facts.mjs';
import { GitHubError } from '../lib/github.mjs';
import { refuse } from './install-preview.mjs';

const [GATE, CHECKS] = ['Gate', 'required_status_checks'];
const RELEASE_TAGS = ['refs/tags/v*', '~ALL'];
const IMPORT_FIRST = 'import the rulesets of `gw on` first, then rerun';

// Whatever GitHub leaves out, sends in another type or names in a word unknown here refuses, also beside rules that would do.
const isOneOf = (...words) => (value) => words.includes(value);
const isRule = (item) => isText(item?.type);
const isRuleset = (item) => Number.isSafeInteger(item?.id) && isText(item.name) && isOneOf('branch', 'tag', 'push', 'repository')(item.target);
const isTagRuleset = (item) => isRuleset(item) && item.target === 'tag' && isOneOf('active', 'evaluate', 'disabled')(item.enforcement) && isList(item.rules, isRule)
  && ['include', 'exclude'].every((key) => isList(item.conditions?.ref_name?.[key], isText));
const isCheck = (item) => isText(item?.context) && (item.integration_id === undefined || Number.isSafeInteger(item.integration_id));
const isMainRule = (item) => isRule(item) && (item.type !== 'pull_request' || isList(item.parameters?.allowed_merge_methods, isOneOf('merge', 'squash', 'rebase')))
  && (item.type !== CHECKS || (isOneOf(true, false)(item.parameters?.strict_required_status_checks_policy) && isList(item.parameters.required_status_checks, isCheck)));

export function requireItems(items, isItem, what) {
  if (!isList(items, isItem)) throw new GitHubError(`GitHub returned malformed ${what}`);
  return items;
}

async function requireMainRules({ client, base, keeperId }) {
  const rules = requireItems(await client.paginate(`${base}/rules/branches/main`), isMainRule, 'rules of main');
  const hasGate = rules.some(({ type, parameters }) => type === CHECKS && parameters.strict_required_status_checks_policy
    && parameters.required_status_checks.some((check) => check.context === GATE && check.integration_id === keeperId));
  if (!hasGate) refuse(`main does not require ${GATE} from the keeper's App ${keeperId} on an up to date branch`, IMPORT_FIRST);
  const isSquashOnly = rules.some(({ type, parameters }) => type === 'pull_request' && parameters.allowed_merge_methods.join() === 'squash');
  if (!isSquashOnly) refuse('main does not require a pull request with squash as its only merge method', IMPORT_FIRST);
  // GitHub expects a check once per name and App, however many rulesets require it.
  return new Set(rules.filter(({ type }) => type === CHECKS).flatMap(({ parameters }) => parameters.required_status_checks).map((check) => JSON.stringify([check.context, check.integration_id]))).size;
}

/** The refusals of an earlier run count only while the agent App cannot bypass the branch rulesets of On. */
async function requireBound({ client, base, branchNames }, all) {
  for (const name of branchNames) {
    const isNamed = (item) => isRuleset(item) && item.target === 'branch' && item.name.toLowerCase() === name.toLowerCase();
    const live = all.filter(isNamed);
    const details = await Promise.all(live.map(({ id }) => client.request('GET', `${base}/rulesets/${id}`)));
    const isBound = live.length > 0 && details.every(({ data }, index) => isNamed(data) && data.id === live[index].id && data.enforcement === 'active' && data.current_user_can_bypass === 'never');
    if (!isBound) refuse(`it is not proven that ruleset ${name} binds the agent App`, `run this as the agent App with each --name that \`gw on\` got, set the ruleset to Active, take the App off its bypass list, or ${IMPORT_FIRST}`);
  }
}

/** The tag rulesets with their rules, which the list leaves out. */
async function readTagRulesets({ client, base }, all) {
  return Promise.all(all.filter(({ target }) => target === 'tag').map(async ({ id }) => {
    const { data } = await client.request('GET', `${base}/rulesets/${id}`);
    return requireItems([data], (item) => isTagRuleset(item) && item.id === id, 'ruleset details')[0];
  }));
}

const coversReleaseTags = ({ enforcement, conditions: { ref_name: { include, exclude } } }) =>
  enforcement === 'active' && exclude.length === 0 && include.some(isOneOf(...RELEASE_TAGS));

/**
 * Refuses unless `main` takes only squashed pull requests that the keeper's Gate passed, and the agent App can neither bypass a branch ruleset of On nor create a release tag.
 * @param {{ client: import('../lib/github.mjs').GitHubClient, base: string, keeperId: number, branchNames: string[] }} project `base` is /repos/OWNER/REPO
 * @returns {Promise<{ checks: number, creation: string[], deletion: string[] }>} how many checks main requires; the rulesets that refuse to create or delete v* tags
 */
export async function requireOnRules(project) {
  const checks = await requireMainRules(project);
  const all = requireItems(await project.client.paginate(`${project.base}/rulesets`, { query: { includes_parents: true } }), isRuleset, 'rulesets');
  await requireBound(project, all);
  const covering = (await readTagRulesets(project, all)).filter(coversReleaseTags);
  const holding = (type) => covering.filter(({ rules }) => rules.some((rule) => rule.type === type));
  // GitHub names the bypass of whoever asks, here the agent App, and only when one ruleset is read by its id.
  const [creation, open] = [true, false].map((isBound) => holding('creation').filter((ruleset) => (ruleset.current_user_can_bypass === 'never') === isBound));
  const isUnknown = open.some((ruleset) => !isOneOf('always', 'pull_requests_only', 'exempt')(ruleset.current_user_can_bypass));
  const bypassed = open.length > 0 ? `run this as the agent App, take it off the bypass list of ruleset ${open.map(({ id }) => id).join(', ')}, or ` : '';
  if (creation.length === 0 || isUnknown) refuse(`it is not proven that the agent App cannot create ${RELEASE_TAGS[0]}`, `${bypassed}${IMPORT_FIRST}`);
  return { checks, creation: creation.map(({ name }) => name), deletion: holding('deletion').map(({ name }) => name) };
}
