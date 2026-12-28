// The settings drift report of the sweep (spec 7.2): the settings files on main against the live repository, in one issue.
import { appendFile as appendFileDefault } from 'node:fs/promises';
import { comparedRows, differCells, environmentNamesFor } from '../ci/settings-plan.mjs';
import { isKitPath } from '../kit-update.mjs';
import { CONFIG_DIR, loadConfig, repoRoot } from '../lib/config.mjs';
import { apiPath, createClient as createClientDefault, repoFromEnv } from '../lib/github.mjs';
import { addMarker, hasMarker } from '../lib/markdown.mjs';
import { SettingsError, loadDesiredState, readLiveState, readSignals, repoKind, resolvePlaceholders } from '../lib/settings.mjs';
import { quote } from './guidance.mjs';
import { inert } from './post.mjs';

const [MARKER, TITLE, BOT_LOGIN, REPO_PATH, REST] = ['settings-drift', 'Settings drift', 'github-actions[bot]', '/repos/{owner}/{repo}', '(anything not declared)'];
const MAX_OTHER_ROWS = 200; // Only foreign names are unbounded, and GitHub takes 65536 characters.
const [DENIED, DRIFT, LEAF_SECTIONS, CODE_SCANNING] = [[403, 404], ['differ', 'missing', 'extra'], ['repository', 'security', 'actions'], { __proto__: null, configured: true, 'not-configured': false }];
const isFlag = (value) => typeof value === 'boolean';
const hasRules = ({ rules }) => Array.isArray(rules) && rules.every(({ type }) => typeof type === 'string');
// Requests that hide only these fields when they are denied. vulnerability-alerts answers 404 for "off" and for "not allowed".
const FIELD_REQUESTS = [
  [/\/(vulnerability-alerts|private-vulnerability-reporting|automated-security-fixes|code-scanning\/default-setup)$/, 'security', ([, name]) => name.replace(/[-/]/g, '_')],
  [/\/environments\/([^/]+)\/(secrets|variables)$/, 'environments', ([, name, list]) => `${decodeURIComponent(name)}.${list}`], [/\/actions\/workflows$/, 'workflows', () => REST],
];
// What an answer must hold, because the settings library reads a part that is not there as "off", "none" or "not yet". ENTRY_GAPS names the fields that an entry of a list, or a policy, leaves out.
const COMPLETE = { vulnerability_alerts: ({ status }) => status === 204, private_vulnerability_reporting: ({ data }) => isFlag(data?.enabled),
  automated_security_fixes: ({ data }) => isFlag(data?.enabled) && isFlag(data.paused), code_scanning_default_setup: ({ data }) => data?.state in CODE_SCANNING };
const ENTRY_GAPS = [
  [/\/environments$/, 'environments', environmentGaps],
  [/\/labels$/, 'labels', ({ name, description }) => (description === undefined ? [name] : [])], [/\/actions\/variables$/, 'variables', ({ name, value }) => (typeof value === 'string' ? [] : [name])],
  [/\/actions\/policies$/, 'actions', ({ name }) => (typeof name === 'string' ? [] : ['eventPolicies'])],
  [/\/actions\/policies\/[^/]+$/, 'actions', (policy) => (['name', 'enforcement', 'conditions', 'rules', 'source_type'].every((field) => policy[field]) ? [] : ['eventPolicies'])],
];
const PAGES = { repository: ['Settings → General', 'settings'], 'repository.security_and_analysis': ['Settings → Advanced Security', 'settings/security_analysis'],
  security: ['Settings → Advanced Security', 'settings/security_analysis'], teamAccess: ['Settings → Collaborators and teams', 'settings/access'], actions: ['Settings → Actions → General', 'settings/actions'],
  'actions.eventPolicies': ['Settings → Actions → Policies', 'settings/actions'], variables: ['Settings → Secrets and variables → Actions', 'settings/variables/actions'], environments: ['Settings → Environments', 'settings/environments'],
  labels: ['Issues → Labels', 'labels'], rulesets: ['Settings → Rules → Rulesets', 'settings/rules'], workflows: ['Actions', 'actions'] };
