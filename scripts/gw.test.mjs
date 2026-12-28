import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFixtureClient } from './lib/github.mjs';
import { loadConfig } from './lib/config.mjs';
import { checkIssue, claimCommand, main, processOptions } from './gw.mjs';
import { FLAG, fixture, issue, repoRef } from './human/fixtures/status-world.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TEMP = await mkdtemp(path.join(os.tmpdir(), 'gw-start-'));
const ISSUE_URL = 'https://github.com/o/r/issues/42';
const NOW = new Date('2026-01-01T12:00:00Z');
const config = await loadConfig({ root: path.join(ROOT, 'scripts/lib/fixtures/config-root') });
const repo = { owner: 'o', repo: 'r' };
const BASE = '/repos/o/r';
const CLAIM_5 = 'node scripts/agent/token.mjs exec -- node scripts/agent/claim.mjs 5 --session SESSION_ID --agent MODEL/HARNESS';
const BASELINE_5 = '{"schemaVersion":1,"adoptedAt":"2026-02-01T00:00:00Z","issues":[{"number":5}]}';
let sequence = 0;
after(() => rm(TEMP, { recursive: true, force: true }));

function body(type, criterion = 'The command exits 0 and prints "created #1"') {
  if (type === 'Spike') return ['Question', 'Serves', 'Timebox', 'Output'].map((name) => `## ${name}\n${name === 'Serves' ? '' : 'x'}\n`).join('\n');
  const headings = ['Outcome', 'Serves', 'Scope', 'Touches', 'Acceptance criteria', 'Verification plan', 'Risk', 'Context'];
  const task = headings.map((name) => {
    const content = { Serves: '', 'Acceptance criteria': `- [ ] AC1 ${criterion}` }[name] ?? 'x';
    return `## ${name}\n${content}\n`;
  }).join('\n');
  return type === 'Bug' ? `${task}\n## Reproduction\nx\n\n## Expected vs actual\nx\n` : task;
}

async function bodyFile(type = 'Feature', criterion, prefix = '') {
  const file = path.join(TEMP, `body-${sequence++}.md`);
  await writeFile(file, `${prefix}${body(type, criterion)}`);
  return file;
}

async function invoke(argv, result = { code: 0, stdout: `${ISSUE_URL}\n`, stderr: '' }, extra = {}) {
  const calls = [];
  const stdout = [];
  const stderr = [];
  const code = await main({ argv, root: ROOT, stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text),
    runWrapped: async (args) => { calls.push(args); return result; }, ...extra });
  return { code, calls, out: stdout.join(''), err: stderr.join('') };
}

const createArgv = (file) => ['start', '--type', 'Feature', '--size', 'S', '--title', 'Add example', '--body-file', file];

test('start creates through the wrapper and prints the claim command', async () => {
  const file = await bodyFile();
  const result = await invoke(createArgv(file));
  assert.equal(result.code, 0);
  assert.deepEqual(result.calls, [[path.join(ROOT, 'scripts/agent/token.mjs'), 'exec', '--', 'gh', 'issue', 'create',
    '--title', 'Add example', '--type', 'Feature', '--label', 'size:S', '--body-file', file]]);
  assert.equal(result.out, `created #42 ${ISSUE_URL}\n${claimCommand(42)}\n`);
});

test('create accepts all four standalone types and allowed Conventional titles', async () => {
  const cases = [['Feature', 'feat(cli): x'], ['Bug', 'Add example'], ['Chore', 'Add example'], ['Spike', 'docs(spike): x'], ['Feature', 'feat!: x']];
  for (const [type, title] of cases) {
    const argv = createArgv(await bodyFile(type));
    argv[2] = type;
    argv[6] = title;
    const result = await invoke(argv);
    assert.equal(result.code, 0, result.err);
    assert.ok(result.calls[0].includes(type));
  }
});

