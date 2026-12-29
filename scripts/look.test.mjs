import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createClient, createFixtureClient } from './lib/github.mjs';
import { PARTS, look, run } from './look.mjs';
import { readOnly } from './look-read.mjs';

const config = { apps: { agent: 'agent', release: 'release' }, org: 'octo', controlRepo: 'kit' };
const desired = { labels: [], rulesets: [] };
const TARGET = 'octo/demo';
const BASE = `/repos/${TARGET}`;
const WEB = `https://github.com/${TARGET}`;
const RELEASES = `${BASE}/releases?per_page=100`;
const ISSUES = `${BASE}/issues?per_page=100&state=open`;
const PULLS = `${BASE}/pulls?per_page=100&state=open`;
const SECRETS = `${BASE}/actions/secrets`;
const ok = (data, headers) => ({ status: 200, data, headers });
const denied = (status, message, headers) => ({ status, data: { message }, headers });
const HIDDEN = denied(403, 'Resource not accessible by integration');
const counted = (path, key, items) => ({ [`${path}?per_page=1`]: ok({ total_count: items.length, [key]: items.slice(0, 1) }),
  [`${path}?per_page=100`]: ok({ total_count: items.length, [key]: items }) });

function healthy({ branch = 'main', repo = {}, releases = [], issues = [], secrets = [], routes = {} } = {}) {
  const table = {
    [BASE]: ok({ full_name: TARGET, visibility: 'public', owner: { type: 'Organization' }, default_branch: branch, ...repo }),
    [RELEASES]: ok(releases), [ISSUES]: ok(issues), [PULLS]: ok([]), ...counted(SECRETS, 'secrets', secrets),
    ...routes,
  };
  return Object.fromEntries(Object.entries(table).map(([path, response]) => [`GET ${path}`, response]));
}

// One fake replaces all the parts, so wiring a real one changes no fixture and no count here.
const fakePart = async () => ({ findings: [], unreadable: [{ field: 'fake', reason: 'r', by: 'agent', next: 'n' }],
  sections: [{ title: 'part', rows: ['row'] }], decisions: { rows: ['decided'], complete: true } });
const parts = [fakePart];
const report = (options) => look({ client: createFixtureClient(healthy(options)), target: TARGET, config, desired, parts });

async function cli(argv, options, deps) {
  const out = [], err = [];
  const stubbed = { client: createFixtureClient(healthy(options)), config, desired, parts, ...deps };
  const code = await run(argv, { ...stubbed, stdout: (text) => out.push(text), stderr: (text) => err.push(text) });
  return { code, out: out.join(''), err: err.join('') };
}

const CLEAN = `Look octo/demo: NOT PROVEN (1 unreadable)
facts:
  visibility: public
  account kind: Organization
  default branch: "main"
  latest release: none
  open issues: 0
  open pull requests: 0
findings: none
unreadable:
  WHAT fake WHY r NEXT agent n
secrets: none
part:
  row
decisions:
  decided
`;

test('without parts of its own, run reports what every part in PARTS could not read', async () => {
  const routes = healthy();
  // The core's own reads are answered; every read a part adds is refused.
  const fetchImpl = async (url, { method }) => {
    const { pathname, search } = new URL(url);
    const { status, data } = routes[`${method} ${pathname}${search}`] ?? HIDDEN;
    return new Response(JSON.stringify(data), { status });
  };
  const client = createClient({ env: {}, token: 'unused', fetchImpl });
  const { code, out } = await cli([TARGET], {}, { client, parts: undefined });
  assert.equal(code, 0);
  assert.match(out, /^Look octo\/demo: NOT PROVEN /);
  const lists = { issues: { data: [] }, pulls: { data: [] } };
  const context = { read: readOnly(client), target: TARGET, config, desired, typeLabels: {}, repo: routes[`GET ${BASE}`].data, lists };
  for (const part of PARTS) {
    const { unreadable } = await part(context);
    assert.ok(unreadable.length > 0 && unreadable.every(({ field }) => out.includes(`\n  WHAT ${field} WHY `)), out);
  }
});

test('AC1, AC3: a clean repository exits 0 with the same report twice and asks only for the expected GETs', async () => {
  const calls = [];
  const client = () => createFixtureClient(healthy(), { onCall: ({ method, path }) => calls.push(`${method} ${path}`) });
  for (let turn = 0; turn < 2; turn += 1) assert.deepEqual(await cli([TARGET], {}, { client }), { code: 0, out: CLEAN, err: '' });
  assert.deepEqual([...new Set(calls)].sort(), Object.keys(healthy()).sort());
});

