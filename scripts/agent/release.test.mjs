import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createFixtureClient } from '../lib/github.mjs';
import { IssueTypeError, deriveStatus, parseFooter } from '../lib/issue-model.mjs';
import { hasMarker, hasMarkerLine } from '../lib/markdown.mjs';
import { parseArguments, release, ReleaseRefusal } from './release.mjs';

const REPO = { owner: 'o', repo: 'r' };
const AGENT = 'o-agent[bot]';
const SESSION = 'w89-a1';
const config = { accounts: { agent: AGENT } };
const handoverTemplate = await readFile(new URL('../../.github/groundwork/templates/handover-comment.md', import.meta.url), 'utf8');
const ok = (data) => ({ status: 200, data, headers: {} });
const created = { status: 201, data: {}, headers: {} };
const notFound = { status: 404, data: {}, headers: {} };

const STATE = [
  '## State  (checkpoint 2 · 2026-11-20 10:00 · sonnet/claude-code · session w89-a1)',
  'Done:        built release.mjs',
  'In progress: none',
  'Next:        none',
  'Proven:      tests',
  'Unproven:    none',
  'Rejected:    none',
  'Gotchas:     footer stays last',
  'Open:        spec 13 wording',
].join('\n');
const FOOTER = '---\nAgent: sonnet/claude-code · session w89-a1';
const MARKER = '<!-- groundwork:released -->';
const prBody = (session = SESSION) => `Closes #89\n\n${STATE}\n\n${FOOTER.replace(SESSION, session)}\n`;

const pull = (overrides = {}) => ({
  number: 7, node_id: 'PR_7', state: 'open', draft: true, merged_at: null, merge_commit_sha: 'abc123',
  created_at: '2026-11-20T09:00:00Z', base: { ref: 'main' },
  head: { ref: 'issue/89', repo: { full_name: 'O/R' } }, body: prBody(), ...overrides,
});
const mergedPull = (overrides = {}) => pull({ state: 'closed', draft: false, merged_at: '2026-11-21T08:30:00Z', ...overrides });

const PULLS = 'GET /repos/o/r/pulls?head=o%3Aissue%2F89&per_page=100&state=all';
const ISSUE_COMMENTS = 'GET /repos/o/r/issues/89/comments?per_page=100';
const PATCH_PULL = 'PATCH /repos/o/r/pulls/7';

/** Fixture client that also keeps every write, GraphQL mutations included. */
function recordingClient(routes) {
  const writes = [];
  const client = createFixtureClient(routes);
  const { request, graphql } = client;
  client.request = async (method, path, options) => {
    if (method !== 'GET') writes.push({ method, path, body: options?.body });
    return request(method, path, options);
  };
  client.graphql = async (query, variables) => {
    writes.push({ method: 'POST', path: '/graphql', body: variables });
    return graphql(query, variables);
  };
  return { client, writes };
}

const context = (client, used = config) => ({ client, repo: REPO, config: used, handoverTemplate });
const run = (client, mode, used) => release(context(client, used), { number: 89, mode, session: SESSION });
const decisionClient = (routes) => recordingClient({
  'GET /repos/o/r/issues/89': ok({ labels: [{ name: 'needs-decision' }] }), ...routes,
});
const SCRIPT = fileURLToPath(new URL('./release.mjs', import.meta.url));

