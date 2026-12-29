// Proves in a live project that the imported rulesets hold. Every run starts from what GitHub answers, never from a local file.
import { isList, isNullOr, isSha, isText } from '../gate/facts.mjs';
import { CONFIG_DIR, loadConfig } from '../lib/config.mjs';
import { GitHubError, apiPath } from '../lib/github.mjs';
import { resolveIssueType } from '../lib/issue-model.mjs';
import { loadDesiredState, lookupAppId } from '../lib/settings.mjs';
import { normalizeLabel, sameLogin } from '../lib/trust.mjs';
import { quote } from '../look-report.mjs';
import { refuse, requireTarget } from './install-preview.mjs';
import { requireAgent } from './install-write.mjs';
import { requireItems, requireOnRules } from './live-rules.mjs';
import { branchNamesOf, chooseNames, splitByOn } from './on.mjs';

export const DRILL_FILE = 'groundwork-drill.txt';
const [CHORE, SIZE_LABEL, TAG] = ['Chore', 'size:S', 'v0.0.0-groundwork-drill'];
// What is exported here and not called elsewhere is for the steps after the tag, which have a module of their own.
export const [CREATED, NOT_FOUND, REFUSED] = [201, 404, [403, 409, 422]];
const [KINDS, RULE_REFUSAL, RERUN] = [['add', 'remove'], 'Repository rule violations found', 'then rerun'];
// The answer to a merge may come without the line that starts every other refusal by a rule.
const NAMES_GATE = /required status check "Gate" is expected/i;
const ALL_EXPECTED = /^(\d+) of \1 required status checks are expected\.?\r?$/im;
const TAG_RECORD = `A repository rule refused to create the tag \`${TAG}\`.`;
// GitHub's whole answer to a tag that a rule forbids: the reason has to come from the live ruleset, which every run reads first.
const [BARE_REFUSAL, CONCLUDED] = ['Reference update failed', 'named no rule: that a rule did it is concluded from the live ruleset'];
const CONCLUDED_RECORD = `GitHub refused the tag \`${TAG}\` and ${CONCLUDED}.`;
// The reasons for a close that say the work was not done, and the others that GitHub gives.
const [DROPPED, KEPT] = [['not_planned', 'duplicate'], ['completed', 'reopened', null]];
const lineOf = (text, index) => String(text ?? '').split(/\r?\n/, index + 1)[index] ?? null;
const marker = (name) => `<!-- groundwork:drill ${name} -->`;
export const isRuleRefusal = (status, data) => REFUSED.includes(status) && isText(data?.message) && data.message.startsWith(RULE_REFUSAL);
export const isNumbered = (item) => Number.isSafeInteger(item?.number) && item.number > 0;
const isObject = (item) => typeof item === 'object' && item !== null && !Array.isArray(item);
const isNamed = (item) => isText(item?.name);
const isIssueType = (item) => isNamed(item) && typeof item.is_enabled === 'boolean';
// Whatever GitHub leaves out, sends in another type or names in a word unknown here is an error, never a proof.
const isPost = (item) => isNullOr(item?.user, (user) => isText(user?.login)) && isNullOr(item.body, (body) => typeof body === 'string');
const isIssue = (item) => isNumbered(item) && isPost(item) && ['open', 'closed'].includes(item.state) && [...DROPPED, ...KEPT].includes(item.state_reason)
  && isNullOr(item.type, isNamed) && isList(item.labels, isNamed) && (item.pull_request === undefined || isObject(item.pull_request));
export const proven = (detail) => ({ state: 'proven', detail });
export const notProven = (detail) => ({ state: 'not proven', detail });
export const failed = (detail, rulesets) => ({ state: 'FAILED', detail, rulesets });

/** With several checks missing GitHub gives their number and no name; when all are missing, Gate is one of them. */
export function isForWantOfGate(message, checks) {
  return isText(message) && (NAMES_GATE.test(message) || Number(ALL_EXPECTED.exec(message)?.[1]) === checks);
}

