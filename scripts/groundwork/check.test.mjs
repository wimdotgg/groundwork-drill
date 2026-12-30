import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run as runLanes } from '../gate/lanes.mjs';
import { checkNames } from '../gate/post.mjs';
import { createFixtureClient } from '../lib/github.mjs';
import {
  PROTECTED_LABELS_EVENT_POLICY as EVENT_POLICY, compareStates, loadDesiredState,
} from '../lib/settings.mjs';
import { OP, PERMISSIONS, TOKEN_SCOPE, run, runCheck, validateArgs } from './check.mjs';

const OWNER = 'wimdotgg';
const REPO = 'groundwork';
const R = `/repos/${OWNER}/${REPO}`;
const GITHUB_ACTIONS_APP_ID = 15368;
const REAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONFIG = {
  controlRepo: 'groundwork',
  accounts: { owner: 'wianvdm', agent: 'wimdotgg-agent[bot]' },
  apps: { admin: 'wimdotgg-admin', release: 'wimdotgg-release' },
  deploy: 'scripts',
};

const ok = (data) => ({ status: 200, data });
const failure = (status) => ({ status, data: { message: `status ${status}` } });
const CODEOWNERS_SECTION = 'codeowners';
const CODEOWNERS_ROUTE = `GET ${R}/contents/.github/CODEOWNERS`;
const codeownersFile = (text) => ok({ encoding: 'base64', content: Buffer.from(text, 'utf8').toString('base64') });
const ownedBy = (owner) => `# gate\n/.github/  @${owner}\n/scripts/lib/  @${owner}\n`;

const MATCH_FILES = {
  'settings.json': { schemaVersion: 1, repository: { has_issues: true } },
  'labels.json': { labels: [{ name: 'bug', color: 'cc0000', description: 'Something is broken' }] },
  'rulesets/main.json': {
    name: 'main', target: 'branch', enforcement: 'active',
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
    bypass_actors: [], rules: [],
  },
};

const PASS_2_FILES = {
  'settings.json': {
    schemaVersion: 1,
    repository: { has_issues: true },
    security: { code_scanning_default_setup: { state: 'configured' } },
  },
  'labels.json': { labels: [] },
  'rulesets/main.json': {
    name: 'main', target: 'branch', enforcement: 'active',
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
    bypass_actors: [],
    rules: [{ type: 'code_scanning', parameters: { code_scanning_tools: [{ tool: 'CodeQL' }] } }],
  },
};

/** Fixture routes for a live control repo that satisfies MATCH_FILES. */
function liveRoutes(overrides = {}) {
  return {
    [`GET ${R}`]: ok({ has_issues: true, name: 'groundwork' }),
    [CODEOWNERS_ROUTE]: codeownersFile(ownedBy(CONFIG.accounts.owner)),
    [`GET ${R}/teams?per_page=100`]: ok([]),
    [`GET ${R}/private-vulnerability-reporting`]: ok({ enabled: true }),
    [`GET ${R}/vulnerability-alerts`]: { status: 204 },
    [`GET ${R}/automated-security-fixes`]: ok({ enabled: true, paused: false }),
    [`GET ${R}/code-scanning/default-setup`]: ok({ state: 'configured' }),
    [`GET ${R}/actions/permissions`]: ok({}),
    [`GET ${R}/actions/permissions/workflow`]: ok({}),
    [`GET ${R}/actions/permissions/fork-pr-contributor-approval`]: ok({}),
    [`GET ${R}/actions/variables?per_page=100`]: ok({ variables: [] }),
    [`GET ${R}/environments?per_page=100`]: ok({ environments: [] }),
    [`GET ${R}/labels?per_page=100`]: ok([{ name: 'bug', color: 'CC0000', description: 'Something is broken' }]),
    [`GET ${R}/rulesets?includes_parents=false&per_page=100`]: ok([{ id: 1, name: 'main', target: 'branch' }]),
    [`GET ${R}/rulesets/1`]: ok({
      id: 1, name: 'main', target: 'branch', enforcement: 'active',
      conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
      bypass_actors: [], rules: [],
    }),
    ...overrides,
  };
}