function runScript(args, fixture = {}) {
  const stub = `
    const routes = ${JSON.stringify(fixture)};
    globalThis.fetch = async (input, init) => {
      const url = new URL(input);
      const route = routes[\`\${init.method} \${url.pathname}\${url.search}\`];
      if (!route) throw new Error(\`no fixture for \${init.method} \${url.pathname}\${url.search}\`);
      return new Response(JSON.stringify(route.data), { status: route.status });
    };`;
  return spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(stub)}`, SCRIPT, ...args], {
    env: { ...process.env, GH_TOKEN: 'test', GITHUB_ACTIONS: 'true', GITHUB_TOKEN: 'test', GITHUB_REPOSITORY: 'o/r' },
    encoding: 'utf8',
  });
}
const refusalWith = (exitCode, pattern) => (error) => error instanceof ReleaseRefusal
  && error.exitCode === exitCode && pattern.test(error.message);

test('decision label: a labelled issue releases as before, with one PATCH containing only body', async () => {
  const { client, writes } = decisionClient({ [PULLS]: ok([pull()]), [PATCH_PULL]: ok({}) });
  const result = await run(client, 'decision');
  assert.deepEqual(result, { ok: true, number: 89, mode: 'decision', changed: true });
  assert.equal(writes.length, 1);
  assert.deepEqual([writes[0].method, writes[0].path], ['PATCH', '/repos/o/r/pulls/7']);
  assert.deepEqual(Object.keys(writes[0].body), ['body']);
  const { body } = writes[0].body;
  assert.ok(hasMarker(body, 'released'));
  assert.ok(body.includes(STATE));
  assert.ok(body.trimEnd().endsWith(FOOTER));
});

test('decision label: matching is case-insensitive', async () => {
  const { client, writes } = decisionClient({
    [PULLS]: ok([pull({ body: prBody().replace('---', `${MARKER}\n\n---`) })]), 'GET /repos/o/r/issues/89': ok({ labels: [{ name: 'Needs-Decision' }] }),
  });
  assert.equal((await run(client, 'decision')).changed, false);
  assert.deepEqual(writes, []);
});

test('decision: a quoted marker does not suppress the real marker above the footer', async () => {
  const quoted = prBody().replace('Gotchas:     footer stays last', `Gotchas:     \`${MARKER}\``);
  const opener = prBody().replace(FOOTER, `## Review log\n- \`<!--\`\n\n${FOOTER}`);
  for (const original of [quoted, opener, `${prBody()}\n<!-- open`, `${prBody()}\n~~~`, `${quoted}\n<!-- closed -->`]) {
    const { client, writes } = decisionClient({ [PULLS]: ok([pull({ body: original })]), [PATCH_PULL]: ok({}) });
    await run(client, 'decision');
    const { body } = writes[0].body;
    assert.equal(hasMarkerLine(body, 'released'), true);
    assert.equal(body.split('\n').filter((line) => line === MARKER).length, 1);
    assert.equal(parseFooter(body)?.session, SESSION);
  }
});

test('decision: a ready PR is converted to draft first, then marked', async () => {
  const { client, writes } = decisionClient({
    [PULLS]: ok([pull({ draft: false })]), 'POST /graphql': ok({ data: {} }), [PATCH_PULL]: ok({}),
  });
  const result = await run(client, 'decision');
  assert.equal(result.changed, true);
  assert.deepEqual(writes.map((write) => write.path), ['/graphql', '/repos/o/r/pulls/7']);
  assert.deepEqual(writes[0].body, { id: 'PR_7' });
});

test('decision: a rerun changes nothing', async () => {
  const marked = prBody().replace('---', `${MARKER}\n\n---`);
  const { client, writes } = decisionClient({ [PULLS]: ok([pull({ body: marked })]) });
  assert.equal((await run(client, 'decision')).changed, false);
  assert.deepEqual(writes, []);
});

test('decision label: the wrong session still exits 3 before the issue read or any write, ready PR or not', async () => {
  for (const draft of [true, false]) {
    const { client, writes } = recordingClient({ [PULLS]: ok([pull({ draft, body: prBody('other-1') })]) });
    await assert.rejects(run(client, 'decision'), (error) => refusalWith(3, /other-1/)(error) && error.session === 'other-1');
    assert.deepEqual(writes, []);
  }
});

test('decision: refuses a closed PR with exit 1', async () => {
  const { client, writes } = recordingClient({ [PULLS]: ok([pull({ state: 'closed' })]) });
  await assert.rejects(run(client, 'decision'), refusalWith(1, /not open/));
  assert.deepEqual(writes, []);
});

test('decision label: an unlabelled issue is refused before any write', async () => {
  for (const draft of [true, false]) {
    const { client, writes } = decisionClient({
      [PULLS]: ok([pull({ draft })]),
      'GET /repos/o/r/issues/89': ok({ labels: [] }),
      'POST /graphql': ok({ data: {} }),
    });
    await assert.rejects(run(client, 'decision'), refusalWith(1,
      /issue #89 has no `needs-decision` label: explain the question in a comment on the issue, apply `needs-decision` to it, then rerun/));
    assert.deepEqual(writes, []);
  }
});

test('decision label: a label only on the PR does not satisfy the issue check', async () => {
  const { client, writes } = decisionClient({
    [PULLS]: ok([pull({ labels: [{ name: 'needs-decision' }] })]), 'GET /repos/o/r/issues/89': ok({ labels: [] }),
  });
  await assert.rejects(run(client, 'decision'), refusalWith(1, /apply `needs-decision` to it/));
  assert.deepEqual(writes, []);
});

test('merged: refuses an unmerged PR with exit 1', async () => {
  const { client, writes } = recordingClient({ [PULLS]: ok([pull()]) });
  await assert.rejects(run(client, 'merged'), refusalWith(1, /not merged/));
  assert.deepEqual(writes, []);
});

const featureIssue = ok({ number: 89, state: 'open', type: { name: 'Feature' } });

test('release --merged not-merged failures write matching JSON and stderr in --json mode', () => {
  const reason = 'PR #7 is not merged';
  for (const json of [true, false]) {
    const result = runScript(['89', '--merged', '--session', SESSION, ...(json ? ['--json'] : [])], { [PULLS]: ok([pull()]) });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr, `${reason}\n`);
    if (json) assert.deepEqual(JSON.parse(result.stdout), { ok: false, reason });
    else assert.equal(result.stdout, '');
  }
});

test('release --json keeps a multiline failure reason on one line', () => {
  const result = runScript(['89', '--decision', '--session', 'bad\nid', '--json']);
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), { ok: false, reason: 'invalid session id: bad' });
  assert.equal(result.stderr, 'invalid session id: bad\n');
});

