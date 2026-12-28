import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixtureClient } from './lib/github.mjs';
import { loadConfig, repoRoot } from './lib/config.mjs';
import { loadDesiredState } from './lib/settings.mjs';
import { resolveIssueType } from './lib/issue-model.mjs';
import { inspectLists } from './look-lists.mjs';
import { readOnly } from './look-read.mjs';

const root = repoRoot(import.meta.url);
const [config, desired] = await Promise.all([loadConfig({ root }), loadDesiredState({ root })]);
const TARGET = 'octo/demo';
const BASE = `/repos/${TARGET}`;
const [WEB, API, OWNER] = [`https://github.com/${TARGET}`, 'https://api.github.com/repos', config.accounts.owner];
const ok = (data, headers = {}) => ({ status: 200, data, headers });
const denied = (status, message) => ({ status, data: { message }, headers: {} });
const issue = (number, extra) => ({ number, labels: [], user: { login: OWNER }, parent_issue_url: `${API}/${TARGET}/issues/900`, ...extra });
const orphan = (number, extra) => issue(number, { parent_issue_url: null, ...extra });
const pull = (number, extra) => ({ number, user: { login: OWNER }, head: { ref: `b${number}`, repo: { full_name: TARGET } }, ...extra });
const many = (make) => Array.from({ length: 101 }, (_, index) => make(index + 1));
const carry = (...names) => names.map((name) => ({ name }));
const resolvedTypes = (rows) => rows.issues.map((row) => row.split(' | ')[2].replace('resolved type: ', ''));
const twoLabels = (number, names) => ({ blocks: false, what: `issue #${number} has type labels ${names}`, why: 'the scripts want exactly one type label',
  by: 'owner', next: `open ${WEB}/issues/${number} and keep one type label` });
const looseLabel = (name, configured, numbers) => ({ blocks: false, what: `label "${name}" differs from "${configured}" only in case, on ${numbers}`,
  why: 'label names must match exactly, so these issues get no type from it', by: 'owner',
  next: `rename it at ${WEB}/labels to "${configured}", or use "${name}" in --type-label and issueTypeLabels` });

function pages(path, items, { query = {}, key } = {}) {
  const at = (extra) => `GET ${path}?${new URLSearchParams({ ...query, ...extra })}`;
  const body = (page) => key ? { total_count: items.length, [key]: page } : page;
  const next = { link: `<https://api.github.com${path}?${new URLSearchParams({ ...query, page: 2, per_page: 100 })}>; rel="next"` };
  const routes = { [at({ per_page: 100 })]: ok(body(items.slice(0, 100)), items.length > 100 ? next : {}) };
  if (items.length > 100) routes[at({ page: 2, per_page: 100 })] = ok(body(items.slice(100)));
  if (key) routes[at({ per_page: 1 })] = ok(body(items.slice(0, 1)));
  return routes;
}

async function inspect(target = {}, overrides = {}) {
  const { issues = [], pulls = [], labels = [], rulesets = [], workflows = [], tags = [], typeLabels = {} } = target;
  const routes = {
    ...pages(`${BASE}/issues`, issues, { query: { state: 'open' } }), ...pages(`${BASE}/pulls`, pulls, { query: { state: 'open' } }),
    ...pages(`${BASE}/labels`, labels), ...pages(`${BASE}/rulesets`, rulesets, { query: { includes_parents: true } }),
    ...pages(`${BASE}/actions/workflows`, workflows, { key: 'workflows' }), ...pages(`${BASE}/tags`, tags),
    ...Object.fromEntries(Object.entries(overrides).map(([path, response]) => [`GET ${BASE}${path}`, response])),
  };
  const read = readOnly(createFixtureClient(routes));
  const open = (path) => read.list(`${BASE}/${path}`, { query: { state: 'open' } });
  const lists = { issues: await open('issues'), pulls: await open('pulls') };
  const result = await inspectLists({ read, target: TARGET, config, desired, typeLabels, lists });
  return { ...result, rows: Object.fromEntries(result.sections.map(({ title, rows }) => [title, rows])) };
}

