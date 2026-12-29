// What a repository must already be for the fixed kit to work on it.
import { GitHubError, apiPath } from './lib/github.mjs';
import { ISSUE_TYPES } from './lib/issue-model.mjs';
import { normalizeLogin } from './lib/trust.mjs';
import { readField } from './look-read.mjs';
import { compare, notRead, quote } from './look-report.mjs';

const PERSONAL = 'User';
const ORGANIZATION = 'Organization';
const ACCOUNT_KINDS = [PERSONAL, ORGANIZATION];
const VISIBILITIES = ['public', 'private', 'internal'];
const MERGE_SETTINGS = ['allow_squash_merge', 'allow_auto_merge'];
const EMPTY_STATUS = 409;
const INSTALLATION = 'agent App installation';
const READS = [['file listing', emptinessRule], ['dependency graph', dependencyGraphRule], [INSTALLATION, agentAppRule], ['issue types', issueTypesRule]];

const blocker = (what, why, next) => ({ blocks: true, what, why, by: 'owner', next });
const note = (what, why, next) => ({ blocks: false, what, why, by: 'agent', next });
const missing = (field, reason, next) => ({ field, reason, by: 'owner', next });
const unknown = (field, next) => missing(field, 'the answer holds no value Look knows', next);

function visibilityRule({ repo: { visibility }, web }) {
  if (!VISIBILITIES.includes(visibility)) return [unknown('visibility', `open ${web}/settings and verify visibility`)];
  if (visibility === 'public') return [];
  const why = 'groundwork enforces its rules on public repositories only';
  return [blocker(`repository visibility is ${visibility}`, why, `open ${web}/settings and make the repository public`)];
}

function switchRules({ repo, web }) {
  const judge = (field, blockedBy, finding) => {
    if (typeof repo[field] !== 'boolean') return [unknown(field, `open ${web}/settings and verify ${field}`)];
    return repo[field] === blockedBy ? [finding] : [];
  };
  const unarchive = `open ${web}/settings and unarchive it, or choose another`;
  const archived = blocker('repository is archived', 'an archived repository cannot accept groundwork changes', unarchive);
  const off = (field) => blocker(`${field} is false`, 'the fixed PR flow requires this setting', `open ${web}/settings and enable ${field}`);
  return [...judge('archived', true, archived), ...MERGE_SETTINGS.flatMap((field) => judge(field, false, off(field)))];
}

function branchRule({ repo: { default_branch: branch }, web }) {
  if (branch === 'main') return [];
  return [blocker(`default branch is ${quote(branch)}`, 'the fixed kit lands on main', `open ${web}/settings and rename the default branch to main`)];
}

function accountRule({ repo, owner }) {
  if (ACCOUNT_KINDS.includes(repo.owner?.type)) return [];
  return [unknown('account kind', `open https://github.com/${owner} and verify account kind`)];
}

function mergeQueueRule({ repo, desired }) {
  if (repo.owner?.type !== PERSONAL) return [];
  const what = 'merge queue is unavailable on a personal account';
  const asked = desired.rulesets.some(({ rules }) => rules?.some(({ type }) => type === 'merge_queue'));
  if (!asked) return [note(what, 'no kit ruleset asks for a merge queue', 'keep the kit rulesets free of merge_queue rules')];
  const why = 'a kit ruleset contains merge_queue, which GitHub refuses here';
  return [{ blocks: true, what, why, by: 'agent', next: 'install a kit version whose main ruleset has no merge_queue rule' }];
}

function releaseAppRule({ config: { apps: { release } } }) {
  const next = `verify it at https://github.com/apps/${release}/installations/new`;
  return [missing(`release App ${quote(release)} installation`, 'only its own key can prove installation', next)];
}

// Status 200 marks an answer that arrived and cannot be used, unlike a failed request.
function noEntriesIfList(value, path) {
  if (Array.isArray(value)) return [];
  throw new GitHubError(`GET ${path}: the answer holds no list`, { status: 200, method: 'GET', path });
}

async function emptinessRule({ read, base, ref, web }) {
  const path = `${base}/git/trees/${ref}`;
  const result = await read.get(path, { query: { recursive: 1 }, deniedStatuses: [EMPTY_STATUS] });
  if (!result.denied) return noEntriesIfList(result.data?.tree, path);
  if (result.status !== EMPTY_STATUS) return [notRead('file listing', result, `open ${web}/tree/${ref} and verify access`)];
  return [blocker('repository is empty', 'there is no default branch content to adopt', `open ${web} and create the first commit, then rerun Look`)];
}