test('merged: posts the handover from the template and ignores a marker from another author', async () => {
  const { client, writes } = recordingClient({
    [PULLS]: ok([mergedPull()]),
    'GET /repos/o/r/issues/89': featureIssue,
    [ISSUE_COMMENTS]: ok([{ user: { login: 'someone' }, body: '<!-- groundwork:handover -->' }]),
    'POST /repos/o/r/issues/89/comments': created,
  });
  const result = await run(client, 'merged');
  assert.deepEqual(result, { ok: true, number: 89, mode: 'merged', changed: true });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body.body, [
    'Handover: #89 merged in PR #7.',
    'Done: built release.mjs',
    'Follow-ups: spec 13 wording',
    'Gotchas: footer stays last',
    'Session: w89-a1',
    '<!-- groundwork:handover -->',
  ].join('\n'));
});

test('merged: a rerun posts no second handover', async () => {
  const { client, writes } = recordingClient({
    [PULLS]: ok([mergedPull()]),
    'GET /repos/o/r/issues/89': featureIssue,
    [ISSUE_COMMENTS]: ok([{ user: { login: AGENT }, body: 'Handover: #89\n<!-- groundwork:handover -->' }]),
  });
  assert.equal((await run(client, 'merged')).changed, false);
  assert.deepEqual(writes, []);
});

test('merged: refuses before any write when a State field is missing', async () => {
  const body = prBody().replace(/Gotchas:.*\n/, '');
  const { client, writes } = recordingClient({ [PULLS]: ok([mergedPull({ body })]) });
  await assert.rejects(run(client, 'merged'), /handover not filled: <gotchas>/);
  assert.deepEqual(writes, []);
});

const DECISION_URL = 'https://github.com/o/r/blob/abc123/docs/decisions/89-queue-shape.md';
const DECISION_LINE = `- 2026-11-21: Spike #89 decided in [docs/decisions/89-queue-shape.md](${DECISION_URL}) (PR #7).`;
const EPIC_BODY = '## Goal\ng\n\n## Decisions\n- 2026-11-01: earlier choice.\n\n## Open questions\nnone\n';
const epic = (body, overrides = {}) => ok({
  number: 74, type: { name: 'Epic' }, repository_url: 'https://api.github.com/repos/o/r', body, ...overrides,
});
const spikeRoutes = (parent, comments = [], ancestor = parent) => ({
  [PULLS]: ok([mergedPull()]),
  'GET /repos/o/r/issues/89': ok({ number: 89, state: 'open', type: { name: 'Spike' } }),
  'GET /repos/o/r/issues/89/parent': parent,
  'GET /repos/o/r/issues/74': ancestor,
  'GET /repos/o/r/pulls/7/files?per_page=100': ok([
    { filename: 'docs/decisions/890-other.md' }, { filename: 'docs/decisions/89-queue-shape.md' },
  ]),
  [ISSUE_COMMENTS]: ok(comments),
  'POST /repos/o/r/issues/89/comments': created,
  'PATCH /repos/o/r/issues/74': ok({}),
});
const epicWrite = (writes) => writes.find((write) => write.path === '/repos/o/r/issues/74');

test('merged spike: appends one dated line linking the file at the merge commit', async () => {
  const { client, writes } = recordingClient(spikeRoutes(epic(EPIC_BODY)));
  assert.equal((await run(client, 'merged')).changed, true);
  assert.equal(epicWrite(writes).body.body, EPIC_BODY.replace('choice.\n', `choice.\n${DECISION_LINE}\n`));
});

test('merged spike: keeps HTML comments and fences in Decisions', async () => {
  const decisions = '<!-- keep me -->\n- a.\n\n```\nfenced\n```';
  const { client, writes } = recordingClient(spikeRoutes(epic(`## Decisions\n${decisions}\n\n## Open questions\nnone\n`)));
  await run(client, 'merged');
  assert.ok(epicWrite(writes).body.body.includes(`${decisions}\n${DECISION_LINE}\n`));
});

