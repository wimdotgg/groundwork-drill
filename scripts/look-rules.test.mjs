import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createFixtureClient } from './lib/github.mjs';
import { ISSUE_TYPES } from './lib/issue-model.mjs';
import { readOnly } from './look-read.mjs';
import { inspectRules } from './look-rules.mjs';

// Literals, so that a change to this repository's own config or rulesets cannot break these tests.
const config = { apps: { agent: 'wimdotgg-agent', release: 'wimdotgg-release' } };
const desired = { rulesets: [{ rules: [{ type: 'merge_queue' }] }] };
const [TARGET, BASE, WEB] = ['octo/demo', '/repos/octo/demo', 'https://github.com/octo/demo'];
const [TREE, COMPARE, TYPE_LIST] = [`${BASE}/git/trees/main?recursive=1`, `${BASE}/dependency-graph/compare/main...main`, `${BASE}/issue-types`];
const [INSTALLED, USER] = ['/installation/repositories', { type: 'User' }];
const TYPES = ISSUE_TYPES.map((name) => ({ name, is_enabled: true }));
const NO_CHORE = TYPES.filter(({ name }) => name !== 'Chore');
const ok = (data) => ({ status: 200, data });
const denied = (status, message) => ({ status, data: { message } });
const HIDDEN = denied(403, 'Resource not accessible by integration');

function fixtures({ branch = 'main', types = TYPES, installed = [TARGET], routes = {} }) {
  const ref = encodeURIComponent(branch);
  const repositories = installed.map((name) => ({ full_name: name, owner: { login: name.split('/')[0] } }));
  const listing = (items) => ok({ total_count: repositories.length, repositories: items });
  const table = { [`${BASE}/git/trees/${ref}?recursive=1`]: ok({ tree: [] }), [`${BASE}/dependency-graph/compare/${ref}...${ref}`]: ok([]),
    [`${INSTALLED}?per_page=1`]: listing(repositories.slice(0, 1)), [`${INSTALLED}?per_page=100`]: listing(repositories), [TYPE_LIST]: ok(types),
    ...routes };
  return createFixtureClient(Object.fromEntries(Object.entries(table).map(([path, response]) => [`GET ${path}`, response])));
}

function inspect(options = {}) {
  const { branch = 'main', repo = {}, typeLabels, kit = desired, read = readOnly(fixtures(options)) } = options;
  const data = { visibility: 'public', archived: false, owner: { type: 'Organization' }, default_branch: branch,
    allow_squash_merge: true, allow_auto_merge: true, ...repo };
  return inspectRules({ read, target: TARGET, config, desired: kit, typeLabels, repo: data });
}

const blocker = (what, why, next) => ({ blocks: true, what, why, by: 'owner', next });
const unread = (field, reason, next) => ({ field, reason, by: 'owner', next });
const RELEASE = unread('release App "wimdotgg-release" installation', 'only its own key can prove installation',
  'verify it at https://github.com/apps/wimdotgg-release/installations/new');
const result = (...entries) => ({ findings: entries.filter((entry) => 'blocks' in entry),
  unreadable: [...entries.filter((entry) => !('blocks' in entry)), RELEASE], sections: [] });

const NOT_ALLOWED = '403 Resource not accessible by integration';
const APP_PAGE = 'https://github.com/apps/wimdotgg-agent/installations/new';
const UNPLACED = unread('agent App installation', 'cannot tell which account the installation list belongs to',
  'install the agent App on that account and repository if it is not there yet, then rerun with GITHUB_REPOSITORY=octo/demo set for the wrapper command; '
  + 'token.mjs then refuses by name when the App is missing');
const NOT_INSTALLED = blocker('agent App "wimdotgg-agent" is not installed', 'the installation list names the target account but not this repository',
  `install it at ${APP_PAGE}; that page may refuse an App private to another account`);
const visibility = (value) => blocker(`repository visibility is ${value}`, 'groundwork enforces its rules on public repositories only',
  `open ${WEB}/settings and make the repository public`);