// GitHub refuses to import a ruleset whose name exists (#396), so the live one gives up its name first and stays active.
const IMPORT_STEPS = [
  '1. A file that requires `Gate` or `Gate (epic)`: import it only when a PR in this repository already shows the check `Gate` as passed. Before that nothing could merge, so leave that ruleset as it is.',
  '2. Open Settings → Rules → Rulesets, open the ruleset, then **⋯** → **Export ruleset**. Keep that file: it is the way back. A missing ruleset has nothing to export.',
  '3. Open the file of the ruleset below and choose **Download raw file**. Where a text is named, replace it in the downloaded file.',
  '4. Open the live ruleset, if there is one, add an ending to its name that no ruleset has yet, such as `-old`, and press **Save changes**: GitHub takes no file whose name exists. It stays active. Then **New ruleset** → **Import a ruleset** → that file → **Create**.',
  '5. Compare the new ruleset with the table. When every value fits, delete the one you renamed in step 4, if there was one. Until then both apply, so no branch is without rules.',
  '6. Undo: if step 4 renamed nothing, delete the new ruleset. If the renamed one is still there, delete the new one and take the ending off again. If it is gone, repeat steps 4 and 5 with the exported file, and compare with that file instead of the table.',
];

const blankRow = (section, key, result) => ({ section, key, desired: null, live: null, result });
const cell = (text) => quote(text).replaceAll('|', '¦');
function environmentGaps({ name, protection_rules: rules, deployment_branch_policy: policy }) {
  const isKnown = ({ type, reviewers, prevent_self_review: flag }) => typeof type === 'string' && (type !== 'required_reviewers' || (Array.isArray(reviewers) && isFlag(flag)));
  return [...(Array.isArray(rules) && rules.every(isKnown) ? [] : ['reviewers', 'prevent_self_review']), ...(policy === null || isFlag(policy?.custom_branch_policies) ? [] : ['deployment_refs'])].map((gap) => `${name}.${gap}`);
}

/** A client that only reads. A field whose request is denied or answered in part goes to `hidden`; a denied one answers empty. */
export function fieldReader(client, hidden) {
  const read = async (path, send, empty) => {
    const [pattern, section, keyOf] = FIELD_REQUESTS.find(([candidate]) => candidate.test(path)) ?? [];
    const answer = await send().catch((error) => {
      // A plain error, because the settings library takes any GitHubError on the way to an App ID for "cannot be resolved".
      if (section && DENIED.includes(error.status)) return empty;
      throw DENIED.includes(error.status) ? error : new Error(error.message);
    });
    const key = section && keyOf(pattern.exec(path));
    if (section && (answer === empty || DENIED.includes(answer.status) || COMPLETE[key]?.(answer) === false)) hidden.push({ section, key });
    const [, listed, gapsOf] = ENTRY_GAPS.find(([candidate]) => candidate.test(path)) ?? [];
    if (gapsOf) hidden.push(...(Array.isArray(answer) ? answer : [answer.data]).flatMap(gapsOf).map((gap) => ({ section: listed, key: gap, onlyDeclared: true })));
    return answer;
  };
  return { paginate: (path, options) => read(path, () => client.paginate(path, options), []), request: async (method, path, options) => {
    if (method !== 'GET') throw new Error(`the settings reader only reads: ${method} is refused`);
    return read(path, () => client.request(method, path, options), { status: 404, data: null });
  } };
}

function markUnreadable(rows, hidden, live) {
  const isBelow = (row, field) => row.section === field.section && `${row.key}.`.startsWith(`${field.key}.`);
  // GitHub leaves a field out when the token may not see it, so a declared one without a live value was never read either.
  const isLeftOut = ({ section, key, live: value, result }) => (value ?? null) === null && (result === 'differ' || (LEAF_SECTIONS.includes(section) && !key.startsWith('eventPolicies.')));
  const unlisted = Object.keys(live).filter((name) => !live[name].readable && (!LEAF_SECTIONS.includes(name) || !rows.some(({ section }) => section === name)));
  const added = [...hidden.filter((field) => !field.onlyDeclared && !rows.some((row) => isBelow(row, field))), ...unlisted.map((section) => ({ section, key: REST }))];
  return [...rows.map((row) => (isLeftOut(row) || hidden.some((field) => isBelow(row, field)) ? { ...row, live: null, result: 'unreadable' } : row)), ...added.map(({ section, key }) => blankRow(section, key, 'unreadable'))];
}