test('merged spike: a rerun adds no second line and no second comment', async () => {
  const posted = [{ user: { login: AGENT }, body: '<!-- groundwork:handover -->' }];
  const { client, writes } = recordingClient(spikeRoutes(epic(EPIC_BODY.replace('choice.\n', `choice.\n${DECISION_LINE}\n`)), posted));
  assert.equal((await run(client, 'merged')).changed, false);
  assert.deepEqual(writes, []);
});

test('merged spike: refuses before posting when the decision file or parent repo is wrong', async () => {
  const noFile = spikeRoutes(epic(EPIC_BODY));
  noFile['GET /repos/o/r/pulls/7/files?per_page=100'] = ok([{ filename: 'README.md' }]);
  const standaloneNoFile = { ...noFile, 'GET /repos/o/r/issues/89/parent': notFound };
  const cases = [
    [noFile, refusalWith(1, /docs\/decisions\/89-<slug>\.md/)],
    [standaloneNoFile, refusalWith(1, /docs\/decisions\/89-<slug>\.md/)],
    [spikeRoutes(epic(EPIC_BODY, { repository_url: 'https://api.github.com/repos/x/y' })), (error) => error.name === 'GitHubError' && /not in o\/r/.test(error.message)],
  ];
  for (const [routes, matches] of cases) {
    const { client, writes } = recordingClient(routes);
    await assert.rejects(run(client, 'merged'), matches);
    assert.deepEqual(writes, []);
  }
});

const epicRoutes = ({ issue = {}, pull: overrides = {}, comments = [], parent = epic(EPIC_BODY) } = {}) => ({
  [PULLS]: ok([mergedPull({ base: { ref: 'epic/74' }, ...overrides })]),
  'GET /repos/o/r/issues/89': ok({ number: 89, state: 'open', type: { name: 'Feature' }, repository_url: 'https://api.github.com/repos/o/r', ...issue }),
  'GET /repos/o/r/issues/89/parent': parent,
  [ISSUE_COMMENTS]: ok(comments),
  'POST /repos/o/r/issues/89/comments': created,
  'PATCH /repos/o/r/issues/89': ok({}),
});

const childCases = [
  ['closes with the exact body before handover', {}, [], true, [['PATCH', '/repos/o/r/issues/89'], ['POST', '/repos/o/r/issues/89/comments']]],
  ['already closed after a failed handover posts only the handover', { issue: { state: 'closed', state_reason: 'not planned' } }, [], true, [['POST', '/repos/o/r/issues/89/comments']]],
  ['a rerun after success writes nothing', { issue: { state: 'closed' } }, [{ user: { login: AGENT }, body: '<!-- groundwork:handover -->' }], false, []],
  ['a typeless issue can close', { issue: { type: null, repository_url: 'HTTPS://API.GITHUB.COM/REPOS/O/R' } }, [], true, [['PATCH', '/repos/o/r/issues/89'], ['POST', '/repos/o/r/issues/89/comments']]],
];
for (const [name, options, comments, changed, expectedWrites] of childCases) {
  test(`merged epic child: ${name}`, async () => {
    const { client, writes } = recordingClient(epicRoutes({ ...options, comments }));
    assert.equal((await run(client, 'merged')).changed, changed);
    assert.deepEqual(writes.map((write) => [write.method, write.path]), expectedWrites);
    if (writes[0]?.method === 'PATCH') assert.deepEqual(writes[0].body, { state: 'closed', state_reason: 'completed' });
    assert.equal(epicWrite(writes), undefined);
  });
}

