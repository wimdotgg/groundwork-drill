import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../gw.mjs';
import { createClient } from '../lib/github.mjs';
import { loadDesiredState } from '../lib/settings.mjs';
import { planOn, refusalText } from './on.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TEMP = mkdtempSync(path.join(os.tmpdir(), 'gw-on-'));
after(() => rmSync(TEMP, { recursive: true, force: true }));
const { rulesets: KIT_RULESETS, settings, labels: KIT_LABELS } = await loadDesiredState({ root: ROOT });
const KITS = KIT_RULESETS.map(({ name }) => name);
const AGENT = 'wimdotgg-agent[bot]';
const KEEPER_ID = 5796650;
const [ADOPTION, CONFIG] = ['adoption', 'config'].map((name) => `/contents/.github/groundwork/${name}.json`);
const IDENTITY = { apps: { agent: 'wimdotgg-agent', release: 'wimdotgg-release' }, accounts: { owner: 'wianvdm' } };
let sequence = 0;

/** A groundwork checkout as far as On reads it, with `edit` applied to its ruleset `main`. */
function checkout(edit = () => {}) {
  const root = path.join(TEMP, `kit${sequence += 1}`);
  cpSync(path.join(ROOT, '.github/groundwork'), path.join(root, '.github/groundwork'), { recursive: true });
  mkdirSync(path.join(root, 'scripts/groundwork'), { recursive: true });
  writeFileSync(path.join(root, 'scripts/groundwork/on.mjs'), `export * from ${JSON.stringify(new URL('on.mjs', import.meta.url).href)};\n`);
  const file = path.join(root, '.github/groundwork/rulesets/main.json');
  const ruleset = JSON.parse(readFileSync(file, 'utf8'));
  edit(ruleset.rules);
  writeFileSync(file, JSON.stringify(ruleset));
  return root;
}
const KIT = checkout();

const contents = (value) => ({ encoding: 'base64', content: Buffer.from(JSON.stringify(value)).toString('base64') });
const configOf = (fields) => ({ [CONFIG]: contents({ ...IDENTITY, checks: { required: ['ci'] }, ...fields }) });
const gate = (title) => ({ check_runs: [{ id: 1, name: 'Gate', status: 'completed', app: { slug: 'wimdotgg-release' }, output: { title, summary: 'Gate' } }] });
const rule = (name, target = 'branch') => ({ id: 1, name, target, enforcement: 'active' });

/** An installed project that is ready for On; `routes` changes the answers, and an answer of undefined is a refusal by GitHub. */
function shopWith(routes = {}, { repo, root = KIT } = {}) {
  const target = `Acme/shop${sequence += 1}`;
  const table = { '': { full_name: target, default_branch: 'main', visibility: 'public', owner: { type: 'User' }, ...settings.repository, ...repo },
    '/issues': [], '/pulls': [{ number: 1, head: { sha: 'b1' }, base: { ref: 'main' } }], '/commits/b1/check-runs': gate('passed'),
    '/rulesets': [], '/labels': KIT_LABELS,
    [ADOPTION]: contents({ schemaVersion: 1, adoptedAt: '2026-02-01T00:00:00Z', issues: [] }), ...configOf(),
    '/installation/repositories': { total_count: 1, repositories: [{ full_name: target }] },
    '/apps/wimdotgg-release': { id: KEEPER_ID }, [`/users/${AGENT}`]: { id: 1 }, '/graphql': { data: { viewer: { login: AGENT } } }, ...routes };
  const shop = { target, root, calls: [], posts: [], folder: path.join(root, '.artifacts/on', target) };
  const fetchImpl = async (url, { method, body }) => {
    const route = decodeURIComponent(new URL(url).pathname).replace(`/repos/${target}`, '');
    shop.calls.push(url);
    if (method !== 'GET' && route !== '/graphql') shop.posts.push([method, route, JSON.parse(body)]);
    if (table[route] || method !== 'GET') return Response.json(table[route] ?? {});
    return Response.json({ message: 'hidden' }, { status: route === ADOPTION ? 404 : 403 });
  };
  return Object.assign(shop, { client: createClient({ env: {}, token: 'unused', fetchImpl }) });
}