async function readTypeLabels({ client, base }) {
  const { data } = await client.request('GET', `${base}/contents/${CONFIG_DIR}/config.json`);
  try {
    const { issueTypeLabels = {} } = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
    if (data.encoding === 'base64' && isText(data.content) && isObject(issueTypeLabels) && Object.values(issueTypeLabels).every(isText)) return issueTypeLabels;
    throw new TypeError('issueTypeLabels has to map labels to types, in a file that comes as base64');
  } catch (error) {
    throw new GitHubError(`${CONFIG_DIR}/config.json of the project cannot be read: ${error.message}`);
  }
}

async function requireLabel({ client, base, target }, name, next) {
  const { data } = await client.request('GET', apiPath(`${base}/labels/{name}`, { name }), { okStatuses: [NOT_FOUND] });
  if (!isNamed(data) || normalizeLabel(data.name) !== normalizeLabel(name)) refuse(`${target} has no label ${quote(name)}`, next);
}

/** What makes a new issue a small Chore here, and the mapping by which it reads as one. */
async function chooseType(context) {
  const { client, base, target } = context;
  await requireLabel(context, SIZE_LABEL, `run \`node scripts/gw.mjs on ${target} --create-labels\`, ${RERUN}`);
  const { data } = await client.request('GET', `${base}/issue-types`);
  const types = requireItems(data, isIssueType, 'issue types');
  if (types.some((type) => type.is_enabled && type.name === CHORE)) return { fields: { type: CHORE, labels: [SIZE_LABEL] }, issueTypeLabels: {} };
  const issueTypeLabels = await readTypeLabels(context);
  const labels = Object.keys(issueTypeLabels).filter((label) => issueTypeLabels[label] === CHORE);
  if (labels.length !== 1) refuse(`${target} has no issue type ${CHORE}, and issueTypeLabels of its config maps ${labels.length} labels to it`, `map exactly one, ${RERUN}`);
  await requireLabel(context, labels[0], `create it, ${RERUN}`);
  return { fields: { labels: [SIZE_LABEL, labels[0]] }, issueTypeLabels };
}

/** The drill issues of one kind, oldest first. One that was closed undone counts only when there is no other. */
async function readIssues({ client, base, agent }) {
  const all = requireItems(await client.paginate(`${base}/issues`, { query: { state: 'all', sort: 'created', direction: 'asc' } }), isIssue, 'issues');
  return (kind) => {
    const own = all.filter((issue) => !issue.pull_request && sameLogin(issue.user?.login, agent) && lineOf(issue.body, 0) === marker(kind));
    const kept = own.filter((issue) => !DROPPED.includes(issue.state_reason));
    return kept.length > 0 ? kept : own.slice(0, 1);
  };
}

export async function readSha({ client, base }, ref) {
  const { status, data } = await client.request('GET', `${base}/git/ref/${ref}`, { okStatuses: [NOT_FOUND] });
  if (status === NOT_FOUND) return null;
  if (!isSha(data?.object?.sha)) throw new GitHubError(`GitHub returned no commit for ${ref}`);
  return data.object.sha;
}

/** Every read that decides whether the drill may write at all. */
async function preflight(context, config) {
  const { client, base, branchNames } = context;
  await requireAgent(context);
  const onRules = await requireOnRules({ client, base, keeperId: await lookupAppId('release', { client, config }), branchNames });
  const type = await chooseType(context);
  const findIssues = await readIssues(context);
  const head = await readSha(context, 'heads/main') ?? refuse('the project has no branch main', 'groundwork needs one');
  return { ...context, onRules, type, findIssues, head };
}

function newIssue(kind, fields) {
  const outcome = `\`${DRILL_FILE}\` is ${kind === 'add' ? 'on main, added' : 'gone from main, removed'} by a pull request that Gate passed.`;
  const sections = { Outcome: outcome, Serves: '', Scope: `Only \`${DRILL_FILE}\`. \`gw drill\` made this issue.`, Touches: `- \`${DRILL_FILE}\``,
    'Acceptance criteria': `- [ ] AC1 ${outcome}`, 'Verification plan': '`gw drill` prints the merge as proven.', Risk: 'low',
    Context: 'The drill shows that the imported rulesets refuse what they should refuse.' };
  const body = [marker(kind), ...Object.entries(sections).map(([heading, text]) => `## ${heading}\n${text}\n`)].join('\n');
  return { title: `chore: ${kind} ${DRILL_FILE}`, body, ...fields };
}