const setting = (field) => blocker(`${field} is false`, 'the fixed PR flow requires this setting', `open ${WEB}/settings and enable ${field}`);
const branchName = (name) => blocker(`default branch is ${name}`, 'the fixed kit lands on main', `open ${WEB}/settings and rename the default branch to main`);
const UNKNOWN = 'the answer holds no value Look knows';
const verify = (field) => unread(field, UNKNOWN, `open ${WEB}/settings and verify ${field}`);
const ACCOUNT = unread('account kind', UNKNOWN, 'open https://github.com/octo and verify account kind');
const TYPE_CHECK = `open ${WEB}/issues/new and check that the Type menu offers Epic, Feature, Bug, Chore, Spike`;
const graph = (reason) => unread('dependency graph', reason, `open ${WEB}/settings/security_analysis and verify the dependency graph`);
const noChore = (next) => blocker('issue type "Chore" is missing or disabled', 'groundwork requires every fixed issue type', next);
const queue = (blocks, why, next) => ({ blocks, what: 'merge queue is unavailable on a personal account', why, by: 'agent', next });
const QUEUE_BLOCKS = queue(true, 'a kit ruleset contains merge_queue, which GitHub refuses here',
  'install a kit version whose main ruleset has no merge_queue rule');
const covered = (type, labels) => ({ blocks: false, what: `issue type "${type}" is covered by label ${labels}`,
  why: 'the type is not native here, so the label stands in for it', by: 'agent', next: 'keep this mapping in the project config' });

const ROWS = [
  [{ repo: { visibility: 'private' } }, visibility('private')],
  [{ repo: { visibility: 'internal' } }, visibility('internal')],
  [{ repo: { archived: true } },
    blocker('repository is archived', 'an archived repository cannot accept groundwork changes', `open ${WEB}/settings and unarchive it, or choose another`)],
  [{ routes: { [TREE]: denied(409, 'Git Repository is empty.') } },
    blocker('repository is empty', 'there is no default branch content to adopt', `open ${WEB} and create the first commit, then rerun Look`)],
  [{ branch: 'a#b%41' }, branchName('"a#b%41"')],
  [{ repo: { allow_squash_merge: false } }, setting('allow_squash_merge')],
  [{ repo: { allow_auto_merge: false } }, setting('allow_auto_merge')],
  [{ routes: { [COMPARE]: denied(403, 'Forbidden') } },
    blocker('dependency graph is off', 'dependency-review fails and makes Check fail on every PR', `open ${WEB}/settings/security_analysis and enable it`)],
  [{ installed: ['OCTO/other'] }, NOT_INSTALLED],
  [{ types: TYPES.map((type) => ({ ...type, is_enabled: type.name !== 'Chore' })) },
    noChore('open https://github.com/organizations/octo/settings/issue-types and add or enable Chore')],
  [{ repo: { owner: USER } }, QUEUE_BLOCKS],
  [{ repo: { visibility: undefined } }, verify('visibility')],
  [{ repo: { owner: undefined } }, ACCOUNT],
  [{ repo: { archived: null } }, verify('archived')],
  [{ repo: { allow_squash_merge: null } }, verify('allow_squash_merge')],
  [{ repo: { allow_auto_merge: undefined } }, verify('allow_auto_merge')],
  [{ branch: 'rel/1', routes: { [`${BASE}/git/trees/rel%2F1?recursive=1`]: HIDDEN } },
    branchName('"rel/1"'), unread('file listing', NOT_ALLOWED, `open ${WEB}/tree/rel%2F1 and verify access`)],
  [{ routes: { [COMPARE]: HIDDEN } }, graph(NOT_ALLOWED)],
  [{ routes: { [COMPARE]: denied(404, 'Forbidden') } }, graph('404 Forbidden')],
  [{ routes: { [TYPE_LIST]: HIDDEN } }, unread('issue types', NOT_ALLOWED, TYPE_CHECK)],
  [{ routes: { [`${INSTALLED}?per_page=1`]: HIDDEN } }, unread('agent App installation', NOT_ALLOWED, `verify wimdotgg-agent at ${APP_PAGE}`)],
  [{ installed: ['other/demo'] }, UNPLACED],
  [{ installed: [] }, UNPLACED],
];
for (const [options, ...entries] of ROWS) test(`reports: ${entries.at(-1).what ?? entries.at(-1).field}`, async () => {
  assert.deepEqual(await inspect(options), result(...entries));
});

test('a healthy repository has only the release App to verify; names match without case', async () => {
  assert.deepEqual(await inspect(), result());
  assert.deepEqual(await inspect({ installed: ['Octo/Demo'] }), result());
});

test('labels cover only natively missing types; without a kit merge queue nothing blocks', async () => {
  const typeLabels = { 'type:bug': 'Bug', 'type:task': 'Chore', 'type:chore': 'Chore', 'type:spike': 'Spike' };
  const actual = await inspect({ types: TYPES.slice(0, 3), repo: { owner: USER }, typeLabels, kit: { rulesets: [] } });
  const unasked = queue(false, 'no kit ruleset asks for a merge queue', 'keep the kit rulesets free of merge_queue rules');
  assert.deepEqual(actual, result(unasked, covered('Chore', '"type:chore", "type:task"'), covered('Spike', '"type:spike"')));
});