test('create validation refuses bad input without a runner call', async () => {
  const valid = await bodyFile();
  const missingSection = await bodyFile();
  await writeFile(missingSection, body('Feature').replace('## Scope', '## Removed'));
  const wrongSpike = createArgv(await bodyFile('Spike')).with(2, 'Spike').with(6, 'docs: x');
  const cases = [
    createArgv(valid).with(2, 'Epic').with(6, 'feat: x'), createArgv(valid).with(4, 'L'), createArgv(valid).with(6, ''),
    createArgv(path.join(TEMP, 'absent.md')), createArgv(missingSection), createArgv(valid).with(6, 'fix: wrong'),
    wrongSpike, createArgv(await bodyFile('Feature', undefined, '\uFEFF')), ['start', '--type'],
  ];
  for (const argv of cases) {
    const result = await invoke(argv);
    assert.equal(result.code, 1);
    assert.equal(result.calls.length, 0);
  }
  assert.match((await invoke(cases[1])).err, /split first/);
  assert.doesNotMatch((await invoke(cases[0])).err, /expected undefined/);
  assert.match((await invoke(cases.at(-1))).err, /^[^\n]+ usage: gw\.mjs start[^\n]+\n$/);
  assert.equal((await invoke(cases.at(-2))).err, 'body file starts with a byte order mark; save it as UTF-8 without BOM\n');
});

test('observable criteria refuse only clear vague or placeholder text', async () => {
  for (const criterion of ['', 'works correctly', 'works correctly\n\nSee the context section.', '<observable>']) {
    const result = await invoke(createArgv(await bodyFile('Feature', criterion)));
    assert.equal(result.code, 1);
    assert.equal(result.calls.length, 0);
    assert.match(result.err, /AC1 is not observable.*rewrite it like/);
  }
  for (const criterion of ['"created #1" works correctly', 'A bell rings after the third retry', "The output looks right:\n\n```text\nexample\n```"]) {
    const result = await invoke(createArgv(await bodyFile('Feature', criterion)));
    assert.equal(result.code, 0, result.err);
  }
});