test('AC1: every list is read over all pages and printed whole', async () => {
  const { rows } = await inspect({
    issues: [...many((n) => issue(102 - n)), issue(200, { pull_request: {} })], pulls: many((n) => pull(102 - n)),
    labels: many((n) => ({ name: `label-${n}` })), rulesets: many((n) => ({ name: `rule-${n}` })), tags: many((n) => ({ name: `v1.0.${n}` })),
    workflows: many((n) => ({ name: `flow-${n}`, path: `.github/workflows/${n}.yml`, state: 'active' })),
  });
  assert.deepEqual(Object.keys(rows), ['issues', 'pull requests', 'labels', 'rulesets', 'workflows', 'tags']);
  assert.deepEqual(['issues', 'pull requests', 'labels', 'rulesets', 'workflows', 'tags'].map((title) => rows[title].length), [101, 101, 101, 101, 101, 103]);
  for (const title of ['issues', 'pull requests']) assert.deepEqual(rows[title].map((row) => row.split(' ')[0]), many((n) => `#${n}`), title);
  for (const title of ['labels', 'rulesets', 'workflows']) assert.deepEqual(rows[title], [...rows[title]].sort(), title);
});

test('AC1: issue rows keep type, fallback, labels, parent, trust and baseline', async () => {
  const issues = [issue(1, { type: { name: 'Bug' }, labels: [{ name: 'z' }, { name: 'a' }] }), orphan(4), orphan(5),
    orphan(2, { labels: [{ name: 'Type:Feature' }], user: { login: 'dependabot[bot]' } }), issue(6, { parent_issue_url: `${API}/Octo/Demo/issues/8` }),
    issue(3, { type: { name: 'none' }, parent_issue_url: `${API}/other/repo/issues/5` })];
  const { rows, unreadable } = await inspect({ issues, labels: [{ name: 'type:feature' }], typeLabels: { 'type:feature': 'Feature' } }, {
    '/issues/2/parent': denied(404, 'No parent issue found'), '/issues/4/parent': ok({ number: 7, repository_url: `${API}/${TARGET}` }),
    '/issues/5/parent': ok({ number: 7, repository_url: `${API}/other/repo` }),
  });
  const row = (number, fields, author = `"${OWNER}" | trusted: yes`) => `#${number} | ${fields} | author: ${author} | baseline eligible: yes`;
  assert.deepEqual(rows.issues, [
    row(1, 'native type: "Bug" | resolved type: "Bug" | labels: ["a", "z"] | parent: #900'),
    row(2, 'native type: none | resolved type: none | labels: ["Type:Feature"] | parent: none', '"dependabot[bot]" | trusted: no'),
    row(3, 'native type: "none" | resolved type: "none" | labels: [] | parent: "other/repo#5"'),
    row(4, 'native type: none | resolved type: none | labels: [] | parent: #7'),
    row(5, 'native type: none | resolved type: none | labels: [] | parent: "other/repo#7"'),
    row(6, 'native type: none | resolved type: none | labels: [] | parent: #8'),
  ]);
  assert.deepEqual(unreadable, []);
});

test('#504 AC5: two mapped labels make the issue ambiguous, of two types or of one', async () => {
  const typeLabels = { one: 'Chore', two: 'Bug', also: 'Chore' };
  const both = carry('two', 'one');
  const issues = [issue(1, { labels: both }), issue(2, { labels: carry('one', 'also') }), issue(3, { labels: both, type: { name: 'Spike' } })];
  const { rows, findings } = await inspect({ issues, labels: carry('one', 'two', 'also'), typeLabels });
  assert.deepEqual(resolvedTypes(rows), ['ambiguous', 'ambiguous', '"Spike"']);
  assert.deepEqual(findings, [twoLabels(1, '"one", "two"'), twoLabels(2, '"also", "one"')]);
});