async function withTempRoot(files, runTest) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'check-test-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(root, '.github', 'groundwork', name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(content));
    }
    return await runTest(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const opContext = (client, settingsRoot, config = CONFIG) => ({
  client, token: 'minted-token', org: OWNER, repo: REPO, settingsRoot, config, env: {}, log: () => {},
});

test('module contract: op name, target scope and permissions, administration write for the fields GitHub hides from read', () => {
  assert.equal(OP, 'check');
  assert.equal(TOKEN_SCOPE, 'target');
  assert.deepEqual(PERMISSIONS, {
    administration: 'write', contents: 'read', environments: 'read', actions_variables: 'read',
    actions: 'read', issues: 'read', members: 'read',
  });
});

test('validateArgs accepts no keys and rejects unknown ones', () => {
  assert.deepEqual(validateArgs({}), []);
  assert.deepEqual(validateArgs(null), []);
  assert.deepEqual(validateArgs({ dry: true }), ['unknown argument "dry"']);
  assert.deepEqual(validateArgs(['dry']), ['args must be a JSON object']);
});

test('#366 AC3: the real settings enable squash and merge commits', () => {
  const settings = JSON.parse(readFileSync(new URL('../../.github/groundwork/settings.json', import.meta.url), 'utf8'));
  assert.equal(settings.repository.allow_merge_commit, true);
  assert.equal(settings.repository.allow_squash_merge, true);
});

test('#464: the real settings declare the protected-labels event policy', () => {
  const settings = JSON.parse(readFileSync(new URL('../../.github/groundwork/settings.json', import.meta.url), 'utf8'));
  assert.deepEqual(settings.actions?.eventPolicies, [EVENT_POLICY],
    '.github/groundwork/settings.json: restore the protected-labels-events policy under actions.eventPolicies');
});

test('#366 AC1-AC3: the real branch rulesets declare their contracts', async () => {
  const state = await loadDesiredState({ root: REAL_ROOT });
  const epic = state.rulesets.find((ruleset) => ruleset.name === 'epic-branches');
  assert.equal(epic.target, 'branch');
  assert.deepEqual(epic.conditions.ref_name.include, ['refs/heads/epic/*']);
  assert.deepEqual(epic.bypass_actors, []);
  const ruleTypes = epic.rules.map((rule) => rule.type);
  for (const type of ['deletion', 'non_fast_forward', 'pull_request', 'required_status_checks']) assert.ok(ruleTypes.includes(type));
  for (const type of ['merge_queue', 'required_linear_history']) assert.ok(!ruleTypes.includes(type));
  const pullRequest = epic.rules.find((rule) => rule.type === 'pull_request');
  assert.equal(pullRequest.parameters.require_code_owner_review, false);
  const required = epic.rules.find((rule) => rule.type === 'required_status_checks').parameters;
  assert.equal(required.strict_required_status_checks_policy, true);
  assert.equal(required.do_not_enforce_on_create, true);
  assert.deepEqual(required.required_status_checks.map(({ context }) => context), ['Gate (epic)']);
  const main = state.rulesets.find((ruleset) => ruleset.name === 'main');
  assert.deepEqual(main.rules.find((rule) => rule.type === 'pull_request').parameters.allowed_merge_methods, ['squash']);
  assert.ok(main.rules.some((rule) => rule.type === 'required_linear_history'));
});

test('#395 AC3-AC4: each branch class requires only the check that Gate posts for it, from one App, and main keeps its other rules', async () => {
  const { rulesets } = await loadDesiredState({ root: REAL_ROOT });
  const rulesOf = (name) => rulesets.find((ruleset) => ruleset.name === name).rules;
  const parametersOf = (name, type) => rulesOf(name).find((rule) => rule.type === type).parameters;
  const { required_status_checks: [{ integration_id: keeper }], ...policy } = parametersOf('main', 'required_status_checks');
  // Every organization has its own keeper, so only the App that any workflow can post as is named here.
  assert.ok(Number.isInteger(keeper) && keeper !== GITHUB_ACTIONS_APP_ID, String(keeper));
  for (const [name, baseRef] of [['main', 'main'], ['epic-branches', 'epic/1']]) {
    const posted = checkNames({ mode: 'active', pull: { baseRef } }).map((context) => ({ context, integration_id: keeper }));
    assert.deepEqual([posted.length, parametersOf(name, 'required_status_checks').required_status_checks], [1, posted]);
  }
  assert.deepEqual(policy, { strict_required_status_checks_policy: true, do_not_enforce_on_create: false });
  assert.deepEqual(rulesOf('main').map((rule) => rule.type),
    ['deletion', 'non_fast_forward', 'required_linear_history', 'pull_request', 'required_status_checks', 'code_scanning']);
  const review = { required_approving_review_count: 0, dismiss_stale_reviews_on_push: true, require_last_push_approval: false,
    required_review_thread_resolution: true, require_extra_approval_for_unattributed_changes: true };
  assert.deepEqual(parametersOf('main', 'pull_request'), { ...review, require_code_owner_review: true, allowed_merge_methods: ['squash'] });
  assert.deepEqual(parametersOf('epic-branches', 'pull_request'), { ...review, require_code_owner_review: false, allowed_merge_methods: ['squash', 'merge'] });
});

test('#404: the sweep that replaces the merge queue writes only from act, with the keeper token, one act at a time, and uses nothing of a run that started it', async () => {
  const text = readFileSync(path.join(REAL_ROOT, '.github', 'workflows', 'gate-sweep.yml'), 'utf8').replaceAll('\r\n', '\n');
  const [head, , , choose, act] = text.split(/\n {2}(?=(?:plan|sweep|choose|act):\n)/);
  assert.match(head, /\npermissions: \{\}\n[^]*\nconcurrency:\n {2}group: gate-sweep-\$\{\{ github\.event_name == 'workflow_run' && 'event' \|\| 'full' \}\}\n {2}cancel-in-progress: false\n/);
  assert.ok(act.includes('\n    concurrency:\n      group: gate-sweep-act\n      cancel-in-progress: false\n'));
  assert.doesNotMatch(text, /event\.workflow_run|head_ref|head_branch|\.title\b|\.body\b/);
  assert.equal(text.match(/ref: \$\{\{ github\.event\.repository\.default_branch \}\}/g).length, text.match(/uses: actions\/checkout@/g).length);
  const reads = /\n {4}permissions:\n {6}actions: read\n {6}checks: read\n {6}contents: read\n {6}issues: read\n {6}pull-requests: read\n {4}\w/;
  for (const [job, condition, timeout] of [[choose, "always() && needs.plan.outputs.mode != ''", 20], [act, "needs.plan.outputs.mode == 'active' && needs.choose.outputs.steps != '' && !cancelled()", 10]]) {
    for (const line of [`if: ${condition}`, `timeout-minutes: ${timeout}`, 'environment: {name: main, deployment: false}']) assert.ok(job.includes(`\n    ${line}\n`), line);
    assert.match(job, reads);
    assert.deepEqual([job.match(/persist-credentials: false/g).length, job.match(/uses: (?!\S+@[0-9a-f]{40} # v)/)], [1, null]);
    assert.ok(job.includes('GATE_SWEEP_LANES: ${{ vars.GATE_SWEEP_LANES }}'));
  }
  assert.doesNotMatch(choose, /KEEPER|secrets\./);
  assert.deepEqual(act.match(/permission-.*/g), ['permission-contents: write', 'permission-pull-requests: write', 'permission-issues: write']);
  assert.match(act, /GITHUB_TOKEN: \$\{\{ github\.token \}\}\n +KEEPER_TOKEN: \$\{\{ steps\.keeper\.outputs\.token \}\}\n/);
  // The lanes work only under these rules, so the file and the code have to agree.
  const { rulesets } = await loadDesiredState({ root: REAL_ROOT });
  const lines = [];
  const client = createFixtureClient({ [`GET ${R}/rules/branches/main?per_page=100`]: ok(rulesets.find(({ name }) => name === 'main').rules), [`GET ${R}/pulls?per_page=100&state=open`]: ok([]) });
  const env = { GITHUB_REPOSITORY: `${OWNER}/${REPO}`, GATE_MODE: 'active', GATE_SWEEP_LANES: 'merge' };
  await runLanes('choose', { env, createClient: () => client, stdout: (line) => lines.push(line) });
  assert.deepEqual(lines, []);
});

test('#425 AC1: the drift job mints a keeper token that only reads, and only its built-in token may write issues', () => {
  const drift = readFileSync(path.join(REAL_ROOT, '.github', 'workflows', 'gate-sweep.yml'), 'utf8').replaceAll('\r\n', '\n').split('\n  drift:\n')[1].split(/\n {2}(?=\S)/)[0];
  assert.match(drift, /\n {4}if: needs\.plan\.outputs\.mode != '' && github\.event_name != 'workflow_run'\n[^]*\n {4}environment: \{name: main, deployment: false\}\n {4}permissions:\n {6}contents: read\n {6}issues: write\n {4}\w/);
  assert.match(drift, /GITHUB_TOKEN: \$\{\{ github\.token \}\}\n +KEEPER_TOKEN: \$\{\{ steps\.keeper\.outputs\.token \}\}\n.*\n +run: node scripts\/gate\/sweep\.mjs drift\n/);
  assert.deepEqual([drift.match(/persist-credentials: false/g).length, drift.match(/uses: (?!\S+@[0-9a-f]{40} # v)/), ...drift.match(/(?:ref|permission-\w+): .*/g)], [1, null, 'ref: ${{ github.event.repository.default_branch }}', 'permission-actions: read', 'permission-contents: read', 'permission-issues: read']);
});

function yamlBlock(text, name) {
  const block = text.split(`  ${name}:\n`)[1];
  assert.ok(block, `${name} block exists`);
  return block.split(/\n  [\w-]+:/)[0];
}

test('#366 AC4: ci triggers and base checkouts enforce the required Check contract', () => {
  const ci = readFileSync(path.join(REAL_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replaceAll('\r\n', '\n');
  const expectedPullRequest = '    types: [opened, synchronize, reopened, ready_for_review]';
  const assertPullRequest = (text) => assert.equal(yamlBlock(text, 'pull_request'), expectedPullRequest);
  assertPullRequest(ci);
  const withBranches = ci.replace(expectedPullRequest, `${expectedPullRequest}\n    branches: [main]`);
  assert.throws(() => assertPullRequest(withBranches), { name: 'AssertionError' });
  assert.match(ci, /^  merge_group:$/m);
  const check = yamlBlock(ci, 'check');
  assert.match(check, /^    name: Check$/m);
  assert.match(check, /^    needs: \[verify, security, test-integrity, scripts, settings-plan\]$/m);
  assert.match(check, /^    if: always\(\)$/m);
  for (const name of ['test-integrity', 'settings-plan', 'check']) {
    assert.ok(yamlBlock(ci, name).includes('ref: ${{ github.event.pull_request.base.sha || github.sha }}'), name);
  }
});

test('runCheck: a control repo matching its desired state passes with only match rows', async () => {
  await withTempRoot(MATCH_FILES, async (root) => {
    const result = await runCheck(opContext(createFixtureClient(liveRoutes()), root));
    assert.equal(result.ok, true);
    assert.ok(result.rows.length > 0);
    assert.ok(result.rows.every((row) => row.result === 'match'));
  });
});

test('runCheck: declared event policy reports match, differ, missing and denied reads', async () => {
  const files = {
    ...MATCH_FILES,
    'settings.json': { ...MATCH_FILES['settings.json'], actions: { eventPolicies: [EVENT_POLICY] } },
  };
  const list = `GET ${R}/actions/policies?has_parents=false&per_page=100`;
  const detail = `GET ${R}/actions/policies/7`;
  const summary = { id: 7, name: EVENT_POLICY.name, source_type: 'Repository' };
  const reversed = structuredClone(EVENT_POLICY);
  reversed.rules[0].parameters.allowed_events.reverse();
  const cases = [
    ['match', ok({ policies: [summary] }), ok({ id: 7, ...reversed, source_type: 'Repository' })],
    ['differ', ok({ policies: [summary] }), ok({ id: 7, ...EVENT_POLICY, enforcement: 'evaluate', source_type: 'Repository' })],
    ['missing', ok({ policies: [] })], ['unreadable', failure(403)], ['unreadable', failure(404)],
  ];
  for (const [expected, listResult, detailResult] of cases) {
    await withTempRoot(files, async (root) => {
      const overrides = { [list]: listResult };
      if (detailResult) overrides[detail] = detailResult;
      const result = await runCheck(opContext(createFixtureClient(liveRoutes(overrides)), root));
      const row = result.rows.find((entry) => entry.key === 'eventPolicies.protected-labels-events');
      assert.equal(row.result, expected);
      assert.equal(result.ok, expected === 'match');
    });
  }
});

test('runCheck: no declared event policy means no policy request or row', async () => {
  await withTempRoot(MATCH_FILES, async (root) => {
    const calls = [];
    const client = createFixtureClient(liveRoutes(), { onCall: (record) => calls.push(record.path) });
    const result = await runCheck(opContext(client, root));
    assert.equal(calls.some((call) => call.includes('/actions/policies')), false);
    assert.equal(result.rows.some((row) => row.key.startsWith('eventPolicies.')), false);
  });
});

test('runCheck: one differing setting fails and the row lands in the summary table', async () => {
  await withTempRoot(MATCH_FILES, async (root) => {
    const client = createFixtureClient(liveRoutes({ [`GET ${R}`]: ok({ has_issues: false, name: 'groundwork' }) }));
    const logged = [];
    const checkResult = await runCheck(opContext(client, root));
    assert.equal(checkResult.ok, false);
    const row = checkResult.rows.find((entry) => entry.section === 'repository' && entry.key === 'has_issues');
    assert.equal(row.result, 'differ');
    const result = await run({ ...opContext(client, root), log: (line) => logged.push(line) });
    assert.match(result.summary, /Result: \*\*fail\*\*/);
    assert.match(result.summary, /\| `repository` \| `has_issues` \| differ \| `true` \| `false` \|/);
    assert.match(result.summary, /- match: \d+/);
    assert.deepEqual(logged, [`check wimdotgg/groundwork: ${checkResult.rows.length} rows, 1 mismatching`]);
  });
});

test('#366 AC5: run summary preserves the whole undeclared-parameter owner decision', async () => {
  const files = {
    ...MATCH_FILES,
    'rulesets/main.json': {
      ...MATCH_FILES['rulesets/main.json'],
      rules: [{ type: 'pull_request', parameters: {} }],
    },
  };
  await withTempRoot(files, async (root) => {
    const liveMain = {
      ...MATCH_FILES['rulesets/main.json'],
      id: 1,
      rules: [{
        type: 'pull_request',
        parameters: {
          required_reviewers: [],
          dismissal_restriction: { enabled: false, allowed_actors: [] },
          require_extra_approval_for_unattributed_changes: true,
        },
      }],
    };
    const client = createFixtureClient(liveRoutes({ [`GET ${R}/rulesets/1`]: ok(liveMain) }));
    const result = await run(opContext(client, root));
    const expected = 'undeclared; owner decides: declare it in the ruleset file or turn it off live';
    assert.equal(result.ok, false);
    assert.ok(result.summary.includes(`| \`"${expected}"\` | \`true\` |`), result.summary);
  });
});

function githubReadbackRules(ruleset) {
  return ruleset.rules.map((rule) => {
    if (rule.type !== 'pull_request') return structuredClone(rule);
    return {
      ...structuredClone(rule),
      parameters: {
        ...rule.parameters,
        required_reviewers: [],
        dismissal_restriction: { enabled: false, allowed_actors: [] },
        require_extra_approval_for_unattributed_changes: true,
      },
    };
  });
}

test('#370 AC1: real branch rulesets match the read-back except unreadable bypass actors', async () => {
  const desired = await loadDesiredState({ root: REAL_ROOT });
  desired.rulesets = desired.rulesets.filter((ruleset) => ['epic-branches', 'main'].includes(ruleset.name));
  const liveRulesets = desired.rulesets.map((ruleset) => {
    const live = structuredClone(ruleset);
    live.rules = githubReadbackRules(live);
    delete live.bypass_actors;
    return live;
  });
  const live = { rulesets: { readable: true, value: liveRulesets } };
  const context = { repoKind: 'control', config: CONFIG, signals: { kitInstalled: true, codeScanningConfigured: true, pass2Ran: true } };
  const rows = compareStates(desired, live, context).filter((row) => row.section === 'rulesets');
  const parameter = 'require_extra_approval_for_unattributed_changes';
  assert.deepEqual(rows.filter((row) => row.result !== 'match').map((row) => row.key).sort(), [
    'epic-branches.bypass_actors', 'main.bypass_actors',
  ]);
  for (const name of ['epic-branches', 'main']) {
    const ruleset = desired.rulesets.find((ruleset) => ruleset.name === name);
    const pullRequest = ruleset.rules.find((rule) => rule.type === 'pull_request');
    assert.equal(pullRequest.parameters[parameter], true);
    assert.equal(rows.find((row) => row.key === `${name}.bypass_actors`).result, 'unreadable');
    const match = rows.find((row) => row.key === `${name}.rules.pull_request`);
    assert.equal(match.result, 'match');
    assert.equal(match.live.parameters[parameter], true);
    assert.equal(rows.some((row) => row.key.endsWith('required_reviewers')), false);
    assert.equal(rows.some((row) => row.key.endsWith('dismissal_restriction')), false);
  }
});

test('runCheck: code scanning rows are deferred before pass 2 and the check passes', async () => {
  await withTempRoot(PASS_2_FILES, async (root) => {
    const client = createFixtureClient(liveRoutes({
      [`GET ${R}/labels?per_page=100`]: ok([]),
      [`GET ${R}/code-scanning/default-setup`]: ok({ state: 'not-configured' }),
      [`GET ${R}/rulesets/1`]: ok({
        id: 1, name: 'main', target: 'branch', enforcement: 'active',
        conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
        bypass_actors: [], rules: [],
      }),
    }));
    const result = await runCheck(opContext(client, root));
    assert.equal(result.ok, true);
    const deferred = result.rows.filter((row) => row.result === 'deferred');
    assert.deepEqual(
      deferred.map((row) => `${row.section}/${row.key}`).sort(),
      ['rulesets/main.rules.code_scanning', 'security/code_scanning_default_setup.state'],
    );
  });
});

test('runCheck: an unreadable section fails the check with unreadable rows', async () => {
  await withTempRoot(MATCH_FILES, async (root) => {
    const client = createFixtureClient(liveRoutes({ [`GET ${R}/labels?per_page=100`]: failure(403) }));
    const result = await runCheck(opContext(client, root));
    assert.equal(result.ok, false);
    const labelRows = result.rows.filter((row) => row.section === 'labels');
    assert.ok(labelRows.length > 0);
    assert.ok(labelRows.every((row) => row.result === 'unreadable'));
  });
});

test('run: a hostile extra label cannot break the summary table', async () => {
  await withTempRoot({ ...MATCH_FILES, 'labels.json': { labels: [] } }, async (root) => {
    const name = 'evil|label\r\n[link](https://evil.example) ![img](https://evil.example/x.png) `tick` '.repeat(8);
    const liveLabel = { name, color: 'FF0000', description: 'hostile' };
    const client = createFixtureClient(liveRoutes({ [`GET ${R}/labels?per_page=100`]: ok([liveLabel]) }));
    const result = await run(opContext(client, root));
    const row = result.summary.split('\n').find((line) => line.includes('| `labels` |') && line.includes('| extra |'));
    assert.ok(row, 'extra label row renders');
    // Same pipeline as renderCell: JSON-encode, strip backticks and CR/LF, truncate with ellipsis, escape pipes.
    const stripped = JSON.stringify(liveLabel).replaceAll('`', '').replace(/[\r\n]/g, '');
    const expected = (stripped.length > 120 ? `${stripped.slice(0, 120)}...` : stripped).replaceAll('|', '\\|');
    assert.ok(row.includes(`\`${expected}\``), 'live cell is sanitized, truncated and pipe-escaped');
    assert.ok(row.startsWith('| `labels` | ') && row.endsWith(' |'), 'row stays on one line with six cells');
  });
});

test('run: live values are JSON-encoded, backtick-stripped, truncated and code-spanned', async () => {
  await withTempRoot({
    ...MATCH_FILES,
    'settings.json': { schemaVersion: 1, repository: { description: `${'x'.repeat(200)}` } },
  }, async (root) => {
    const injected = 'a`b';
    const client = createFixtureClient(liveRoutes({ [`GET ${R}`]: ok({ description: injected, name: 'groundwork' }) }));
    const result = await run(opContext(client, root));
    const cell = result.summary.split('\n').find((line) => line.includes('| `repository` | `description` |'));
    const rendered = cell.match(/\| `([^`]*)` \| `([^`]*)` \|$/).slice(1);
    assert.equal(rendered[0], `"${'x'.repeat(119)}...`);
    assert.equal(rendered[1], JSON.stringify(injected).replaceAll('`', ''));
  });
});

test('runCheck: empty desired state against an empty repo fails instead of passing vacuously', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'check-test-'));
  try {
    const dir = path.join(root, '.github', 'groundwork');
    await mkdir(path.join(dir, 'rulesets'), { recursive: true });
    await writeFile(path.join(dir, 'settings.json'), JSON.stringify({ schemaVersion: 1 }));
    await writeFile(path.join(dir, 'labels.json'), JSON.stringify({ labels: [] }));
    const client = createFixtureClient(liveRoutes({
      [`GET ${R}`]: ok({ name: 'groundwork' }),
      [`GET ${R}/labels?per_page=100`]: ok([]),
      [`GET ${R}/rulesets?includes_parents=false&per_page=100`]: ok([]),
    }));
    const result = await runCheck(opContext(client, root));
    assert.deepEqual(result.rows.filter((row) => row.section !== CODEOWNERS_SECTION), []);
    assert.equal(result.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runCheck: an unreadable section with nothing desired still fails the check', async () => {
  await withTempRoot({ ...MATCH_FILES, 'labels.json': { labels: [] } }, async (root) => {
    const client = createFixtureClient(liveRoutes({ [`GET ${R}/labels?per_page=100`]: failure(403) }));
    const result = await runCheck(opContext(client, root));
    assert.equal(result.ok, false);
    assert.deepEqual(
      result.rows.filter((row) => row.section === 'labels'),
      [{ section: 'labels', key: '(section)', desired: null, live: null, result: 'unreadable' }],
    );
  });
});

test('runCheck: control repo reads only control and all environments and resolves the app-id placeholder', async () => {
  const settings = {
    schemaVersion: 1,
    repository: { has_issues: true },
    environments: {
      build: { repos: 'control', can_admins_bypass: false, prevent_self_review: false },
      staging: { repos: 'projects', can_admins_bypass: true, prevent_self_review: false },
      publish: { repos: 'all', can_admins_bypass: true, prevent_self_review: true },
    },
  };
  const ruleset = {
    name: 'main', target: 'branch', enforcement: 'active',
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
    bypass_actors: [{ actor_type: 'Integration', actor_id: '{{app-id:release}}', bypass_mode: 'always' }],
    rules: [],
  };
  const files = {
    'settings.json': settings,
    'labels.json': { labels: [] },
    'rulesets/main.json': ruleset,
  };
  await withTempRoot(files, async (root) => {
    const client = createFixtureClient(liveRoutes({
      [`GET ${R}/labels?per_page=100`]: ok([]),
      // The staging (projects) environment gets no fixtures for its sub-requests: any request for
      // them throws from the fixture client, proving the repos filter kept it name-only.
      [`GET ${R}/environments?per_page=100`]: ok({
        environments: [
          { name: 'build', can_admins_bypass: false, protection_rules: [] },
          { name: 'staging', can_admins_bypass: true, protection_rules: [] },
          { name: 'publish', can_admins_bypass: true, protection_rules: [{ type: 'required_reviewers', prevent_self_review: true, reviewers: [] }] },
        ],
      }),
      [`GET ${R}/environments/build/secrets?per_page=100`]: ok({ secrets: [] }),
      [`GET ${R}/environments/build/variables?per_page=100`]: ok({ variables: [] }),
      [`GET ${R}/environments/publish/secrets?per_page=100`]: ok({ secrets: [] }),
      [`GET ${R}/environments/publish/variables?per_page=100`]: ok({ variables: [] }),
      [`GET ${R}/rulesets/1`]: ok({
        id: 1, name: 'main', target: 'branch', enforcement: 'active',
        conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
        bypass_actors: [{ actor_type: 'Integration', actor_id: 9911, bypass_mode: 'always' }],
        rules: [],
      }),
      'GET /apps/wimdotgg-release': ok({ id: 9911 }),
    }));
    const result = await runCheck(opContext(client, root));
    assert.equal(result.ok, true);
    assert.ok(result.rows.length > 0);
    assert.ok(result.rows.every((row) => row.result === 'match'));
    const environmentKeys = result.rows.filter((row) => row.section === 'environments').map((row) => row.key);
    assert.ok(environmentKeys.some((key) => key.startsWith('build.')));
    assert.ok(environmentKeys.some((key) => key.startsWith('publish.')));
    assert.ok(!environmentKeys.some((key) => key.startsWith('staging.')), 'projects environment is not compared on a control repo');
  });
});

test('#564 AC4: check wants what a plain apply would write, and says when the old checks are in force', async () => {
  const main = (contexts, id) => ({ ...MATCH_FILES['rulesets/main.json'],
    rules: [{ type: 'required_status_checks', parameters: { required_status_checks: contexts.map((context) => ({ context, integration_id: id })) } }] });
  const gate = main(['Gate'], 9911);
  const old = main(['Check', 'PR metadata', 'pr-size'], GITHUB_ACTIONS_APP_ID);
  const pulls = `GET ${R}/pulls?direction=desc&per_page=30&sort=updated&state=all`;
  const pass = { id: 1, name: 'Gate', status: 'completed', app: { slug: CONFIG.apps.release }, output: { title: 'passed', summary: 'Gate' } };
  const passed = { [pulls]: ok([{ head: { sha: 'a1' }, base: { ref: 'main' } }]), [`GET ${R}/commits/a1/check-runs?filter=all&per_page=100`]: ok({ check_runs: [pass] }) };
  const [waiting, wentBack, none] = [/Gate sweep: owner only/, /Gate works here.*old checks are in force/, /^(?![^]*Required checks:)/];
  const cases = [
    ['old checks, no pass', old, {}, true, waiting], ['an old check gone, no pass', main(['Check'], GITHUB_ACTIONS_APP_ID), {}, false, waiting],
    ['old checks after a pass', old, passed, false, wentBack], ['Gate live', gate, {}, true, none],
    ['old checks asked for, Gate still live', gate, {}, false, none, '{"requiredChecks":"old"}'],
  ];
  await withTempRoot({ ...MATCH_FILES, 'rulesets/main.json': gate }, async (root) => {
    for (const [name, liveMain, routes, green, notice, INPUT_ARGS] of cases) {
      const reads = { 'GET /apps/wimdotgg-release': ok({ id: 9911 }), [pulls]: ok([]), [`GET ${R}/rulesets/1`]: ok({ id: 1, ...liveMain }), ...routes };
      const client = createFixtureClient(liveRoutes(reads));
      const result = await run({ ...opContext(client, root), env: { INPUT_ARGS } });
      assert.equal(result.ok, green, name);
      assert.match(result.summary, notice, name);
    }
  });
});

test('runCheck: a null repo throws SettingsError before any reading', async () => {
  await withTempRoot(MATCH_FILES, async (root) => {
    await assert.rejects(
      runCheck({ ...opContext(createFixtureClient(liveRoutes()), root), repo: null }),
      /^SettingsError: check: repo is required$/,
    );
  });
});

const CODEOWNERS_KEY = '.github/CODEOWNERS';
const FIXTURE_CONFIG = JSON.parse(readFileSync(new URL('../lib/fixtures/config-root/.github/groundwork/config.json', import.meta.url), 'utf8'));
const OWNER_CONFIGS = [
  ['fixture config', FIXTURE_CONFIG],
  ['swapped config', { ...FIXTURE_CONFIG, accounts: { ...FIXTURE_CONFIG.accounts, owner: 'octo-owner' } }],
];

const codeownersRows = (rows) => rows.filter((row) => row.section === CODEOWNERS_SECTION);

async function checkWithCodeowners(config, route) {
  return withTempRoot(MATCH_FILES, async (root) => {
    const client = createFixtureClient(liveRoutes({ [CODEOWNERS_ROUTE]: route }));
    return { root, result: await runCheck(opContext(client, root, config)), run: await run(opContext(client, root, config)) };
  });
}

for (const [name, config] of OWNER_CONFIGS) {
  test(`#268 AC2/AC3: CODEOWNERS naming accounts.owner passes (${name})`, async () => {
    const { result } = await checkWithCodeowners(config, codeownersFile(ownedBy(config.accounts.owner)));
    assert.equal(result.ok, true);
    assert.deepEqual(codeownersRows(result.rows), [{
      section: CODEOWNERS_SECTION, key: CODEOWNERS_KEY, desired: `@${config.accounts.owner}`, live: [`@${config.accounts.owner}`], result: 'match',
    }]);
  });

  test(`#268 AC2/AC3: CODEOWNERS naming another login fails and names the file and the expected owner (${name})`, async () => {
    const { result, run: runResult } = await checkWithCodeowners(config, codeownersFile(ownedBy('someone-else')));
    assert.equal(result.ok, false);
    assert.deepEqual(codeownersRows(result.rows), [{
      section: CODEOWNERS_SECTION, key: CODEOWNERS_KEY, desired: `@${config.accounts.owner}`, live: ['@someone-else'], result: 'differ',
    }]);
    assert.match(runResult.summary, /Result: \*\*fail\*\*/);
    assert.ok(
      runResult.summary.includes(`| \`codeowners\` | \`.github/CODEOWNERS\` | differ | \`"@${config.accounts.owner}"\` | \`["@someone-else"]\` |`),
      runResult.summary,
    );
  });
}

test('#268 AC2: one differing owner among matching ones fails; the logins compare case-insensitively', async () => {
  const mixed = '/a/ @WianVDM\n/b/ @wianvdm @intruder # two owners\n';
  const { result } = await checkWithCodeowners(CONFIG, codeownersFile(mixed));
  assert.deepEqual(codeownersRows(result.rows).map(({ result: outcome, live }) => ({ outcome, live })), [
    { outcome: 'differ', live: ['@WianVDM', '@intruder', '@wianvdm'] },
  ]);
  const matching = await checkWithCodeowners(CONFIG, codeownersFile('/a/ @WianVDM\n/b/ @wianvdm\n'));
  assert.equal(codeownersRows(matching.result.rows)[0].result, 'match');
});

test('#268 AC2: a CODEOWNERS with no owner at all, or a team or email owner, fails', async () => {
  for (const text of ['# only a comment\n', '/a/\n', '/a/ @acme/team\n', '/a/ dev@example.com\n']) {
    const { result } = await checkWithCodeowners(CONFIG, codeownersFile(text));
    assert.equal(codeownersRows(result.rows)[0].result, 'differ', text);
    assert.equal(result.ok, false, text);
  }
});

test('#268 AC2: a missing CODEOWNERS is a missing row and an unreadable one an unreadable row, both failing', async () => {
  const missing = await checkWithCodeowners(CONFIG, failure(404));
  assert.deepEqual(codeownersRows(missing.result.rows), [
    { section: CODEOWNERS_SECTION, key: CODEOWNERS_KEY, desired: '@wianvdm', live: null, result: 'missing' },
  ]);
  assert.equal(missing.result.ok, false);
  const unreadable = await checkWithCodeowners(CONFIG, failure(403));
  assert.equal(codeownersRows(unreadable.result.rows)[0].result, 'unreadable');
  assert.equal(unreadable.result.ok, false);
});

test('#268 AC2: an owner that is not a login in accounts.owner fails the row instead of crashing', async () => {
  const config = { ...CONFIG, accounts: { ...CONFIG.accounts, owner: '' } };
  const { result } = await checkWithCodeowners(config, codeownersFile(ownedBy('wianvdm')));
  assert.equal(codeownersRows(result.rows)[0].result, 'differ');
  assert.equal(result.ok, false);
});