const run = async (shop, request) => (await planOn({ target: shop.target, names: [], createLabels: false, ...request }, shop)).text;
const refuses = (promise, pattern) => assert.rejects(promise, (error) => {
  assert.match(refusalText(error), pattern);
  return true;
});
const filesOf = ({ folder }) => readdirSync(folder).sort();
const readRuleset = ({ folder }, kit) => JSON.parse(readFileSync(path.join(folder, `${kit}.json`), 'utf8'));
const wayBack = (text) => text.slice(text.indexOf('\nnames:\n') + 1, text.indexOf('\nlive rulesets, untouched:'));

// Written out, so that a change of the kit's own file shows up here as a changed rule for projects.
const MAIN = {
  name: 'groundwork-main', target: 'branch', enforcement: 'active', conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, bypass_actors: [],
  rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'required_linear_history' },
    { type: 'pull_request', parameters: { required_approving_review_count: 0, require_code_owner_review: true, dismiss_stale_reviews_on_push: true,
      require_last_push_approval: false, required_review_thread_resolution: true, require_extra_approval_for_unattributed_changes: true, allowed_merge_methods: ['squash'] } },
    { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, do_not_enforce_on_create: false,
      required_status_checks: [{ context: 'Gate', integration_id: KEEPER_ID }] } }],
};

test('#416 AC1 five files for the import, for a personal account and an organization, with the App ids as numbers and nothing sent', async () => {
  for (const type of ['User', 'Organization']) {
    const shop = shopWith({}, { repo: { owner: { type } } });
    const text = await run(shop);
    assert.deepEqual(filesOf(shop), KITS.map((kit) => `${kit}.json`));
    assert.deepEqual(readRuleset(shop, 'main'), MAIN);
    for (const ruleset of KIT_RULESETS.filter(({ name }) => name !== 'main')) {
      const expected = JSON.parse(JSON.stringify(ruleset).replaceAll('"{{app-id:release}}"', KEEPER_ID));
      assert.deepEqual(readRuleset(shop, ruleset.name), { ...expected, name: `groundwork-${ruleset.name}` });
    }
    const page = `https://github.com/${shop.target}/settings/rules`;
    const files = KITS.map((kit) => path.join(shop.folder, `${kit}.json`));
    for (const part of [...files, `${page}, New ruleset, Import a ruleset, one file at a time; then the drill`,
      `Disabled at ${page}, repair, then run Look again`, 'environments and deploys of the project stay as they are']) assert.ok(text.includes(part), part);
    assert.ok(shop.calls.some((url) => url.endsWith('/config.json?ref=main')));
    assert.deepEqual(shop.posts, []);
  }
});

test('#416 AC1 a checkout with a merge queue, another keeper or a main that does not strictly require Gate refuses', async () => {
  const checksOf = (rules) => rules.find(({ type }) => type === 'required_status_checks').parameters;
  const cases = [
    [/too old or altered checkout/, (rules) => rules.push({ type: 'merge_queue' })],
    [/too old or altered checkout/, (rules) => { checksOf(rules).required_status_checks = []; }],
    [/too old or altered checkout/, (rules) => { checksOf(rules).required_status_checks[0].context = 'Gate (shadow)'; }],
    [/too old or altered checkout/, (rules) => {
      checksOf(rules).strict_required_status_checks_policy = false;
      rules[0].parameters = { strict_required_status_checks_policy: true };
    }],
    [/requires Gate from App 77/, (rules) => { checksOf(rules).required_status_checks[0].integration_id = 77; }],
  ];
  for (const [pattern, edit] of cases) {
    const shop = shopWith({}, { root: checkout(edit), repo: { owner: { type: 'Organization' } } });
    await refuses(run(shop, { createLabels: true }), pattern);
    assert.deepEqual([existsSync(shop.folder), shop.posts], [false, []]);
  }
});