async function readState({ client, repo, root }) {
  const [config, desired, hidden] = [await loadConfig({ root }), await loadDesiredState({ root }), []];
  const [kind, reader] = [repoKind(repo.repo, config), fieldReader(client, hidden)];
  const keepUnresolved = (ruleset) => hidden.push({ section: 'rulesets', key: `${ruleset.name}.bypass_actors` }) && ruleset;
  const rulesets = await Promise.all(desired.rulesets.map((ruleset) => resolvePlaceholders(ruleset, { client: reader, config }).catch((error) => (error instanceof SettingsError ? keepUnresolved(ruleset) : Promise.reject(error)))));
  const live = await readLiveState(reader, repo, { environmentNames: environmentNamesFor(desired.settings, kind), eventPolicies: true });
  hidden.push(...desired.rulesets.filter(({ name }) => live.rulesets.value?.some((ruleset) => ruleset.name === name && !hasRules(ruleset))).map(({ name }) => ({ section: 'rulesets', key: `${name}.rules` })));
  // This job runs only because the variable is set, so it counts as live even when the list does not name it: the keeper values are due.
  if (live.variables.readable && !live.variables.value.some(({ name }) => name === 'GATE_MODE')) live.variables.value.push({ name: 'GATE_MODE' });
  const workflows = await reader.paginate(apiPath(`${REPO_PATH}/actions/workflows`, repo), { itemsKey: 'workflows' });
  // Only the kit version comes from this read: the other two signals would take a part that is not there for "no". Only a denied kit version throws a 403.
  const { kitInstalled } = await readSignals(client, repo, { repoKind: kind }).catch((error) => (error.status === 403 ? {} : Promise.reject(error)));
  const main = live.rulesets.value?.find(({ name, target }) => name === 'main' && ['branch', undefined].includes(target)) ?? { rules: live.rulesets.readable ? [] : null };
  const signals = { kitInstalled, codeScanningConfigured: CODE_SCANNING[live.security.value?.code_scanning_default_setup.state] ?? null, pass2Ran: hasRules(main) ? main.rules.some(({ type }) => type === 'code_scanning') : null };
  // An undeclared parameter already makes its rule differ, so its own row would be the second one for one setting.
  const rows = markUnreadable(comparedRows({ ...desired, rulesets }, live, { repoKind: kind, config, signals }), hidden, live).filter((row) => row.result !== 'extra' || row.desired === null);
  const others = [...(live.variables.readable ? [] : [['variables', 'GATE_MODE']]), ...workflows.filter(({ path }) => !(kind === 'control' ? path.startsWith('.github/workflows/') : isKitPath(path))).map(({ path }) => ['workflows', path])];
  return { rows: [...rows, ...others.map(([section, key]) => blankRow(section, key, 'not ours'))], files: desired.rulesets, rulesets };
}

export function summarize(rows) {
  const [drift, unreadable] = [DRIFT, ['unreadable']].map((results) => rows.filter(({ result }) => results.includes(result)).length);
  return { kind: MARKER, what: `${drift} live settings differ from the settings files on main, and ${unreadable} could not be read.`, why: 'Only the settings files on main are reviewed, and this token may not see every setting.',
    next: 'Ask the owner to correct each drifted setting as described below, to compare each unreadable one by eye, and then to close this issue. It opens again only for something new.' };
}

function ownerLine(row, repoUrl) {
  const [title, page] = PAGES[`${row.section}.${row.key.split('.')[0]}`] ?? PAGES[row.section];
  // quote() cuts a long text, so each path of a difference is quoted on its own.
  const values = differCells(row).map((texts) => texts.filter(Boolean).map(cell).join('; '));
  return `| ${cell(row.section)} | ${cell(row.key)} | ${values.join(' | ')} | ${cell(row.result)} | [${title}](${repoUrl}/${page}) |`;
}

