// Probe A18 of wimdotgg/groundwork#401: one row per desired settings field, read with GET only.
// Prints shapes, never a value and never the name of a secret or variable.
import { readFile, readdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const STATE_DIR = '.github/groundwork';
const DENIED = [401, 403, 404];
const RULESET_KEYS = ['target', 'enforcement', 'conditions', 'rules', 'bypass_actors'];
const POLICY_KEYS = ['name', 'enforcement', 'conditions', 'rules'];
const PAGE = '?per_page=100';

const shapeOf = (value) => (Array.isArray(value) ? `array(${value.length})` : typeof value);
const at = (body, path) => (path === '' ? body : path.split('.').reduce((node, key) => node?.[key], body));

/** Desired leaves as dotted paths; a list counts as one leaf. */
function leafPaths(value, prefix = '') {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, prefix ? `${prefix}.${key}` : key));
}

function toRow(field, { endpoint, status, body }, path) {
  const row = (result, shape) => ({ field, endpoint, status, result, shape });
  if (status === 204) return row('readable', 'on');
  // On vulnerability-alerts a 404 means off or not allowed. The two look the same, so it is unreadable too.
  if (DENIED.includes(status)) return row('unreadable', `HTTP ${status}`);
  const value = at(body, path);
  if (value === undefined || value === null) return row('unreadable', value === null ? 'null' : 'absent from the response');
  return row('readable', shapeOf(value));
}

export async function readAll({ get, desired, rulesetNames, base }) {
  const rows = [];
  // paths: [label, path in the body]
  const read = async (endpoint, paths) => {
    const response = await get(`${base}${endpoint}`);
    rows.push(...paths.map(([field, path]) => toRow(field, response, path)));
    return response.body;
  };
  const leaves = (label, wanted) => leafPaths(wanted).map((path) => [`${label}.${path}`, path]);
  const { permissions, workflow, fork_pr_contributor_approval: approval } = desired.actions;

  await read('', [...leaves('repository', desired.repository), ...leaves('repository', desired.controlRepository ?? {})]);
  await read(`/teams${PAGE}`, [['teamAccess', '']]);
  await read('/private-vulnerability-reporting', [['security.private_vulnerability_reporting', 'enabled']]);
  await read('/vulnerability-alerts', [['security.vulnerability_alerts', '']]);
  await read('/automated-security-fixes', [['security.automated_security_fixes', 'enabled']]);
  await read('/code-scanning/default-setup', [['security.code_scanning_default_setup.state', 'state']]);
  await read('/actions/permissions', leaves('actions.permissions', permissions));
  await read('/actions/permissions/workflow', leaves('actions.workflow', workflow));
  await read('/actions/permissions/fork-pr-contributor-approval', leaves('actions.fork_pr_contributor_approval', approval));
  await read(`/actions/variables${PAGE}`, [['variables', 'variables']]);
  await read(`/labels${PAGE}`, [['labels', '']]);

  // One set of rows per desired item, also when the list is denied or the item does not exist.
  const readItems = async (names, list, itemsOf, readItem) => {
    const response = await get(`${base}${list}`);
    const live = itemsOf(response.body) ?? [];
    for (const name of names) {
      const start = rows.length;
      const item = live.find((entry) => entry.name === name);
      await readItem(name, item?.id);
      if (!item && !DENIED.includes(response.status)) for (const entry of rows.slice(start)) Object.assign(entry, { result: 'not present', shape: 'not in the list' });
    }
  };
  await readItems(Object.keys(desired.environments), `/environments${PAGE}`, (body) => body?.environments, async (name) => {
    const [label, root] = [`environments.${name}`, `/environments/${encodeURIComponent(name)}`];
    // Reviewers and prevent_self_review stand inside protection_rules.
    await read(root, ['protection_rules', 'can_admins_bypass'].map((key) => [`${label}.${key}`, key]));
    await read(`${root}/deployment-branch-policies${PAGE}`, [[`${label}.deployment_refs`, 'branch_policies']]);
    for (const key of ['secrets', 'variables']) await read(`${root}/${key}${PAGE}`, [[`${label}.${key}`, key]]);
  });
  const policyNames = (desired.actions.eventPolicies ?? []).map(({ name }) => name);
  await readItems(policyNames, `/actions/policies${PAGE}`, (body) => body?.policies, (name, id) => (
    read(`/actions/policies/${id ?? 0}`, POLICY_KEYS.map((key) => [`actions.eventPolicies.${name}.${key}`, key]))));
  await readItems(rulesetNames, `/rulesets${PAGE}&includes_parents=false`, (body) => body, (name, id) => (
    read(`/rulesets/${id ?? 0}`, RULESET_KEYS.map((key) => [`rulesets.${name}.${key}`, key]))));
  return rows;
}

export function render(rows, { reader, base, calls }) {
  const unreadable = rows.filter(({ result }) => result === 'unreadable').map(({ field }) => field);
  return [
    `Reader: ${reader} · ${base} · ${new Date().toISOString()} · ${calls.length} requests, methods: ${[...new Set(calls)].join(', ')}`,
    '', '| Field | Request | HTTP | Result | Shape |', '|---|---|---|---|---|',
    ...rows.map(({ field, endpoint, status, result, shape }) => `| ${field} | \`${endpoint}\` | ${status} | ${result} | ${shape} |`),
    '', `owner verification required: ${unreadable.join(', ') || 'none'}`,
  ].join('\n');
}

export const getter = (token, calls, request = fetch) => async (endpoint) => {
  const options = { method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'keeper-reads-probe' } };
  calls.push(options.method);
  const response = await request(`https://api.github.com${endpoint}`, options);
  const text = await response.text();
  if (!response.ok && !DENIED.includes(response.status)) throw new Error(`GET ${endpoint}: HTTP ${response.status}`);
  return { endpoint, status: response.status, body: response.ok && text ? JSON.parse(text) : null };
};

async function main() {
  const { GH_TOKEN, GITHUB_REPOSITORY, READER = 'unknown' } = process.env;
  if (!GH_TOKEN || !GITHUB_REPOSITORY) throw new Error('GH_TOKEN and GITHUB_REPOSITORY are required');
  const load = async (file) => JSON.parse(await readFile(`${STATE_DIR}/${file}`, 'utf8'));
  const files = (await readdir(`${STATE_DIR}/rulesets`)).filter((file) => file.endsWith('.json'));
  const rulesetNames = (await Promise.all(files.map((file) => load(`rulesets/${file}`)))).map(({ name }) => name);
  const [calls, base] = [[], `/repos/${GITHUB_REPOSITORY}`];
  const rows = await readAll({ get: getter(GH_TOKEN, calls), desired: await load('settings.json'), rulesetNames, base });
  console.log(render(rows, { reader: READER, base, calls }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