test('#416 AC3 every missing condition refuses before a file is written or a label is created', async () => {
  const cases = [
    [/is now "Acme\/new"; rerun with that name/, {}, { full_name: 'Acme/new' }],
    [/not installed on the default branch/, { [ADOPTION]: undefined }],
    [/secret "A"[^]*secret "B"/, { '/actions/secrets': { total_count: 2, secrets: [{ name: 'A' }, { name: 'B' }] } }],
    ...[undefined, [], [' '], 'ci'].map((required) => [/checks\.required .* names no checks/, configOf({ checks: { required } })]),
    [/config\.json of the project is not valid JSON; repair it/, { [CONFIG]: { encoding: 'base64', content: btoa('{') } }],
    [/the target has no label "kind"/, configOf({ issueTypeLabels: { kind: 'Bug' } })],
    [/apps\.agent of the project is "x"/, configOf({ apps: { ...IDENTITY.apps, agent: 'x' } })],
    [/apps\.release of the project is "x"/, configOf({ apps: { ...IDENTITY.apps, release: 'x' } })],
    [/accounts\.owner of the project is "x"/, configOf({ accounts: { owner: 'x' } })],
    [/Gate has passed none .*\(1 read\).*the environment .*GATE_MODE active, one pull request .* the import/, { '/commits/b1/check-runs': gate('refused') }],
    [/agent App installation WHY cannot tell[^]*unset GH_TOKEN/, { '/installation/repositories': { total_count: 1, repositories: [{ full_name: 'Other/a' }] } }],
    [/agent App installation WHY 403 hidden/, { '/installation/repositories': undefined }],
    [/could not read the rulesets/, { '/rulesets': undefined }],
    [/could not read the labels/, { '/labels': undefined }],
  ];
  for (const [pattern, routes, repo] of cases) {
    const shop = shopWith(routes, { repo });
    for (const createLabels of [false, true]) await refuses(run(shop, { createLabels }), pattern);
    assert.deepEqual([existsSync(shop.folder), shop.posts], [false, []], String(pattern));
  }
});

test('#416 AC2 live rulesets, merge settings and what Look could not read are printed, and a ruleset with the name of the kit does not refuse', async () => {
  const live = [rule('main'), rule('tags\u001b[31m\u202e', 'tag')];
  const hidden = ['allow_squash_merge', 'squash_merge_commit_title', 'squash_merge_commit_message', 'allow_auto_merge',
    'allow_update_branch', 'delete_branch_on_merge'];
  const repo = { allow_merge_commit: false, allow_rebase_merge: true, ...Object.fromEntries(hidden.map((key) => [key, undefined])) };
  const shop = shopWith({ '/rulesets': live }, { repo });
  const text = await run(shop);
  const settingsPage = `https://github.com/${shop.target}/settings`;
  for (const line of ['"main" | target: "branch" | enforcement: "active"\n',
    '"tags\\u001b[31m\\u202e" | target: "tag" | enforcement: "active" | the keeper App also needs a place in its bypass list',
    ...['allow_merge_commit | wanted: true | live: false', 'allow_rebase_merge | wanted: false | live: true'].map((row) => `${row} | ${settingsPage}\n`),
    ...hidden.map((key) => `${key} | wanted: ${JSON.stringify(settings.repository[key])} | live: unreadable | ${settingsPage}\n`),
    '  WHAT dependency graph WHY 403 hidden NEXT owner']) assert.ok(text.includes(line), line);
  assert.equal(filesOf(shop).length, 5);
});

test('#416 AC2 --name replaces a name, and a pair that is unknown, repeated, malformed or gives two equal names refuses', async () => {
  const shop = shopWith();
  await run(shop, { names: ['main=groundwork-Our main.v1'] });
  assert.deepEqual([readRuleset(shop, 'main').name, readRuleset(shop, 'issue-branches').name], ['groundwork-Our main.v1', 'groundwork-issue-branches']);
  const cases = [[/"x", which is no kit ruleset/, 'x=a'], [/"main", which .* came before/, 'main=a', 'main=b'],
    [/two rulesets .* "a"/, 'main=a', 'issue-branches=A'],
    ...['', '-a', '../a', 'a\u001b', 'a=b', 'a\n', 'a'.repeat(101)].map((name) => [/--name cannot use/, `main=${name}`]), [/--name cannot use ""/, 'main']];
  for (const [pattern, ...names] of cases) await refuses(run(shopWith(), { names }), pattern);
});