test('#504 AC5: only an exact label gives the type; one that differs in case is reported once with all its issues', async () => {
  const typeLabels = { 'type:bug': 'Bug', 'type:chore': 'Chore' };
  const issues = [issue(3, { labels: carry('Type:Bug') }), issue(1, { labels: carry('Type:Bug', 'type:chore') }), issue(2, { labels: carry('type:bug') }),
    issue(4, { labels: carry('TYPE:CHORE') }), issue(5, { labels: carry('Type:Bug'), type: { name: 'Spike' } })];
  const { rows, findings } = await inspect({ issues, typeLabels });
  assert.deepEqual(resolvedTypes(rows), ['"Chore"', '"Bug"', 'none', 'none', '"Spike"']);
  assert.deepEqual(findings, [looseLabel('TYPE:CHORE', 'type:chore', '#4'), looseLabel('Type:Bug', 'type:bug', '#1, #3')]);
});

test('#504 AC5: every resolved type is the one resolveIssueType gives', async () => {
  const issueTypeLabels = { a: 'Bug', b: 'Chore', c: 'Chore' };
  const sets = [[], ['a'], ['b'], ['A'], ['x'], ['a', 'x'], ['a', 'A'], ['a', 'b'], ['b', 'c']];
  const issues = sets.map((names, index) => issue(index + 1, { labels: carry(...names) }));
  const expected = issues.map((one) => {
    try {
      const type = resolveIssueType(one, { issueTypeLabels });
      return type === null ? 'none' : JSON.stringify(type);
    } catch { return 'ambiguous'; }
  });
  assert.deepEqual(resolvedTypes((await inspect({ issues, typeLabels: issueTypeLabels })).rows), expected);
});

test('AC1: PR rows say who needs outsider handling; one finding names each group', async () => {
  const head = (repo) => ({ head: { ref: 'x', repo } });
  const bot = { user: { login: 'dependabot[bot]' } };
  const pulls = [pull(1), pull(2, head({ full_name: 'a/b' })), pull(3, head(null)), pull(4, bot), pull(5, { user: null }), pull(6, bot)];
  const { rows, findings } = await inspect({ pulls });
  assert.equal(rows['pull requests'][0], `#1 | head: "b1" | author: "${OWNER}" | outsider handling: no`);
  assert.deepEqual(rows['pull requests'].map((row) => row.split('handling: ')[1]), ['no', 'yes', 'yes', 'no', 'yes', 'no']);
  assert.deepEqual(findings, [
    { blocks: false, what: 'open Dependabot pull requests: #4, #6', why: 'they stay on their own branches during adoption', by: 'agent',
      next: `leave ${WEB}/pulls alone until the drill of On has passed, then link each to a trusted issue` },
    { blocks: false, what: 'pull requests that need outsider handling: #2, #3, #5', why: 'the author or head repository is not trusted', by: 'owner',
      next: `open ${WEB}/pulls and decide for each: close it or adopt it as an issue` },
  ]);
});

const MAIN = { name: 'MAIN', target: 'branch', enforcement: 'active', source: TARGET };
const RULESET_ROW = 'ruleset "MAIN" from "octo/demo" | same name as kit ruleset "main"';
const LABEL_ROW = 'label "Accepted" | same name as kit label "accepted"';
const STAYS = ' | decision: none, it stays; gw on imports ours under another name';
const UNTOUCHED = ' | decision: none, it stays as it is';
const hidden = denied(403, 'Resource not accessible by integration');
const HIDDEN = '403 Resource not accessible by integration';

test('AC2: name collisions ignore case; only the ruleset one blocks; each row says that theirs stays', async () => {
  const { rows, findings, decisions } = await inspect({ rulesets: [MAIN], labels: [{ name: 'Accepted' }, { name: 'mine' }] });
  assert.deepEqual(rows.rulesets, ['"MAIN" | target: "branch" | enforcement: "active" | source: "octo/demo"']);
  assert.deepEqual(decisions, { rows: [RULESET_ROW + STAYS, LABEL_ROW + UNTOUCHED], complete: true });
  // The label collision has its row only, so the report does not say it twice.
  assert.deepEqual(findings.map(({ blocks, what, by, next }) => [blocks, what, by, next]), [
    [true, 'ruleset "MAIN" from "octo/demo" collides with kit ruleset "main"', 'owner',
      `open ${WEB}/rules and read its rules and who may bypass it; it stays, and gw on imports ours under another name`]]);
});