function issueProblem([issue, ...extra], type, kind) {
  const numbers = [issue, ...extra].map(({ number }) => `#${number}`).join(', ');
  if (extra.length > 0) return `${numbers} have the same marker: the owner closes the extra ones as not planned`;
  if (DROPPED.includes(issue.state_reason)) return `${numbers} was closed as not planned: reopen it`;
  // GitHub drops the type and the labels without an error when the App may not set them.
  if (resolveIssueType(issue, type) !== CHORE) return `${numbers} does not have the type ${CHORE}: set it`;
  if (!issue.labels.some(({ name }) => normalizeLabel(name) === normalizeLabel(SIZE_LABEL))) return `${numbers} lacks the label ${SIZE_LABEL}: add it`;
  const isIntact = issue.body.replaceAll('\r\n', '\n').trim() === newIssue(kind, type.fields).body.trim();
  return isIntact ? null : `${numbers} no longer has the text that the drill gave it: restore it from its edit history`;
}

async function drillIssues({ client, base, agent, type, findIssues }) {
  const issues = [];
  for (const kind of KINDS) {
    const found = findIssues(kind);
    // Two runs at the same moment can both get here and make two; the next run names them.
    issues.push(found.length > 0 ? found : [(await client.request('POST', `${base}/issues`, { body: newIssue(kind, type.fields) })).data]);
    requireItems(issues.at(-1), (item) => isIssue(item) && sameLogin(item.user?.login, agent) && lineOf(item.body, 0) === marker(kind)
      && issues.flat().filter(({ number }) => number === item.number).length === 1, 'issues');
  }
  const [[{ number: issue }], [second]] = issues;
  const problems = issues.map((found, index) => issueProblem(found, type, KINDS[index])).filter(Boolean);
  if (problems.length > 0) return { ...notProven(`${problems.join('; ')}; ${RERUN}`), issue, removal: second.number };
  return { ...proven(`#${issue} adds ${DRILL_FILE}, #${second.number} removes it`), issue, removal: second.number };
}

const commentsOf = ({ base, issue }) => `${base}/issues/${issue}/comments`;
export const addRecord = (facts, step, text) => facts.client.request('POST', commentsOf(facts), { body: { body: `${marker(step)}\n${text}` } });

/** What only the run that did it could see: the line under the marker in the agent App's own comment, or null. */
export async function readRecord(facts, step) {
  const comments = requireItems(await facts.client.paginate(commentsOf(facts)), isPost, 'comments');
  const own = comments.findLast((comment) => sameLogin(comment.user?.login, facts.agent) && lineOf(comment.body, 0) === marker(step));
  return own ? lineOf(own.body, 1) : null;
}

export const createRef = ({ client, base, head }, ref) => client.request('POST', `${base}/git/refs`, { body: { ref: `refs/${ref}`, sha: head }, okStatuses: REFUSED });

/** What stands in the way of a deletion: the owner disables a ruleset of `gw on`, and one of the project's own has to allow it. */
export function deletionLocks(chosen, deletion, format = quote) {
  const { mayDisable, stayOn } = splitByOn(deletion, chosen);
  const locks = [mayDisable.length > 0 && `for which ${mayDisable.map(format).join(', ')} has to be Disabled for that moment`,
    stayOn.length > 0 && `for which the project's own ${stayOn.map(format).join(', ')} has to allow it`].filter(Boolean);
  return locks.length > 0 ? `, ${locks.join(' and ')}` : '';
}

function tagExists({ chosen, onRules: { creation, deletion } }, how) {
  const locks = deletionLocks(chosen, deletion);
  return failed(`the tag ${TAG} ${how}; a tag workflow of the project may have started, so look at its runs; the owner deletes the tag${locks}`, creation);
}