test('AC2: counts span pages and skip pull requests; the latest release is the newest stable one', async () => {
  const issues = [{}, {}, { pull_request: {} }];
  const next = `<https://api.github.com${BASE}/pulls?state=open&per_page=100&page=2>; rel="next"`;
  const releases = [{ tag_name: 'v1.0.0', published_at: '2025-01-01' }, { tag_name: 'v2.0.0-rc.1', prerelease: true, published_at: '2025-04-01' },
    { tag_name: 'v3.0.0', draft: true }, { tag_name: 'v0.1.0', published_at: null }, { tag_name: 'v1.1.0', published_at: '2025-03-01' }];
  const text = await report({ issues, releases, routes: { [PULLS]: ok([{}, {}], { link: next }), [`${PULLS}&page=2`]: ok([{}]) } });
  assert.ok(text.includes('\n  latest release: "v1.1.0"\n  open issues: 2\n  open pull requests: 3\n'), text);
});

const unread = (field, why, next) => `WHAT ${field} WHY ${why} NEXT owner ${next}`;
const NOT_ALLOWED = '403 Resource not accessible by integration';
const MOVE_SECRETS = `open ${WEB}/settings/secrets/actions and move every secret there to an environment restricted to main`;

// [options, the one line that must appear, a fact or section text that must appear with it]
const ROWS = [
  [{ secrets: [{ name: 'B' }, { name: 'A' }] },
    `[blocks: yes] WHAT repository Actions secret "A" WHY branch workflows can read repository-level secrets NEXT owner ${MOVE_SECRETS}`,
    'secrets:\n  "A"\n  "B"\n'],
  [{ routes: { [RELEASES]: HIDDEN } }, unread('releases', NOT_ALLOWED, `open ${WEB}/releases and read the latest release`), 'latest release: unreadable'],
  [{ routes: { [ISSUES]: HIDDEN } }, unread('issues', NOT_ALLOWED, `open ${WEB}/issues and count the open issues`), 'open issues: unreadable'],
  [{ routes: { [PULLS]: HIDDEN } },
    unread('pull requests', NOT_ALLOWED, `open ${WEB}/pulls and count the open pull requests`), 'open pull requests: unreadable'],
  [{ routes: { [`${SECRETS}?per_page=1`]: HIDDEN } }, unread('secrets', NOT_ALLOWED, MOVE_SECRETS), 'secrets: unreadable'],
];

for (const [options, line, shown] of ROWS) test(`reports: ${line.split(' WHY ')[0]}`, async () => {
  const text = await report(options);
  const verdict = line.startsWith('[') ? 'BLOCKED (2 blockers, 1 unreadable)' : 'NOT PROVEN (2 unreadable)';
  assert.equal(text.split('\n')[0], `Look octo/demo: ${verdict}`);
  assert.ok(text.includes(`\n  ${line}\n`) && text.includes(shown), text);
});

test('a part gets the reader, the repository, the lists and the parsed labels', async () => {
  const seen = [];
  const record = async (context) => {
    seen.push(context);
    return fakePart();
  };
  const routes = { [`${BASE}/labels?per_page=100`]: ok([{ name: 'type:chore' }, { name: 'a=b' }]) };
  await cli([TARGET, '--type-label', 'type:chore=Chore', '--type-label', 'a=b=Bug'], { routes }, { parts: [record] });
  const [{ read, repo, lists, typeLabels, ...rest }] = seen;
  assert.deepEqual(typeLabels, { 'type:chore': 'Chore', 'a=b': 'Bug' });
  assert.deepEqual([Object.keys(read), repo.full_name, lists], [['get', 'list'], TARGET, { issues: { data: [] }, pulls: { data: [] } }]);
  assert.deepEqual(rest, { target: TARGET, config, desired });
});

test('AC4: every part is installed, in the order of the report', () => {
  assert.deepEqual(PARTS.map(({ name }) => name), ['inspectRules', 'inspectLists', 'inspectFiles', 'inspectTree']);
});

test('a visibility or account kind that is not known prints as unreadable, never as a value', async () => {
  const text = await report({ repo: { visibility: undefined, owner: { type: 'Bot' } } });
  assert.ok(text.includes('\nfacts:\n  visibility: unreadable\n  account kind: unreadable\n'), text);
  assert.match(await report({ repo: { owner: { type: 'User' } } }), /\n {2}account kind: User\n/);
});