const epicRefusals = [
  ['another Epic base', { pull: { base: { ref: 'epic/75' } } }, /PR #7 base epic\/75 does not match expected epic\/74; nothing was changed; check the parent link of #89 and which branch PR #7 was merged into, then ask the owner if both are right/],
  ['no Epic ancestor', { parent: notFound }, /PR #7 base epic\/74 does not match expected main; nothing was changed; check the parent link of #89 and which branch PR #7 was merged into, then ask the owner if both are right/],
  ['a foreign head repository', { pull: { head: { ref: 'issue/89', repo: { full_name: 'x/y' } } } }, /PR #7 head repository x\/y is not o\/r; nothing was changed; only a PR from issue\/89 in this repository can close #89/],
  ['a null head repository', { pull: { head: { ref: 'issue/89', repo: null } } }, /PR #7 head repository none is not o\/r; nothing was changed; only a PR from issue\/89 in this repository can close #89/],
  ['an Epic issue', { issue: { type: { name: 'Epic' } } }, /issue #89 is an Epic/],
  ['a missing issue type', { issue: { type: undefined } }, /issue #89 type could not be read/],
  ['a mismatched issue number', { issue: { number: 90 } }, /issue read for #89 returned #90/],
  ['a reopened issue with a handover', { comments: [{ user: { login: AGENT }, body: '<!-- groundwork:handover -->' }] }, /issue #89 was reopened; nothing was changed; finish any remaining work, close it by hand, then rerun/],
  ['a reopened issue without a handover', { issue: { state_reason: 'reopened' } }, /issue #89 was reopened; nothing was changed; finish any remaining work, close it by hand, then rerun/],
  ['a foreign issue repository', { issue: { repository_url: 'https://api.github.com/repos/x/y' } }, /issue #89 repository .* is not o\/r; nothing was changed/],
  ['a missing issue repository', { issue: { repository_url: undefined } }, /issue #89 repository none is not o\/r; nothing was changed/],
  ['an invalid issue state', { issue: { state: 'reopened' } }, /issue #89 state reopened is neither open nor closed; nothing was changed/],
];
for (const [name, options, pattern] of epicRefusals) {
  test(`merged epic child: refuses ${name} before any write`, async () => {
    const { client, writes } = recordingClient(epicRoutes(options));
    await assert.rejects(run(client, 'merged'), refusalWith(1, pattern));
    assert.deepEqual(writes, []);
  });
}

for (const [name, pulls] of [...['open', 'closed'].map((state) => [`older merged plus newer ${state} unmerged`, [mergedPull(), pull({ state, merged_at: null, created_at: '2026-11-22T09:00:00Z' })]]), ['older open plus newer merged', [pull({ created_at: '2026-11-20T08:00:00Z' }), mergedPull({ created_at: '2026-11-22T09:00:00Z' })]]]) {
  test(`merged: refuses ${name} PRs before any write`, async () => {
    const routes = epicRoutes();
    routes[PULLS] = ok(pulls);
    const { client, writes } = recordingClient(routes);
    await assert.rejects(run(client, 'merged'), refusalWith(1, /PR #7 is not merged/));
    assert.deepEqual(writes, []);
  });
}

test('merged epic child: failed parent and comments reads happen before any write', async () => {
  const failure = { status: 500, data: { message: 'read failed' }, headers: {} };
  const failedComments = epicRoutes();
  failedComments[ISSUE_COMMENTS] = failure;
  for (const routes of [epicRoutes({ parent: failure }), failedComments]) {
    const { client, writes } = recordingClient(routes);
    await assert.rejects(run(client, 'merged'));
    assert.deepEqual(writes, []);
  }
});

test('merged epic close: deriveStatus makes a dependent issue ready', () => {
  const facts = (state) => ({
    state: 'open', type: 'Feature', validLabels: [], ancestors: [{ number: 1, type: 'Epic', validLabels: ['accepted'] }],
    blockedBy: [{ number: 89, state }], branch: { exists: false }, pr: null,
  });
  const options = { config: { legacyEpics: [1] }, now: '2026-11-21T09:00:00Z' };
  assert.equal(deriveStatus(facts('open'), options).status, 'blocked');
  assert.equal(deriveStatus(facts('closed'), options).status, 'ready');
});

test('merged spike: depth 3 resolves the Epic through a Feature group', async () => {
  const featureParent = ok({ number: 60, type: { name: 'Feature' }, repository_url: 'https://api.github.com/repos/o/r' });
  const routes = spikeRoutes(featureParent, [], epic(EPIC_BODY));
  routes['GET /repos/o/r/issues/60/parent'] = epic(EPIC_BODY);
  const { client, writes } = recordingClient(routes);
  assert.equal((await run(client, 'merged')).changed, true);
  assert.ok(epicWrite(writes).body.body.includes(DECISION_LINE));
});

test('merged spike: standalone posts handover without an Epic decision line', async () => {
  const { client, writes } = recordingClient(spikeRoutes(notFound));
  assert.equal((await run(client, 'merged')).changed, true);
  assert.deepEqual([writes.map((write) => write.path), epicWrite(writes)], [['/repos/o/r/issues/89/comments'], undefined]);
});

test('merged spike: an unreadable ancestor is refused before any write', async () => {
  const featureParent = ok({ number: 60, type: { name: 'Feature' }, repository_url: 'https://api.github.com/repos/o/r' });
  const routes = spikeRoutes(featureParent);
  routes['GET /repos/o/r/issues/60/parent'] = { status: 500, data: { message: 'ancestor read failed' }, headers: {} };
  const { client, writes } = recordingClient(routes);
  await assert.rejects(run(client, 'merged'), /GET \/repos\/o\/r\/issues\/60\/parent: 500 ancestor read failed/);
  assert.deepEqual(writes, []);
});

const EPIC_PULLS = 'GET /repos/o/r/pulls?head=o%3Aepic%2F89&per_page=100&state=all';
const landing = (overrides = {}) => mergedPull({ number: 70, head: { ref: 'epic/89', repo: { full_name: 'o/r' } }, body: 'Epic: #89', ...overrides });
const landingRoutes = ({ pull = landing(), issue = {}, comments = [] } = {}) => ({
  [PULLS]: ok([]), [EPIC_PULLS]: ok([pull].flat().filter(Boolean)),
  'GET /repos/o/r/issues/89': ok({ number: 89, state: 'open', type: { name: 'Epic' }, repository_url: 'https://api.github.com/repos/o/r', ...issue }),
  [ISSUE_COMMENTS]: ok(comments), 'POST /repos/o/r/issues/89/comments': created,
});

test('merged epic landing posts once without closing it, and a closed Epic leaves its children proposed', async () => {
  for (const state of ['open', 'closed']) {
    const { client, writes } = recordingClient(landingRoutes({ issue: { state } }));
    assert.equal((await run(client, 'merged')).changed, true);
    assert.deepEqual(writes.map(({ method, path }) => [method, path]), [['POST', '/repos/o/r/issues/89/comments']]);
    const text = writes[0].body.body;
    assert.match(text, /Done: landed as squash abc123 on main/); assert.match(text, /Gotchas: none/);
    assert.match(text, state === 'open' ? /owner posts or checks the acceptance comment and closes the Epic as completed/ : /Epic is already closed/);
    const child = { state: 'open', type: 'Feature', validLabels: [], ancestors: [{ number: 1, type: 'Epic', state, validLabels: ['accepted'] }], blockedBy: [], branch: { exists: false }, pr: null };
    const dependent = { ...child, blockedBy: [{ number: 51, state: 'open' }] };
    const options = { config: { legacyEpics: [1] }, now: '2026-11-21T09:00:00Z' };
    assert.equal(deriveStatus(child, options).status, state === 'open' ? 'ready' : 'proposed'); assert.equal(deriveStatus(dependent, options).status, state === 'open' ? 'blocked' : 'proposed');
  }
});

test('merged epic landing selects a merged main PR over later closed and wrong-base PRs', async () => {
  const closed = landing({ number: 71, created_at: '2026-11-22T09:00:00Z', merged_at: null });
  const wrongBase = landing({ number: 72, created_at: '2026-11-23T09:00:00Z', base: { ref: 'other' } });
  for (const pull of [[landing(), closed], [landing(), wrongBase]]) {
    const { client, writes } = recordingClient(landingRoutes({ pull }));
    assert.equal((await run(client, 'merged')).changed, true);
    assert.match(writes[0].body.body, /Handover: #89 merged in PR #70/);
  }
});

test('merged epic landing rerun posts nothing', async () => {
  const comments = [{ user: { login: AGENT }, body: '<!-- groundwork:handover -->' }];
  const { client, writes } = recordingClient(landingRoutes({ comments }));
  assert.equal((await run(client, 'merged')).changed, false); assert.deepEqual(writes, []);
});

for (const [name, pull, issue, pattern] of [
  ['open', landing({ state: 'open', merged_at: null }), {}, /open; merge epic\/89 to main.*rerun/],
  ['open before a newer merged PR', [landing({ number: 71, state: 'open', merged_at: null, created_at: '2026-11-19T09:00:00Z' }), landing()], {}, /PR #71 is open.*rerun/],
  ['closed unmerged', landing({ merged_at: null }), {}, /closed unmerged.*reopen and merge.*rerun/],
  ['missing PR', null, {}, /no landing pull request.*merge epic\/89 to main.*rerun/],
  ['foreign head', landing({ head: { ref: 'epic/89', repo: { full_name: 'x/y' } } }), {}, /head repository x\/y.*nothing was changed.*can release #89/],
  ['foreign issue', landing(), { repository_url: 'https://api.github.com/repos/x/y' }, /issue #89 repository.*nothing was changed/],
  ['non-Epic without a PR', null, { type: { name: 'Feature' } }, /no pull request for issue\/89/],
]) {
  test(`merged epic landing refuses ${name} before writes`, async () => {
    const { client, writes } = recordingClient(landingRoutes({ pull, issue }));
    await assert.rejects(run(client, 'merged'), refusalWith(1, pattern)); assert.deepEqual(writes, []);
  });
}

test('release workflow and settings keep child merges inert and permissions narrow', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/release-please.yml', import.meta.url), 'utf8');
  assert.match(workflow, /pull_request:\s+types: \[closed\]\s+branches: \[main\]/);
  assert.match(workflow, /github\.event\.pull_request\.merged &&\s+github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(workflow, /permissions:\s+contents: read\s+jobs:/);
  const dispatch = workflow.split('dispatch-on-main:')[1].split('release-please:')[0];
  assert.match(dispatch, /permissions:\s+actions: write/); assert.doesNotMatch(dispatch, /contents: write/);
  const release = workflow.split('  release-please:')[1];
  assert.match(release, /permissions:\s+contents: read/); assert.match(release, /github\.event_name == 'workflow_dispatch'/);
  assert.doesNotMatch(workflow.replace('permission-contents: write', ''), /contents: write/);
  const settings = JSON.parse(await readFile(new URL('../../.github/groundwork/settings.json', import.meta.url), 'utf8'));
  assert.equal(settings.repository.squash_merge_commit_title, 'PR_TITLE'); assert.equal(settings.repository.squash_merge_commit_message, 'BLANK');
  const tags = JSON.parse(await readFile(new URL('../../.github/groundwork/rulesets/release-tag-creation.json', import.meta.url), 'utf8'));
  assert.deepEqual(tags.bypass_actors, [{ actor_type: 'Integration', actor_id: '{{app-id:release}}', bypass_mode: 'always' }]);
});

test('parseArguments: one mode, a valid session, a positive issue number', () => {
  assert.deepEqual(parseArguments(['89', '--decision', '--session', 'a.b-1', '--json'], {}), {
    number: 89, mode: 'decision', session: 'a.b-1', json: true,
  });
  assert.equal(parseArguments(['89', '--merged'], { GROUNDWORK_SESSION: 's1' }).session, 's1');
  assert.throws(() => parseArguments(['89', '--decision'], {}), /session id required/);
});

test('parseArguments: rejects an unknown flag and a --session value that is a flag', () => {
  assert.throws(() => parseArguments(['89', '--decision', '--force', '--session', 's'], {}), /unknown flag --force/);
  assert.throws(() => parseArguments(['89', '--decision', '--session', '--json'], {}), /--session needs a value/);
  assert.throws(() => parseArguments(['89', '--decision', '--session'], {}), /--session needs a value/);
});

test('decision: an unreadable footer exits 1 with its repair before the issue read or any write', async () => {
  const { client, writes } = recordingClient({ [PULLS]: ok([pull({ body: `${prBody()}\n${FOOTER}\n` })]) });
  await assert.rejects(run(client, 'decision'), (error) => refusalWith(1, /2 visible Agent footers.*gh pr edit 7/)(error) && error.session === undefined);
  assert.deepEqual(writes, []);
});

test('decision: the PR of a fork is ignored, also beside a PR of this repository', async () => {
  for (const repo of [{ full_name: 'o/fork' }, null]) {
    const fork = pull({ number: 8, created_at: '2026-11-22T09:00:00Z', head: { ref: 'issue/89', repo } });
    const alone = decisionClient({ [PULLS]: ok([fork]) });
    await assert.rejects(run(alone.client, 'decision'), refusalWith(1, /^no pull request for issue\/89$/));
    assert.deepEqual(alone.writes, []);
    const beside = decisionClient({ [PULLS]: ok([fork, pull()]), [PATCH_PULL]: ok({}) });
    await run(beside.client, 'decision');
    assert.deepEqual(beside.writes.map((write) => write.path), ['/repos/o/r/pulls/7']);
  }
});

test('merged: a PR of a fork into main is refused, and a newer one does not win over this repository', async () => {
  const fork = mergedPull({ number: 8, created_at: '2026-11-22T09:00:00Z', head: { ref: 'issue/89', repo: { full_name: 'o/fork' } } });
  const alone = recordingClient({ [PULLS]: ok([fork]), 'GET /repos/o/r/issues/89': featureIssue });
  await assert.rejects(run(alone.client, 'merged'), refusalWith(1, /PR #8 head repository o\/fork is not o\/r; nothing was changed/));
  assert.deepEqual(alone.writes, []);
  const beside = recordingClient({
    [PULLS]: ok([fork, mergedPull()]), 'GET /repos/o/r/issues/89': ok({ number: 89, type: { name: 'Feature' } }),
    [ISSUE_COMMENTS]: ok([]), 'POST /repos/o/r/issues/89/comments': created,
  });
  await run(beside.client, 'merged');
  assert.match(beside.writes[0].body.body, /#7\b/);
});

test('merged: a fork issue PR yields to an Epic landing but is refused for a task', async () => {
  const fork = pull({ number: 8, head: { ref: 'issue/89', repo: { full_name: 'o/fork' } } });
  const { client, writes } = recordingClient({ ...landingRoutes(), [PULLS]: ok([fork]) });
  assert.equal((await run(client, 'merged')).changed, true);
  assert.match(writes[0].body.body, /PR #70/);
  const task = recordingClient({ [PULLS]: ok([fork]), 'GET /repos/o/r/issues/89': featureIssue });
  await assert.rejects(run(task.client, 'merged'), refusalWith(1, /PR #8 head repository o\/fork is not o\/r/));
  assert.deepEqual(task.writes, []);
});

const TYPE_LABELS = Object.fromEntries(['Epic', 'Feature', 'Bug', 'Chore', 'Spike'].map((type) => [`type:${type.toLowerCase()}`, type]));
const labelConfig = { ...config, issueTypeLabels: TYPE_LABELS };
const native = (name) => ({ type: { name } });
const marked = (name) => ({ type: null, labels: [{ name: `type:${name.toLowerCase()}` }] });
const TWO_LABELS = { type: null, labels: [{ name: 'type:epic' }, { name: 'type:spike' }] };
// [config, form of the issue, form of its parent]; the first is the behaviour before label types.
const FORMS = [[config, native, native], [labelConfig, native, native], [labelConfig, marked, marked],
  [labelConfig, native, marked], [labelConfig, marked, native]];
const spikeOf = (issue, parentIssue) => ({ ...spikeRoutes(parentIssue), 'GET /repos/o/r/issues/89': ok({ number: 89, state: 'open', ...issue }) });

const EQUIVALENTS = [
  ['a child close and handover', (of, parentOf) => epicRoutes({ issue: of('Feature'), parent: epic(EPIC_BODY, parentOf('Epic')) }), ['PATCH', 'POST']],
  ['a Spike decision', (of, parentOf) => spikeOf(of('Spike'), epic(EPIC_BODY, parentOf('Epic'))), ['POST', 'PATCH']],
  ['an Epic landing', (of) => landingRoutes({ issue: of('Epic') }), ['POST']],
  ['an Epic landing beside a fork PR', (of) => ({ ...landingRoutes({ issue: of('Epic') }), [PULLS]: ok([pull({ head: { ref: 'issue/89', repo: { full_name: 'o/fork' } } })]) }), ['POST']],
  ['a non-Epic parent', (of, parentOf) => ({ ...epicRoutes({ issue: of('Feature'), parent: epic(EPIC_BODY, parentOf('Feature')) }), 'GET /repos/o/r/issues/74/parent': notFound }), /does not match expected main/],
  ['closing an Epic', (of, parentOf) => epicRoutes({ issue: of('Epic'), parent: epic(EPIC_BODY, parentOf('Epic')) }), /issue #89 is an Epic/],
  ['a non-Epic without a PR', (of) => landingRoutes({ pull: null, issue: of('Feature') }), /no pull request for issue\/89/],
];
for (const [name, routesFor, expected] of EQUIVALENTS) {
  test(`#413 AC3: label-marked types release like native ones for ${name}`, async () => {
    const runs = [];
    for (const [used, of, parentOf] of FORMS) {
      const { client, writes } = recordingClient(routesFor(of, parentOf));
      const outcome = await run(client, 'merged', used).catch((error) => [error.name, error.message]);
      runs.push({ outcome, writes });
    }
    for (const other of runs.slice(1)) assert.deepEqual(other, runs[0]);
    const { outcome, writes } = runs[0];
    if (Array.isArray(expected)) return assert.deepEqual([outcome.changed, writes.map((write) => write.method)], [true, expected]);
    assert.match(outcome[1], expected);
    assert.deepEqual([outcome[0], writes], ['ReleaseRefusal', []]);
  });
}

for (const [name, routes] of [
  ['the issue of a child', epicRoutes({ issue: TWO_LABELS })],
  ['the parent of a child', epicRoutes({ issue: marked('Feature'), parent: epic(EPIC_BODY, TWO_LABELS) })],
  ['the issue of a merge to main', spikeOf(TWO_LABELS, notFound)],
  ['the parent of a Spike', spikeOf(marked('Spike'), epic(EPIC_BODY, TWO_LABELS))],
  ['a landing', landingRoutes({ issue: TWO_LABELS })],
  ['a native type outside the five', epicRoutes({ issue: native('Initiative') })],
]) {
  test(`#413 AC3: a type conflict on ${name} is refused before any write`, async () => {
    const { client, writes } = recordingClient(routes);
    await assert.rejects(run(client, 'merged', labelConfig), (error) => error instanceof IssueTypeError && error.exitCode === undefined);
    assert.deepEqual(writes, []);
  });
}