function fileLine(file, resolved, repoUrl) {
  const replacement = (text, id) => `, replace ${quote(JSON.stringify(text))} with ${id === text ? 'the App ID from the settings page of that App' : quote(id)}`;
  const texts = (file.bypass_actors ?? []).map(({ actor_id: text }, index) => (typeof text === 'string' ? replacement(text, resolved.bypass_actors[index].actor_id) : ''));
  return `- [${cell(file.name)}](${repoUrl}/blob/main/${CONFIG_DIR}/rulesets/${encodeURIComponent(file.name)}.json)${texts.join('')}`;
}

function importLines({ rows, files, rulesets }, repoUrl) {
  const drifted = rows.filter(({ section, result }) => section === 'rulesets' && DRIFT.includes(result)).map(({ key }) => `${key}.`.toLowerCase());
  const links = files.flatMap((file, index) => (drifted.some((key) => key.startsWith(`${file.name}.`.toLowerCase())) ? [fileLine(file, rulesets[index], repoUrl)] : []));
  return links.length === 0 ? [] : ['### Import a drifted ruleset', '', ...IMPORT_STEPS, '', ...links, ''];
}

/** No time and no run link, so that an unchanged state gives the same text. */
function renderReport(state, repoUrl) {
  const { what, why, next } = summarize(state.rows);
  const select = (...results) => state.rows.filter(({ result }) => results.includes(result));
  const ownerLines = [...select(...DRIFT), ...select('unreadable')].map((row) => ownerLine(row, repoUrl));
  const table = ['### For the owner', '', 'Open the page and set the desired value; for a drifted ruleset, follow the import steps instead. To undo a value, set the live one of the row again.', '',
    '| Section | Key | Desired | Live | Result | Page |', '|---|---|---|---|---|---|', ...ownerLines, ''];
  const rest = select('deferred', 'not ours', 'match').map(({ section, key, result }) => `| ${[section, key, result].map(cell).join(' | ')} |`).sort();
  const lines = [`## ${TITLE}`, '', `WHAT: ${what}`, '', `WHY: ${why}`, '', `NEXT: ${next}`, '', ...importLines(state, repoUrl), ...(ownerLines.length > 0 ? table : []), '### Nothing to do', '',
    '| Section | Key | Result |', '|---|---|---|', ...rest.slice(0, MAX_OTHER_ROWS), ...(rest.length > MAX_OTHER_ROWS ? ['', `${rest.length - MAX_OTHER_ROWS} more names are not listed.`] : [])];
  return { text: lines.join('\n'), ownerLines };
}

async function saveIssue(client, repo, { text, ownerLines }) {
  const issuesPath = apiPath(`${REPO_PATH}/issues`, repo);
  // The creator filter is not trusted alone, as in failure-alert.mjs.
  const [issue] = (await client.paginate(issuesPath, { query: { state: 'all', creator: BOT_LOGIN } })).filter((each) => each.pull_request === undefined && each.user?.login === BOT_LOGIN && hasMarker(each.body ?? '', MARKER)).sort((a, b) => a.number - b.number);
  const body = addMarker(text, MARKER);
  if (!issue) return ownerLines.length === 0 ? null : client.request('POST', issuesPath, { body: { title: TITLE, body } });
  const old = issue.body.replaceAll('\r\n', '\n').trimEnd();
  if (old === body.trimEnd()) return null;
  // The owner closes the issue after checking the unreadable rows, so only a row that is new to it opens it again.
  const change = { body, ...(ownerLines.some((line) => !old.split('\n').includes(line)) && { state: 'open' }), ...(ownerLines.length === 0 && { state: 'closed' }) };
  return client.request('PATCH', `${issuesPath}/${issue.number}`, { body: change });
}

export async function run({ env, stdout, appendFile = appendFileDefault, createClient = createClientDefault, root = repoRoot(import.meta.url) }) {
  const repo = repoFromEnv(env);
  // An absent token would make the client fall back to another one, so it is passed as empty and refused.
  const report = renderReport(await readState({ client: createClient({ env, token: env.KEEPER_TOKEN ?? '' }), repo, root }), `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}`);
  stdout(inert([report.text]));
  await appendFile(env.GITHUB_STEP_SUMMARY, `${report.text}\n`);
  if (env.GATE_MODE === 'active') await saveIssue(createClient({ env, token: env.GITHUB_TOKEN ?? '' }), repo, report);
  return 0;
}