test('create failures redact secrets and name an existing or possible issue', async () => {
  const file = await bodyFile();
  const before = await readFile(file, 'utf8');
  const result = await invoke(createArgv(file), { code: 1, stdout: '', stderr: 'bad ghp_secret.with-dash\nsecond line\n' }, { env: { GH_TOKEN: 'ambient-secret' } });
  assert.equal(result.code, 1);
  assert.equal(result.err.split('\n').filter((line) => line.startsWith('create failed:')).length, 1);
  assert.match(result.err, /bad \[redacted\]/);
  assert.ok(!result.err.includes('ghp_secret'));
  assert.equal(await readFile(file, 'utf8'), before);
  const existing = await invoke(createArgv(await bodyFile()), { code: 1, stdout: `${ISSUE_URL}\n`, stderr: 'late failure\n' });
  assert.match(existing.err, /issue #42 exists; continue with node scripts\/gw\.mjs start --issue 42/);
  const missing = await invoke(createArgv(await bodyFile()), { code: 0, stdout: '', stderr: '' });
  assert.match(missing.err, /no issue URL came back; check the issue list before running again/);
  const timeout = await invoke(createArgv(await bodyFile()), { code: 1, stdout: '', stderr: 'request timed out\n' });
  assert.match(timeout.err, /request timed out; check the issue list before running again/);
});

test('missing identity prints the draft and wrapper setup without leaking GH_TOKEN', async () => {
  const file = await bodyFile();
  const before = await readFile(file, 'utf8');
  const env = { ...process.env, GH_TOKEN: 'fake-token' };
  for (const name of ['GROUNDWORK_AGENT_CLIENT_ID', 'GROUNDWORK_AGENT_KEY_FILE', 'APPDATA', 'GITHUB_TOKEN']) delete env[name];
  const result = await invoke(createArgv(file), undefined, { env, runWrapped: undefined });
  assert.notEqual(result.code, 0);
  assert.match(result.err, /validated draft:/);
  assert.match(result.err, /token: set GROUNDWORK_AGENT_CLIENT_ID to the App client ID/);
  assert.match(result.err, /docs\/setup\.md/);
  assert.ok(!result.err.includes('fake-token'));
  assert.equal(await readFile(file, 'utf8'), before);
  const failure = { code: 1, stdout: '', stderr: 'token: cannot read the App private key; check the path\n' };
  for (const argv of [createArgv(file), ['start', '--issue', '5']]) {
    const failed = await invoke(argv, failure);
    assert.equal(/token: cannot read.*docs\/setup\.md/.test(failed.err) && !failed.err.includes('check the issue list before running again'), true);
  }
});

function issueRoutes(spec = {}) {
  const number = 5;
  const own = `${BASE}/issues/${number}`;
  const ref = spec.claimed ? { object: { sha: 'claim-sha' } } : null;
  return {
    [`GET ${own}`]: { status: 200, data: { number, title: 'Add example', type: { name: spec.type ?? 'Feature' },
      state: spec.closed ? 'closed' : 'open', user: { login: spec.untrusted ? 'stranger' : 'wianvdm' }, body: body('Feature'),
      labels: [{ name: 'size:S' }], repository_url: spec.external ? 'https://api.github.com/repos/other/r' : `https://api.github.com${BASE}`,
      pull_request: spec.pr ? { url: 'pr' } : undefined, sub_issues_summary: { total: 0 } } },
    [`GET ${own}/timeline?per_page=100`]: { status: 200, data: [] },
    [`GET ${own}/parent`]: { status: 404, data: {} },
    [`GET ${own}/dependencies/blocked_by?per_page=100`]: { status: 200, data: spec.blocked ? [{ number: 9, state: 'open' }] : [] },
    [`GET ${BASE}/git/ref/heads/issue/${number}`]: { status: ref ? 200 : 404, data: ref ?? {} },
    [`GET ${own}/comments?per_page=100`]: { status: 200, data: [] },
    [`GET ${BASE}/pulls?head=o%3Aissue%2F5&per_page=100&state=all`]: { status: 200, data: [] },
    [`GET ${BASE}/contents/.github%2Fgroundwork%2Fadoption.json`]: spec.baselined
      ? { status: 200, data: { encoding: 'base64', content: Buffer.from(BASELINE_5).toString('base64') } }
      : { status: 404, data: {} },
    ...(ref ? { [`GET ${BASE}/git/commits/claim-sha`]: { status: 200, data: { message: 'chore(claim): #5 [session s]', committer: { date: NOW } } } } : {}),
  };
}

test('reuse fixture checks are read-only and eligible prints the exact claim command', async () => {
  const cases = [{}, { closed: true }, { untrusted: true }, { external: true }, { blocked: true }, { claimed: true }, { pr: true },
    { type: 'Chore', expectedType: 'Feature' }];
  for (const spec of cases) {
    const calls = [];
    const client = createFixtureClient(issueRoutes(spec), { onCall: (call) => calls.push(call) });
    const reason = await checkIssue({ client, repo, config, number: 5, type: spec.expectedType, now: NOW });
    assert.equal(reason === null, Object.keys(spec).length === 0, reason);
    assert.ok(calls.every((call) => call.method === 'GET'));
    assert.match(reason ?? '', spec.expectedType ? /not Feature/ : /; .+|^$/);
  }
  const result = await invoke(['check-issue', '--issue', '5'], undefined, { client: createFixtureClient(issueRoutes()), repo, config, now: NOW });
  assert.equal(result.code, 0);
  assert.equal(result.out, `${CLAIM_5}\n`);
});

test('start create and reuse use the expected child commands and environment', async () => {
  const env = { GH_REPO: 'other/repo', GH_TOKEN: 'token' };
  const options = processOptions({ root: ROOT, env });
  assert.deepEqual([options.cwd, options.env.GH_REPO, env.GH_REPO], [ROOT, undefined, 'other/repo']);
  const result = await invoke(['start', '--issue', '5', '--type', 'Feature'], { code: 0, stdout: `${claimCommand(5)}\n`, stderr: '' });
  assert.deepEqual(result.calls[0].slice(0, 4), [path.join(ROOT, 'scripts/agent/token.mjs'), 'exec', '--', process.execPath]);
  assert.deepEqual(result.calls[0].slice(-5), ['check-issue', '--issue', '5', '--type', 'Feature']);
  assert.equal(result.out, `${claimCommand(5)}\n`);
});

test('#413: check-issue compares --type with a label-mapped type and refuses a conflict', async () => {
  const used = { ...config, issueTypeLabels: { 'type:feature': 'Feature', 'type:chore': 'Chore' } };
  const routes = issueRoutes();
  const check = (type, ...names) => {
    Object.assign(routes[`GET ${BASE}/issues/5`].data, { type: null, labels: ['size:S', ...names].map((name) => ({ name })) });
    return checkIssue({ client: createFixtureClient(routes), repo, config: used, number: 5, type, now: NOW });
  };
  assert.equal(await check('Feature', 'type:feature'), null);
  assert.match(await check('Feature', 'type:chore'), /^#5 is Chore, not Feature; /);
  assert.match(await check(undefined, 'type:feature', 'type:chore'), /^#5: issue #5 has type labels type:feature, type:chore; /);
});

const listLocalBranches = async () => [{ name: 'issue/7', committedAt: '2026-01-01T10:00:00Z' }];

test('#403: status reads directly with the wrapper token, redacts tokens and exits 1 when GitHub fails', async () => {
  const context = (client) => ({ env: { GH_TOKEN: 'secret-value' }, client, repo: repoRef, config, now: NOW, listLocalBranches });
  const healthy = await invoke(['status'], undefined, context(fixture({ issues: [issue(20, { title: 'leak ghs_abc123', labels: [FLAG] })] }).client));
  assert.deepEqual([healthy.code, healthy.calls.length], [0, 0]);
  assert.match(healthy.out, /^Waiting on the owner \(1\)\n[\s\S]*#20 leak \[redacted\]\n/);
  const failed = await invoke(['status', '--json'], undefined, context(createFixtureClient({})));
  const report = JSON.parse(failed.out);
  assert.deepEqual([failed.code, report.ok, report.local[0].branch], [1, false, 'issue/7']);
});

test('#403: status runs itself once through the wrapper and reports an outage when that prints nothing', async () => {
  const context = { env: {}, now: NOW, listLocalBranches };
  const passed = await invoke(['status', '--json'], { code: 1, stdout: 'report ghs_abc123\n', stderr: '' }, context);
  const command = [process.execPath, path.join(ROOT, 'scripts/gw.mjs'), 'status', '--json'];
  const wrapped = [path.join(ROOT, 'scripts/agent/token.mjs'), 'exec', '--', ...command];
  assert.deepEqual([passed.code, passed.out, passed.calls], [1, 'report [redacted]\n', [wrapped]]);
  const outage = await invoke(['status'], { code: 1, stdout: '', stderr: 'token: no key ghs_abc123\nmore\n' }, context);
  assert.match(outage.out, /^Notices\n  github-unreachable: token: no key \[redacted\]; see docs\/setup\.md\n[\s\S]*issue\/7; last commit 2h ago/);
  const refused = await invoke(['status', '--yaml'], undefined, context);
  assert.deepEqual([outage.code, refused.code, refused.calls.length, refused.err], [1, 1, 0, 'usage: gw.mjs status [--json]\n']);
});

test('#414 AC7: check-issue names the pick-up step for a baselined issue, before it resolves its type', async () => {
  const used = { ...config, issueTypeLabels: { 'type:feature': 'Feature' } };
  const client = createFixtureClient(issueRoutes({ baselined: true, type: 'Task' }));
  assert.match(await checkIssue({ client, repo, config: used, number: 5, type: 'Feature', now: NOW }), /^#5 is in the adoption baseline.*pick-up --issue 5/);
});

test('#566 AC3: gw pick-up wraps itself without a token and previews with one, with the criteria check of gw', async () => {
  const wrapped = await invoke(['pick-up', '--issue', '5'], { code: 0, stdout: 'preview\n', stderr: '' }, { env: {} });
  assert.deepEqual([wrapped.code, wrapped.out, wrapped.calls[0].slice(1, 3), wrapped.calls[0].slice(-3)], [0, 'preview\n', ['exec', '--'], ['pick-up', '--issue', '5']]);
  const routes = issueRoutes({ baselined: true });
  routes[`GET ${BASE}/issues/5`].data.body = 'old text';
  const argv = ['pick-up', '--issue', '5', '--sections', await bodyFile('Feature', 'works correctly')];
  const inside = await invoke(argv, undefined, { env: { GH_TOKEN: 'a-test-token' }, client: createFixtureClient(routes), repo, config });
  assert.deepEqual([inside.code, inside.calls], [0, []], inside.err);
  assert.match(inside.out, /AC1 is not observable/);
  for (const argv of [['pick-up'], ['pick-up', '--issue', 'x'], ['pick-up', '--issue', '5', '--write'], ['pick-up', '--issue', '5', '--size', 'L']]) {
    const refused = await invoke(argv, undefined, { env: {} });
    assert.deepEqual([refused.code, refused.calls], [1, []], argv.join(' '));
  }
});

test('#552 AC6: install refuses in a project, which has no installer', async () => {
  const project = await invoke(['install', 'o/r', '--clone', 'x', '--issue', '5'], undefined, { root: TEMP, env: {} });
  assert.deepEqual([project.code, project.calls.length], [1, 0]);
  assert.match(project.err, /^install runs from a groundwork checkout.*not from a project.*\n$/);
});

test('#604: on refuses in a project, which has no rulesets to prepare', async () => {
  const project = await invoke(['on', 'o/r'], undefined, { root: TEMP, env: {} });
  assert.deepEqual([project.code, project.calls.length, project.err], [1, 0, 'on runs from a groundwork checkout, not from a project; run it there\n']);
});