test('#416 AC2 a live name, in any case and from a parent too, is not offered or compared, and its older file is removed', async () => {
  const live = [];
  const shop = shopWith({ '/rulesets': live });
  await run(shop);
  writeFileSync(path.join(shop.folder, 'notes.txt'), '');
  live.push(rule('Groundwork-MAIN'));
  const text = await run(shop);
  assert.match(text, /"Groundwork-MAIN" .* live, not compared: only the drill proves its rules\. .* --name main=NAME\n/);
  assert.deepEqual(filesOf(shop), [...KITS.filter((kit) => kit !== 'main').map((kit) => `${kit}.json`), 'notes.txt'].sort());
  live.push(...KITS.filter((kit) => kit !== 'main').map((kit) => rule(`groundwork-${kit}`)));
  assert.match(await run(shop), /ruleset files:\n {2}none\nnothing to import/);
  assert.deepEqual(filesOf(shop), ['notes.txt']);
  const imported = shopWith({ '/rulesets': live });
  await run(imported);
  assert.equal(existsSync(imported.folder), false);
  // Look lists them too, so every such request has to ask for the parents.
  assert.ok(shop.calls.filter((url) => url.includes('/rulesets')).every((url) => url.includes('/rulesets?includes_parents=true')));
});

test('#416 AC2 the way back holds only the names of this run with the prefix, and a new name without it refuses', async () => {
  const options = { names: ['release-tag-creation=release-tag-creation'] };
  const others = KITS.filter((kit) => kit !== 'release-tag-creation').map((kit) => `  "groundwork-${kit}"\n`).join('');
  for (const live of ['release-tag-creation', 'Release-Tag-Creation']) {
    const text = await run(shopWith({ '/rulesets': [rule(live, 'tag'), rule('groundwork-old')] }), options);
    assert.equal(wayBack(text), `names:\n${others}left out of the names, because these are the project's own and stay on: "release-tag-creation"`);
  }
  const shop = shopWith({ '/labels': [] });
  await refuses(run(shop, { ...options, createLabels: true }), /no live ruleset has the name "release-tag-creation", and a new one needs a name that begins with groundwork-/);
  await refuses(run(shop, options), /; pass a name with the prefix, for example --name release-tag-creation=groundwork-release-tag-creation-2$/);
  assert.deepEqual([existsSync(shop.folder), shop.posts], [false, []]);
  for (const names of [[], ['main=groundwork-main-2']]) {
    const live = [];
    const imported = shopWith({ '/rulesets': live });
    const first = wayBack(await run(imported, { names }));
    live.push(...filesOf(imported).map((file) => rule(readRuleset(imported, path.parse(file).name).name)));
    const second = await run(imported, { names });
    assert.match(second, /\nnothing to import; next is the drill of docs\/adopt\.md, with the same --name\n/);
    assert.deepEqual([wayBack(second), first.match(/^ {2}"groundwork-/gm).length], [first, KITS.length]);
  }
});

test('#604 AC5 with nothing left to import the run says whether the live rules hold, and a reason why not does not make it fail', async () => {
  const live = KIT_RULESETS.map((ruleset, index) => ({ ...ruleset, id: index + 1, name: `groundwork-${ruleset.name}`, current_user_can_bypass: 'never' }));
  const details = Object.fromEntries(live.map((ruleset) => [`/rulesets/${ruleset.id}`, ruleset]));
  const cases = [
    [/\n {2}they hold for the agent App\n/, MAIN.rules], [/\n {2}not proven: "main does not require Gate .*"\n/, []],
    [/\n {2}not proven: "GET .*\/rules\/branches\/main.*: 403 hidden"\n/, undefined],
  ];
  for (const [pattern, rules] of cases) {
    const text = await run(shopWith({ '/rulesets': live, ...details, '/rules/branches/main': rules }));
    assert.match(text, pattern);
    assert.match(text, /\nnothing to import; next is the drill/);
    assert.equal(text.match(/live, not compared/g).length, KITS.length);
  }
  assert.doesNotMatch(await run(shopWith()), /live rules of main/);
});

test('#604 --create-labels creates only the labels that are missing without regard to case', async () => {
  const [first, second, ...rest] = KIT_LABELS;
  const routes = { '/labels': [...rest, { name: first.name.toUpperCase() }, { name: 'own' }] };
  const [listed, created] = [shopWith(routes), shopWith(routes)];
  const untouched = await run(listed);
  assert.match(untouched, new RegExp(`--create-labels creates them:\\n {2}"${second.name}"\\n\\S`));
  assert.match(untouched, /\nthe rulesets, workflows, labels, environments and deploys of the project stay as they are\n$/);
  const text = await run(created, { createLabels: true });
  assert.match(text, new RegExp(`labels created:\\n {2}"${second.name}"\\n\\S`));
  assert.match(text, /\nthe rulesets, workflows, environments and deploys of the project stay as they are, and its existing labels are unchanged\n$/);
  assert.deepEqual([listed.posts, created.posts], [[], [['POST', '/labels', second]]]);
});

test('#604 a token that is not the agent App refuses before anything of the project is read, also when no label is to be created', async () => {
  for (const createLabels of [false, true]) {
    const shop = shopWith({ '/graphql': { data: { viewer: { login: 'wianvdm' } } } });
    await refuses(run(shop, { createLabels }), /GH_TOKEN belongs to wianvdm, not to wimdotgg-agent\[bot\]/);
    assert.deepEqual(shop.calls.filter((url) => url.includes(shop.target)), []);
  }
});

test('#604 the command runs with a token for the target only, through the wrapper otherwise, and sends it to GitHub only', async () => {
  const shop = shopWith();
  const invoke = async (argv, env, stderr = '') => {
    const [wrapped, out] = [[], []];
    const runWrapped = async (args, extraEnv) => wrapped.push([args.slice(5), extraEnv]) && { code: stderr ? 1 : 0, stdout: 'done\n', stderr };
    const code = await main({ argv, env, root: KIT, client: shop.client, runWrapped, stdout: (text) => out.push(text), stderr: (text) => out.push(text) });
    return { code, wrapped, text: out.join('') };
  };
  const argv = ['on', shop.target, '--name', 'main=groundwork-Our main', '--create-labels'];
  const own = { GH_TOKEN: 'secret-value', GITHUB_REPOSITORY: shop.target };
  for (const wrong of [['on'], ['on', 'a/b', 'c/d'], ['on', 'a/b', '--force']]) assert.match((await invoke(wrong, own)).text, /^usage: gw\.mjs on OWNER\/REPO/);
  for (const env of [{}, { GH_TOKEN: 'secret-value' }, { ...own, GITHUB_REPOSITORY: 'o/r' }]) {
    const { code, wrapped } = await invoke(argv, env);
    assert.deepEqual([code, wrapped], [0, [[['on', shop.target, '--name=main=groundwork-Our main', '--create-labels'], { GITHUB_REPOSITORY: shop.target }]]]);
  }
  for (const env of [{}, own]) {
    const { code, wrapped, text } = await invoke(argv, { ...env, GITHUB_API_URL: 'https://api.github.com.evil.example' });
    assert.deepEqual([code, wrapped, text], [1, [], 'on refused\nGITHUB_API_URL points elsewhere than GitHub; unset it, then rerun\n']);
  }
  assert.equal(existsSync(shop.folder), false);
  const direct = await invoke(argv, own);
  assert.deepEqual([direct.code, direct.wrapped, readRuleset(shop, 'main').name], [0, [], 'groundwork-Our main'], direct.text);
  assert.match((await invoke(['on', 'nobody'], { GH_TOKEN: 'secret-value', GITHUB_REPOSITORY: 'nobody' })).text, /^on refused\nthe target is not OWNER\/REPO/);
  const absent = await invoke(argv, {}, 'token: a/b: no installation of this App (HTTP 404 Not Found); install it');
  assert.match(absent.text, /Apps are private to the organization .*#419/);
  assert.doesNotMatch((await invoke(argv, {}, 'token: a/b: no installation token (HTTP 403)')).text, /private/);
});