async function dependencyGraphRule({ read, base, ref, web }) {
  const page = `${web}/settings/security_analysis`;
  const path = `${base}/dependency-graph/compare/${ref}...${ref}`;
  const result = await read.get(path);
  if (!result.denied) return noEntriesIfList(result.data, path);
  // Only the bare message means the graph is off; any other refusal says nothing about it.
  const off = result.status === 403 && result.message === 'Forbidden';
  if (!off) return [notRead('dependency graph', result, `open ${page} and verify the dependency graph`)];
  return [blocker('dependency graph is off', 'dependency-review fails and makes Check fail on every PR', `open ${page} and enable it`)];
}

// The list covers only the token's account, so absence proves nothing about another account.
async function agentAppRule({ read, target, owner, config: { apps: { agent } } }) {
  const page = `https://github.com/apps/${agent}/installations/new`;
  const result = await read.list('/installation/repositories', { itemsKey: 'repositories' });
  if (result.denied) return [notRead(INSTALLATION, result, `verify ${agent} at ${page}`)];
  if (!result.data.every((item) => typeof item?.full_name === 'string')) return [unknown(INSTALLATION, `verify ${agent} at ${page}`)];
  if (result.data.some((item) => normalizeLogin(item.full_name) === normalizeLogin(target))) return [];
  if (normalizeLogin(result.data[0]?.owner?.login) !== normalizeLogin(owner)) {
    const next = 'install the agent App on that account and repository if it is not there yet, then rerun with '
      + `GITHUB_REPOSITORY=${target} set for the wrapper command; token.mjs then refuses by name when the App is missing`;
    return [missing(INSTALLATION, 'cannot tell which account the installation list belongs to', next)];
  }
  const why = 'the installation list names the target account but not this repository';
  return [blocker(`agent App ${quote(agent)} is not installed`, why, `install it at ${page}; that page may refuse an App private to another account`)];
}

function addTypeStep(type, { repo, owner }) {
  if (repo.owner?.type === PERSONAL) return `personal accounts cannot add types; rerun Look with --type-label LABEL=${type}, naming the label that stands for it`;
  if (repo.owner?.type === ORGANIZATION) return `open https://github.com/organizations/${owner}/settings/issue-types and add or enable ${type}`;
  return `verify the account kind at https://github.com/${owner} first, then rerun Look`;
}

function missingType(type, context) {
  const { typeLabels } = context;
  const labels = Object.keys(typeLabels).filter((label) => typeLabels[label] === type).sort(compare);
  const covered = `issue type ${quote(type)} is covered by label ${labels.map(quote).join(', ')}`;
  if (labels.length) return note(covered, 'the type is not native here, so the label stands in for it', 'keep this mapping in the project config');
  return blocker(`issue type ${quote(type)} is missing or disabled`, 'groundwork requires every fixed issue type', addTypeStep(type, context));
}

async function issueTypesRule(context) {
  const path = `${context.base}/issue-types`;
  const result = await context.read.get(path);
  const check = `open ${context.web}/issues/new and check that the Type menu offers ${ISSUE_TYPES.join(', ')}`;
  if (result.denied) return [notRead('issue types', result, check)];
  noEntriesIfList(result.data, path);
  const readable = result.data.every((type) => typeof type?.name === 'string' && typeof type.is_enabled === 'boolean');
  if (!readable) return [unknown('issue types', check)];
  const enabled = new Set(result.data.filter((type) => type.is_enabled).map((type) => type.name));
  return ISSUE_TYPES.filter((type) => !enabled.has(type)).map((type) => missingType(type, context));
}

export async function inspectRules({ read, target, config, desired, typeLabels = {}, repo }) {
  const [owner, name] = target.split('/');
  const context = { read, target, config, desired, typeLabels, repo, owner, web: `https://github.com/${target}`,
    base: apiPath('/repos/{owner}/{name}', { owner, name }), ref: encodeURIComponent(repo.default_branch) };
  const entries = [visibilityRule, switchRules, branchRule, accountRule, mergeQueueRule].flatMap((rule) => rule(context));
  // One read at a time, so the field a failed run names does not depend on which answer came first.
  for (const [field, rule] of READS) {
    entries.push(...await readField(field, rule(context)));
  }
  entries.push(...releaseAppRule(context));
  return { findings: entries.filter((entry) => 'blocks' in entry), unreadable: entries.filter((entry) => !('blocks' in entry)), sections: [] };
}