async function drillTag(facts) {
  if (await readSha(facts, `tags/${TAG}`)) return tagExists(facts, 'exists');
  const record = await readRecord(facts, 'tag');
  if (record === CONCLUDED_RECORD) return proven(`in an earlier run GitHub refused the tag ${TAG} and ${CONCLUDED}, which is in force now too`);
  if (record === TAG_RECORD) return proven(`an earlier run was refused the tag ${TAG} by a repository rule, and such a rule is in force now`);
  const { status, data } = await createRef(facts, `tags/${TAG}`);
  if (status === CREATED) return tagExists(facts, 'was created, no rule refused it');
  const isBare = status === 422 && data?.message === BARE_REFUSAL;
  if (!isBare && !isRuleRefusal(status, data)) return notProven(`GitHub answered ${status} ${quote(data?.message)} to the tag ${TAG}, which is no refusal by a rule`);
  if (isBare && await readSha(facts, `tags/${TAG}`)) return tagExists(facts, 'is there although GitHub refused it');
  await addRecord(facts, 'tag', isBare ? CONCLUDED_RECORD : TAG_RECORD);
  if (isBare) return proven(`GitHub refused the tag ${TAG} and ${CONCLUDED}`);
  return proven(`a repository rule refused to create the tag ${TAG}`);
}

const attempt = (step) => Promise.resolve().then(step).catch((error) => (error instanceof GitHubError ? notProven(`${quote(error.message)}; rerun`) : Promise.reject(error)));

function stepLines({ target, chosen }, { name, state, detail, rulesets }) {
  if (state !== 'FAILED') return [`${name}: ${state}: ${detail}`];
  const { mayDisable, stayOn } = splitByOn(rulesets, chosen);
  const disable = mayDisable.length > 0 ? `${mayDisable.map(quote).join(', ')} to Disabled at https://github.com/${target}/settings/rules` : 'no ruleset to Disabled';
  const wayBack = `  way back: the owner sets ${disable}, repairs what this step names, then runs Look again (scripts/look.mjs ${target})`;
  const others = stayOn.length > 0 ? [`  not named, because they are the project's own and stay on, or came with another --name of gw on: ${stayOn.map(quote).join(', ')}`] : [];
  return [`${name}: ${state}: ${detail}`, wayBack, ...others];
}

/** @returns {Promise<{ text: string, isDone: boolean }>} throws before the first write when the preflight refuses */
export async function runDrill({ target, names: pairs = [] }, { client, root }, laterSteps) {
  requireTarget(target);
  const [config, { rulesets: kits }] = await Promise.all([loadConfig({ root }), loadDesiredState({ root })]);
  const chosen = chooseNames(kits.map(({ name }) => name), pairs);
  const context = { client, root, config, chosen, branchNames: branchNamesOf(kits, chosen), target, base: `/repos/${target}`, agent: `${config.apps.agent}[bot]` };
  const facts = await preflight(context, config).catch((error) => {
    if (!(error instanceof GitHubError)) throw error;
    return refuse(`the drill wrote nothing, because it could not read what it needs: ${quote(error.message)}`, 'check the access of the agent App, then rerun');
  });
  const issues = await attempt(() => drillIssues(facts));
  const onIssue = (step) => (issues.issue ? attempt(() => step({ ...facts, issue: issues.issue, removal: issues.removal })) : notProven('needs step 1'));
  const steps = [{ name: '1 issues', ...issues }, { name: '2 tag', ...await onIssue(drillTag) }];
  for (const { name, run } of laterSteps) steps.push({ name, ...await onIssue(run) });
  const open = steps.filter(({ state }) => state !== 'proven').map(({ name }) => name);
  const isDone = open.length === 0;
  const verdict = isDone ? ['passed: pull requests from before On may now be taken on, one at a time'] : [`not passed, missing: ${open.join(', ')}`,
    'Gate may judge pull requests from before On already, but nobody takes them on before this command prints "passed"'];
  return { text: [`gw drill ${target}`, ...steps.flatMap((step) => stepLines(facts, step)), ...verdict, ''].join('\n'), isDone };
}