test('a personal account cannot add a type, so the next step names a label', async () => {
  const next = 'personal accounts cannot add types; rerun Look with --type-label LABEL=Chore, naming the label that stands for it';
  assert.deepEqual(await inspect({ types: NO_CHORE, repo: { owner: USER } }), result(QUEUE_BLOCKS, noChore(next)));
});

test('unknown values are never echoed and printed text is quoted', async () => {
  const forged = 'x\n[blocks: yes] WHAT forged\u2028';
  const escaped = '"x\\n[blocks: yes] WHAT forged\\u2028"';
  const repo = { visibility: forged, archived: forged, owner: { type: forged }, allow_squash_merge: 'false', allow_auto_merge: 1 };
  const actual = await inspect({ branch: forged, repo, types: [...NO_CHORE, { name: forged, is_enabled: true }], typeLabels: { [forged]: 'Chore' } });
  const values = ['visibility', 'archived', 'allow_squash_merge', 'allow_auto_merge'].map(verify);
  assert.deepEqual(actual, result(...values, branchName(escaped), ACCOUNT, covered('Chore', escaped)));
});

test('a null, absent or 404 field is unreadable, never fine', async () => {
  const values = ['visibility', 'archived', 'allow_squash_merge', 'allow_auto_merge'];
  for (const value of [null, undefined]) {
    const repo = { owner: value, ...Object.fromEntries(values.map((field) => [field, value])) };
    assert.deepEqual(await inspect({ repo }), result(...values.map(verify), ACCOUNT));
  }
  const gone = denied(404, 'Not Found');
  const actual = await inspect({ routes: { [TREE]: gone, [COMPARE]: gone, [TYPE_LIST]: gone, [`${INSTALLED}?per_page=1`]: gone } });
  assert.deepEqual(actual, result(unread('file listing', '404 Not Found', `open ${WEB}/tree/main and verify access`), graph('404 Not Found'),
    unread('agent App installation', '404 Not Found', `verify wimdotgg-agent at ${APP_PAGE}`),
    unread('issue types', '404 Not Found', TYPE_CHECK)));
});

test('an issue type without a string name and a boolean is_enabled makes the list unknown', async () => {
  const items = [{ name: 'Chore', is_enabled: 'false' }, { name: 'Chore', is_enabled: null }, { name: 'Chore' }, { name: null, is_enabled: true }, null];
  for (const item of items) {
    assert.deepEqual(await inspect({ types: [...NO_CHORE, item] }), result(unread('issue types', UNKNOWN, TYPE_CHECK)), JSON.stringify(item));
  }
});

test('an installation item without a string full_name makes the installation unknown', async () => {
  const unsure = unread('agent App installation', UNKNOWN, `verify wimdotgg-agent at ${APP_PAGE}`);
  for (const item of [{ owner: { login: 'octo' } }, { full_name: null }, null]) {
    const listing = ok({ total_count: 1, repositories: [item] });
    const routes = { [`${INSTALLED}?per_page=1`]: listing, [`${INSTALLED}?per_page=100`]: listing };
    assert.deepEqual(await inspect({ routes }), result(unsure), JSON.stringify(item));
  }
});

test('with an unknown account kind a missing type names no organization page', async () => {
  const next = 'verify the account kind at https://github.com/octo first, then rerun Look';
  assert.deepEqual(await inspect({ types: NO_CHORE, repo: { owner: { type: 'Bot' } } }), result(noChore(next), ACCOUNT));
});

const BROKEN = denied(500, 'Server Error');
const READS = [[TREE, 'file listing'], [COMPARE, 'dependency graph'], [TYPE_LIST, 'issue types']];
const FAILURES = [...READS.flatMap(([path, field]) => [[path, ok({}), field], [path, BROKEN, field]]),
  [`${INSTALLED}?per_page=1`, BROKEN, 'agent App installation']];
for (const [path, response, field] of FAILURES) test(`a ${response.status} answer that cannot be used fails on ${field}`, async () => {
  await assert.rejects(inspect({ routes: { [path]: response } }), { name: 'GitHubError', status: response.status, field });
});

test('with two failing reads the first in fixed order is reported', async () => {
  const api = readOnly(fixtures({ routes: { [TREE]: BROKEN, [TYPE_LIST]: BROKEN } }));
  const get = async (path, options) => {
    for (let turn = 0; path.includes('/git/trees/') && turn < 50; turn += 1) await setImmediate();
    return api.get(path, options);
  };
  await assert.rejects(inspect({ read: { ...api, get } }), { field: 'file listing' });
});