test('AC4: names that could not be compared leave the decisions incomplete', async () => {
  const labels = await inspect({ rulesets: [MAIN] }, { '/labels?per_page=100': hidden });
  assert.deepEqual(labels.decisions, { rows: [RULESET_ROW + STAYS], complete: false });
  const rulesets = await inspect({ labels: [{ name: 'Accepted' }] }, { '/rulesets?includes_parents=true&per_page=100': hidden });
  assert.deepEqual(rulesets.decisions, { rows: [LABEL_ROW + UNTOUCHED], complete: false });
});

const DENIED_LISTS = [
  // No page: the core reads these two lists and reports them.
  ['issues', '/issues?per_page=100&state=open'], ['pull requests', '/pulls?per_page=100&state=open'],
  ['labels', '/labels?per_page=100', 'labels'], ['rulesets', '/rulesets?includes_parents=true&per_page=100', 'rules'],
  ['workflows', '/actions/workflows?per_page=1', 'actions'], ['tags', '/tags?per_page=100', 'tags'],
];
for (const [field, path, page] of DENIED_LISTS) test(`AC4: denied ${field} print unreadable, never none`, async () => {
  const { rows, unreadable } = await inspect({}, { [path]: hidden });
  assert.equal(rows[field], null);
  const entry = { field, reason: HIDDEN, by: 'owner', next: `open ${WEB}/${page} and verify the list` };
  assert.deepEqual(unreadable, page ? [entry] : []);
});

const NO_PARENT_NAMED = 'the answer does not name the parent issue and its repository';
const PARENTS = [
  ['403', {}, hidden, HIDDEN],
  ['403 naming no parent', {}, denied(403, 'No parent issue found'), '403 No parent issue found'],
  ['other 404', {}, denied(404, 'Not Found'), '404 Not Found'],
  ['200 without a number', {}, ok({ repository_url: `${API}/${TARGET}` }), NO_PARENT_NAMED],
  ['a number that no issue has', {}, ok({ repository_url: `${API}/${TARGET}`, number: 0 }), NO_PARENT_NAMED],
  ['200 without a repository', {}, ok({ number: 7 }), NO_PARENT_NAMED],
  ['unparseable parent_issue_url', { parent_issue_url: `${API}/${TARGET}/issues/x` }, undefined, 'parent_issue_url does not name an issue'],
];
for (const [title, extra, response, reason] of PARENTS) test(`AC4: parent with ${title} is unreadable, never none`, async () => {
  const { rows, unreadable } = await inspect({ issues: [orphan(2, extra)] }, response ? { '/issues/2/parent': response } : {});
  assert.match(rows.issues[0], / \| parent: unreadable \| /);
  assert.deepEqual(unreadable, [{ field: 'issue #2 parent', reason, by: 'owner', next: `open ${WEB}/issues/2 and verify its parent` }]);
});