const LATER = 'rerun Look later';
const TELL = 'report this answer to the groundwork maintainers';
const FAILURES = [
  [{ [BASE]: denied(404, 'Not Found') }, 'repository', `open ${WEB}, check the name and the agent App access, then rerun Look`],
  [{ [BASE]: ok({ default_branch: 'main' }) }, 'repository', TELL],
  // releases fails a round trip after pulls does, and is still the one reported.
  [{ [RELEASES]: [denied(403, 'Forbidden'), denied(500, 'Server Error')], [PULLS]: denied(500, 'Server Error') }, 'releases', LATER],
  [{ [BASE]: ok({ full_name: TARGET }) }, 'repository', TELL],
  [{ [RELEASES]: ok([null]) }, 'releases', TELL],
  [{ [RELEASES]: ok([{}]) }, 'releases', TELL],
  [{ [ISSUES]: ok([[]]) }, 'issues', TELL],
  [{ [PULLS]: ok([null]) }, 'pull requests', TELL],
  [counted(SECRETS, 'secrets', [{}]), 'secrets', TELL],
];
for (const [routes, field, next] of FAILURES) test(`AC5: ${field} fails without a report (${next})`, async () => {
  const { code, out, err } = await cli([TARGET], { routes });
  const [head, what, why, then] = err.split('\n');
  assert.deepEqual([code, out, head, what, then], [1, '', 'look failed', `WHAT ${field}`, `NEXT ${next}`], why);
});

test('a renamed repository fails on the repository field; a case difference passes', async () => {
  const err = 'look failed\nWHAT repository\nWHY the repository is now "octo/new"\nNEXT rerun Look with "octo/new"\n';
  assert.deepEqual(await cli([TARGET], { repo: { full_name: 'octo/new' } }), { code: 1, out: '', err });
  assert.equal((await cli([TARGET], { repo: { full_name: 'Octo/Demo' } })).code, 0);
});

test('a part that fails reaches stderr, the first in list order, with exit 1 and no report', async () => {
  const failingPart = (field, turns) => async () => {
    for (let turn = 0; turn < turns; turn += 1) await setImmediate();
    throw Object.assign(new Error('failed'), { field });
  };
  const err = 'look failed\nWHAT first\nWHY failed\nNEXT report this answer to the groundwork maintainers\n';
  assert.deepEqual(await cli([TARGET], {}, { parts: [failingPart('first', 5), failingPart('second', 0)] }), { code: 1, out: '', err });
});

test('target text and API messages cannot forge a line or pass control characters', async () => {
  const forged = 'x\n[blocks: yes] WHAT forged\u2028\u0085';
  const escaped = '"x\\n[blocks: yes] WHAT forged\\u2028\\u0085"';
  const text = await report({ branch: forged, releases: [{ tag_name: forged }],
    secrets: [{ name: forged, value: 'DO_NOT_PRINT', encrypted_value: 'ALSO_SECRET' }] });
  assert.doesNotMatch(text, /[\r\u0085\u009b\u2028]|^\s*\[blocks: yes\] WHAT forged|DO_NOT_PRINT|ALSO_SECRET/m);
  for (const part of [`default branch: ${escaped}\n`, `latest release: ${escaped}\n`, `secrets:\n  ${escaped}\n`]) assert.ok(text.includes(part), part);
});

test('AC5: bad arguments fail before a client exists; help names the wrapper command', async () => {
  const bad = [[], ['octo'], ['octo/demo/x'], ['oc to/demo'], ['../..'], ['octo/..'], ['./.'],
    [TARGET, '--bogus'], [TARGET, 'extra'], [TARGET, '--type-label'], [TARGET, '--type-label', 'x=Nope'], [TARGET, '--type-label', 'novalue'],
    [TARGET, '--type-label', '=Bug'], [TARGET, '--type-label', 'a=Bug', '--type-label', 'A=Chore']];
  let built = 0;
  for (const argv of bad) {
    const { code, out, err } = await cli(argv, {}, { client: () => { built += 1; } });
    assert.deepEqual([code, out, built], [1, '', 0], argv.join(' '));
    assert.match(err, /^look failed\nWHAT .+\nWHY .+\nNEXT .+\n$/);
  }
  const out = 'Usage: node scripts/agent/token.mjs exec -- node scripts/look.mjs OWNER/REPO [--type-label LABEL=Type]...\n';
  assert.deepEqual(await cli(['--help']), { code: 0, out, err: '' });
});

const LABELS = `${BASE}/labels?per_page=100`;

test('a type label that the target does not have is refused by name, without a report', async () => {
  const options = { routes: { [LABELS]: ok([{ name: 'Type:Chore' }]) } };
  const err = `look failed\nWHAT type-label\nWHY the target has no label "no-such"\nNEXT use a label that exists at ${WEB}/labels, or create it first\n`;
  const argv = [TARGET, '--type-label', 'type:chore=Chore', '--type-label', 'no-such=Epic'];
  assert.deepEqual(await cli(argv, options), { code: 1, out: '', err });
  assert.equal((await cli(argv.slice(0, 3), options)).code, 0);
});

test('a label list that is denied refuses no type label', async () => {
  for (const status of [403, 404])
    assert.equal((await cli([TARGET, '--type-label', 'x=Bug'], { routes: { [LABELS]: denied(status, 'Forbidden') } })).code, 0, status);
});