const VERSIONS = [
  [['v1.0.0-rc.10', 'v1.0.0-rc.2'], '"v1.0.0-rc.10"', 0],
  [['v2.0.0+1', 'v1.9.9'], '"v2.0.0+1"', 0],
  [['v1.9.9', 'v2.0.0-rc.1', 'v1.10.0', 'v2.0.0', 'vnext'], '"v2.0.0"', 1],
  [['v1.9.9', 'v1.10.0'], '"v1.10.0"', 0],
  [['v1.0.0-alpha.beta', 'v1.0.0-alpha.1', 'v1.0.0-alpha'], '"v1.0.0-alpha.beta"', 0],
  [['v1.0.0-alpha', 'v1.0.0-alpha.1'], '"v1.0.0-alpha.1"', 0],
  [['v1.0.0-9', 'v1.0.0-a'], '"v1.0.0-a"', 0],
  [['v3', 'v2.9.0'], '"v2.9.0"', 1],
  [['v3', 'v3.1'], 'none', 2],
  [['v1.0.0-..', 'v1.0.0+.', 'v01.0.0', 'v0.9.9'], '"v0.9.9"', 3],
  [['v1.0.0-01', 'v0.9.9'], '"v0.9.9"', 1],
  [['v1.0.0-0', 'v1.0.0-0a'], '"v1.0.0-0a"', 0],
];
test('AC3: every tag prints; the highest v* version follows SemVer precedence and unranked tags are counted', async () => {
  for (const [names, highest, unranked] of VERSIONS) {
    const all = [...names, '1.2.0'];
    const { rows, findings } = await inspect({ tags: all.map((name) => ({ name })) });
    assert.deepEqual(rows.tags, [`v* count: ${names.length}`, `highest v* version: ${highest}`, ...all.sort().map((name) => `"${name}"`)]);
    assert.deepEqual(findings.map(({ blocks, what }) => [blocks, what]), [[false, `existing v* tags: highest version ${highest}, ${unranked} not ranked`]]);
  }
  const { rows, findings } = await inspect({ tags: [{ name: 'release-3' }, { name: '1.2.0' }] });
  assert.deepEqual([rows.tags, findings], [['v* count: 0', 'highest v* version: none', '"1.2.0"', '"release-3"'], []]);
});

test('an item without its name fails the run and names the list', async () => {
  for (const field of ['labels', 'rulesets', 'workflows', 'tags']) await assert.rejects(inspect({ [field]: [{ id: 1 }] }), { name: 'GitHubError', field });
  const nameless = [['labels', { labels: ['bug'] }], ['labels', { labels: undefined }], ['type', { type: {} }], ['type', { type: { name: null } }]];
  for (const [part, extra] of nameless) await assert.rejects(inspect({ issues: [issue(2, extra)] }), { name: 'GitHubError', field: `issue #2 ${part}` });
});

test('AC5: text from the target is quoted in every field, so it cannot forge a line or a column', async () => {
  const forged = 'x" | parent: none\n[blocks: no] WHAT forged';
  const quoted = JSON.stringify(forged);
  const { rows, findings } = await inspect({
    issues: [orphan(1, { type: { name: forged }, labels: [{ name: forged }], user: { login: forged } })],
    pulls: [pull(2, { user: { login: forged }, head: { ref: forged, repo: null } })],
    labels: [{ name: forged }], rulesets: [{ name: forged, target: forged, enforcement: forged, source: forged }],
    workflows: [{ name: forged, path: forged, state: forged }], tags: [{ name: `v${forged}` }],
  }, { '/issues/1/parent': ok({ number: 7, repository_url: `${API}/${forged}/y` }) });
  const count = (title, text = quoted) => rows[title].join('').split(text).length - 1;
  assert.deepEqual(['issues', 'pull requests', 'labels', 'rulesets', 'workflows'].map((title) => count(title)), [4, 2, 1, 4, 3]);
  assert.equal(count('issues', JSON.stringify(`${forged}/y#7`)), 1);
  assert.equal(count('tags', JSON.stringify(`v${forged}`)), 1);
  for (const text of [...Object.values(rows).flat(), ...findings.map(({ what }) => what)]) assert.doesNotMatch(text, /[\n\r]/);
});

test('a failing read rejects and names the first field in fixed order, whatever finishes first', async () => {
  const error = denied(500, 'Server Error');
  for (const [field, path] of DENIED_LISTS.slice(2)) await assert.rejects(inspect({}, { [path]: error }), { field });
  const slow = { labels: many((n) => ({ name: `label-${n}` })) };
  await assert.rejects(inspect(slow, { '/tags?per_page=100': error, '/labels?page=2&per_page=100': error }), { field: 'labels', status: 500 });
  await assert.rejects(inspect({ issues: [orphan(3), orphan(2)] }, { '/issues/2/parent': error, '/issues/3/parent': error }), { field: 'issue #2 parent' });
});
