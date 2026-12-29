import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GitHubError, createFixtureClient } from '../lib/github.mjs';
import { findClosingRefs, parseSections } from '../lib/markdown.mjs';
import { IssueTypeError, parseFooter } from '../lib/issue-model.mjs';
import { EXIT_CLAIMED, EXIT_ERROR, EXIT_HELD, loadTemplates, runClaim } from './claim.mjs';

const REPO = { owner: 'o', repo: 'r' };
const SESSION = 'w85-a1';
const AGENT = 'sonnet/claude-code';
const AGENT_LOGIN = 'wimdotgg-agent[bot]';
const CONFIG = { accounts: { agent: AGENT_LOGIN }, limits: { tasksPerWorker: 1, draftLeaseMinutes: 240, claimWithoutPrMinutes: 15 } };
const NOW = new Date('2026-11-20T10:05:30Z');
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const templates = await loadTemplates(ROOT);
const FOOTER = `---\nAgent: ${AGENT} · session ${SESSION}`;
const comment = (body) => [{ user: { login: AGENT_LOGIN }, body }];
const POINTER = comment('Claimed on `issue/7` by session w85-a1.\n<!-- groundwork:claim -->');
const OTHER_POINTER = comment('Claimed on `issue/7` by session other.\n<!-- groundwork:claim -->');
const PR_CLAIM = comment('Claim: #7, session w85-a1.\n<!-- groundwork:claim -->');
const pullOf = (fields) => ({
  number: 12, draft: true, created_at: '2026-11-20T09:00:00Z', head: { ref: 'issue/7', repo: { full_name: 'o/r' } }, user: { login: AGENT_LOGIN }, body: `body\n\n${FOOTER}\n`, ...fields,
});
const foreignFooter = '---\nAgent: a/b · session other';

const ok = (data, status = 200) => ({ status, data, headers: {} });
const parent = (number, type = 'Feature') => ok({
  number, type: { name: type }, repository_url: 'https://api.github.com/repos/o/r',
});
const OPEN_PULLS = 'GET /repos/o/r/pulls?per_page=100&state=open';
const ISSUE_PULLS = 'GET /repos/o/r/pulls?head=o%3Aissue%2F7&per_page=100&state=open';
const REF = 'GET /repos/o/r/git/ref/heads/issue/7';
const ISSUE_COMMENTS = 'GET /repos/o/r/issues/7/comments?per_page=100';
const PR_COMMENTS = 'GET /repos/o/r/issues/12/comments?per_page=100';
const POST_COMMIT = 'POST /repos/o/r/git/commits';
const POST_REF = 'POST /repos/o/r/git/refs';
const POST_ISSUE_COMMENT = 'POST /repos/o/r/issues/7/comments';
const POST_PULL = 'POST /repos/o/r/pulls';
const POST_PR_COMMENT = 'POST /repos/o/r/issues/12/comments';
const CLAIM_COMMIT = 'GET /repos/o/r/git/commits/claim-sha';
const compareKey = (baseSha) => `GET /repos/o/r/compare/${baseSha}...parent-sha`;
const OWN_CLAIM = ok({ message: 'chore(claim): #7 [session w85-a1]', parents: [{ sha: 'parent-sha' }] });
const ownClaim = (baseSha) => ({ [CLAIM_COMMIT]: OWN_CLAIM, [compareKey(baseSha)]: ok({ status: 'identical' }) });

const creationRoutes = {
  [OPEN_PULLS]: ok([]),
  [REF]: ok({}, 404),
  'GET /repos/o/r/issues/7/parent': ok({}, 404),
  'GET /repos/o/r/git/ref/heads/main': ok({ object: { sha: 'main-sha' } }),
  'GET /repos/o/r/git/commits/main-sha': ok({ tree: { sha: 'tree-sha' } }),
  [POST_COMMIT]: ok({ sha: 'claim-sha' }, 201),
  [POST_REF]: ok({}, 201),
  [ISSUE_COMMENTS]: ok([]),
  [POST_ISSUE_COMMENT]: ok({}, 201),
  'GET /repos/o/r/issues/7': ok({ number: 7, title: 'Build the thing', type: { name: 'Feature' } }),
  [POST_PULL]: ok({ number: 12 }, 201),
  [POST_PR_COMMENT]: ok({}, 201),
};

/** Fixture client that also records every request body, which `onCall` never sees. */
function recordingClient(routes) {
  const inner = createFixtureClient(routes);
  const calls = [];
  const client = {
    ...inner,
    async request(method, path, options) {
      calls.push({ key: `${method} ${path}`, body: options?.body });
      return inner.request(method, path, options);
    },
  };
  return { client, calls };
}

const READY = async () => null;
const run = (client, findUnmetReadiness = READY, config = CONFIG) => runClaim({
  client, repo: REPO, config, number: 7, session: SESSION, agent: AGENT, templates, now: NOW, findUnmetReadiness,
});
const writeKeys = (calls) => calls.filter((call) => call.key.startsWith('POST ')).map((call) => call.key);
const baseReadKeys = (calls) => calls.map((call) => call.key)
  .filter((key) => key.includes('/parent') || key.includes('/git/ref/heads/epic/') || key.endsWith('/git/ref/heads/main'));
const bodyOf = (calls, key) => calls.find((call) => call.key === key).body;
const refBodies = (calls) => calls.filter((call) => call.key === POST_REF).map((call) => call.body);

test('AC1: the claim commit has main tree and parent and no author, committer or dates', async () => {
  const { client, calls } = recordingClient(creationRoutes);
  await run(client);
  const commit = bodyOf(calls, POST_COMMIT);
  assert.deepEqual(commit, { message: 'chore(claim): #7 [session w85-a1]', tree: 'tree-sha', parents: ['main-sha'] });
  assert.deepEqual(bodyOf(calls, POST_REF), { ref: 'refs/heads/issue/7', sha: 'claim-sha' });
});

test('epic base: a task under an Epic whose branch exists claims from that branch and targets it', async () => {
  const { client, calls } = recordingClient({
    ...creationRoutes,
    'GET /repos/o/r/issues/7/parent': parent(5),
    'GET /repos/o/r/issues/5/parent': parent(3, 'Epic'),
    'GET /repos/o/r/git/ref/heads/epic/3': ok({ object: { sha: 'epic-sha' } }),
    'GET /repos/o/r/git/commits/epic-sha': ok({ tree: { sha: 'epic-tree' } }),
  });
  assert.deepEqual(await run(client), { exitCode: EXIT_CLAIMED, pr: 12 });
  assert.deepEqual(bodyOf(calls, POST_COMMIT), {
    message: 'chore(claim): #7 [session w85-a1]', tree: 'epic-tree', parents: ['epic-sha'],
  });
  assert.equal(bodyOf(calls, POST_PULL).base, 'epic/3');
  assert.deepEqual(refBodies(calls), [{ ref: 'refs/heads/issue/7', sha: 'claim-sha' }]);
});

test('an Epic whose branch is absent falls back to main', async () => {
  const { client, calls } = recordingClient({
    ...creationRoutes,
    'GET /repos/o/r/issues/7/parent': parent(3, 'Epic'),
    'GET /repos/o/r/git/ref/heads/epic/3': ok({}, 404),
  });
  await run(client);
  assert.deepEqual(bodyOf(calls, POST_COMMIT).parents, ['main-sha']);
  assert.equal(bodyOf(calls, POST_PULL).base, 'main');
  assert.deepEqual(refBodies(calls), [{ ref: 'refs/heads/issue/7', sha: 'claim-sha' }]);
});

test('a task without an Epic ancestor uses main', async () => {
  const { client, calls } = recordingClient(creationRoutes);
  await run(client);
  assert.equal(calls.some((call) => call.key.includes('/git/ref/heads/epic/')), false);
  assert.deepEqual(bodyOf(calls, POST_COMMIT).parents, ['main-sha']);
  assert.equal(bodyOf(calls, POST_PULL).base, 'main');
});

test('a priority:p0 hotfix without a parent uses main', async () => {
  const issue = { number: 7, title: 'Fix it', type: { name: 'Bug' }, labels: [{ name: 'priority:p0' }] };
  const { client, calls } = recordingClient({ ...creationRoutes, 'GET /repos/o/r/issues/7': ok(issue) });
  await run(client);
  assert.deepEqual(bodyOf(calls, POST_COMMIT).parents, ['main-sha']);
  assert.equal(bodyOf(calls, POST_PULL).base, 'main');
});

test('an absent nearest Epic branch is not replaced by a distant one', async () => {
  const { client, calls } = recordingClient({
    ...creationRoutes,
    'GET /repos/o/r/issues/7/parent': parent(5),
    'GET /repos/o/r/issues/5/parent': parent(3, 'Epic'),
    'GET /repos/o/r/issues/3/parent': parent(1, 'Epic'),
    'GET /repos/o/r/git/ref/heads/epic/3': ok({}, 404),
    'GET /repos/o/r/git/ref/heads/epic/1': ok({ object: { sha: 'distant-sha' } }),
  });
  await run(client);
  const epicRefs = calls.map((call) => call.key).filter((key) => key.includes('/git/ref/heads/epic/'));
  assert.deepEqual(epicRefs, ['GET /repos/o/r/git/ref/heads/epic/3']);
  assert.equal(bodyOf(calls, POST_PULL).base, 'main');
});

test('a parent cycle stops before any write', async () => {
  const { client, calls } = recordingClient({
    ...creationRoutes,
    'GET /repos/o/r/issues/7/parent': parent(5),
    'GET /repos/o/r/issues/5/parent': parent(7),
  });
  await assert.rejects(run(client), (error) => {
    assert.ok(error instanceof GitHubError);
    assert.match(error.message, /parent cycle/);
    return true;
  });
  assert.deepEqual(writeKeys(calls), []);
});

test('a 403 or 500 on the parent or the epic ref stops before any write', async () => {
  const epicParent = parent(3, 'Epic');
  const cases = {
    'parent 403': { 'GET /repos/o/r/issues/7/parent': ok({ message: 'forbidden' }, 403) },
    'parent 500': { 'GET /repos/o/r/issues/7/parent': ok({ message: 'failed' }, 500) },
    'epic ref 403': {
      'GET /repos/o/r/issues/7/parent': epicParent,
      'GET /repos/o/r/git/ref/heads/epic/3': ok({ message: 'forbidden' }, 403),
    },
    'epic ref 500': {
      'GET /repos/o/r/issues/7/parent': epicParent,
      'GET /repos/o/r/git/ref/heads/epic/3': ok({ message: 'failed' }, 500),
    },
    'main 403': { 'GET /repos/o/r/git/ref/heads/main': ok({ message: 'forbidden' }, 403) },
    'main 500': { 'GET /repos/o/r/git/ref/heads/main': ok({ message: 'failed' }, 500) },
  };
  for (const [name, routes] of Object.entries(cases)) {
    const { client, calls } = recordingClient({ ...creationRoutes, ...routes });
    await assert.rejects(run(client), (error) => {
      assert.ok(error instanceof GitHubError);
      if (!name.startsWith('parent')) {
        assert.ok(error.message.includes(name.startsWith('main') ? 'main' : 'epic/3'), name);
        assert.match(error.message, /check the agent App token.*then rerun; no base was chosen/, name);
        assert.match(error.message, name.endsWith('403') ? /forbidden/ : /failed/, name);
      }
      return true;
    }, name);
    assert.deepEqual(writeKeys(calls), [], name);
  }
});

test('a rerun without a PR rejects a failed base read before any write', async () => {
  const rerunRoutes = {
    ...creationRoutes,
    [REF]: ok({ object: { sha: 'claim-sha' } }),
    [ISSUE_PULLS]: ok([]),
    'GET /repos/o/r/git/commits/claim-sha': ok({ message: 'chore(claim): #7 [session w85-a1]' }),
  };
  const epicParent = parent(3, 'Epic');
  const cases = {
    'parent 403': { 'GET /repos/o/r/issues/7/parent': ok({ message: 'forbidden' }, 403) },
    'parent 500': { 'GET /repos/o/r/issues/7/parent': ok({ message: 'failed' }, 500) },
    'epic ref 403': {
      'GET /repos/o/r/issues/7/parent': epicParent,
      'GET /repos/o/r/git/ref/heads/epic/3': ok({ message: 'forbidden' }, 403),
    },
    'epic ref 500': {
      'GET /repos/o/r/issues/7/parent': epicParent,
      'GET /repos/o/r/git/ref/heads/epic/3': ok({ message: 'failed' }, 500),
    },
    'main 403': { 'GET /repos/o/r/git/ref/heads/main': ok({ message: 'forbidden' }, 403) },
    'main 500': { 'GET /repos/o/r/git/ref/heads/main': ok({ message: 'failed' }, 500) },
  };
  for (const [name, routes] of Object.entries(cases)) {
    const { client, calls } = recordingClient({ ...rerunRoutes, ...routes });
    await assert.rejects(run(client), GitHubError, name);
    assert.deepEqual(calls.filter((call) => !call.key.startsWith('GET ')), [], name);
  }
});

test('a rerun without a PR rejects an unreadable declared parent before any write', async () => {
  const issue = { ...creationRoutes['GET /repos/o/r/issues/7'].data, parent_issue_url: 'https://api.github.com/repos/o/r/issues/3' };
  const { client, calls } = recordingClient({
    ...creationRoutes,
    'GET /repos/o/r/issues/7': ok(issue),
    [REF]: ok({ object: { sha: 'claim-sha' } }),
    [ISSUE_PULLS]: ok([]),
    'GET /repos/o/r/git/commits/claim-sha': ok({ message: 'chore(claim): #7 [session w85-a1]' }),
  });
  await assert.rejects(run(client), /parent of #7 exists but cannot be read/);
  assert.deepEqual(calls.filter((call) => !call.key.startsWith('GET ')), []);
});

test('a rerun without a PR opens it against the epic branch', async () => {
  const { client, calls } = recordingClient({
    ...creationRoutes,
    [REF]: ok({ object: { sha: 'claim-sha' } }),
    [ISSUE_PULLS]: ok([]),
    ...ownClaim('epic-sha'),
    'GET /repos/o/r/issues/7/parent': parent(3, 'Epic'),
    'GET /repos/o/r/git/ref/heads/epic/3': ok({ object: { sha: 'epic-sha' } }),
    [ISSUE_COMMENTS]: ok(POINTER),
  });
  assert.deepEqual(await run(client), { exitCode: EXIT_CLAIMED, pr: 12 });
  assert.deepEqual(writeKeys(calls), [POST_PULL, POST_PR_COMMENT]);
  assert.equal(bodyOf(calls, POST_PULL).base, 'epic/3');
});

const rerunRoutes = { ...creationRoutes, [REF]: ok({ object: { sha: 'claim-sha' } }), [ISSUE_PULLS]: ok([]), [CLAIM_COMMIT]: OWN_CLAIM };
const goneEpic = { 'GET /repos/o/r/issues/7/parent': parent(3, 'Epic'), 'GET /repos/o/r/git/ref/heads/epic/3': ok({}, 404) };

test('a rerun without a PR refuses a claim commit that is not on the base of today, and writes nothing', async () => {
  for (const status of ['diverged', 'ahead']) {
    const { client, calls } = recordingClient({ ...rerunRoutes, ...goneEpic, [compareKey('main-sha')]: ok({ status }) });
    const outcome = await run(client);
    assert.equal(outcome.exitCode, EXIT_ERROR, status);
    assert.match(outcome.reason, /^issue\/7 was cut from parent-sha, which is not on main, .*would carry commits of another base/, status);
    assert.match(outcome.reason, /restore it and rerun claim.*git push origin --delete issue\/7`, then rerun claim$/, status);
    assert.equal(outcome.reason.includes('\n'), false, status);
    assert.deepEqual(mutationKeys(calls), [], status);
  }
});

test('a rerun without a PR continues when the parent is the base head or its ancestor', async () => {
  const createdEpic = { ...goneEpic, 'GET /repos/o/r/git/ref/heads/epic/3': ok({ object: { sha: 'epic-sha' } }) };
  const cases = [
    ['same head', {}, 'main-sha', 'identical', 'main'],
    ['base moved forward', {}, 'main-sha', 'behind', 'main'],
    ['epic/3 created from main after the claim', createdEpic, 'epic-sha', 'behind', 'epic/3'],
  ];
  for (const [name, routes, baseSha, status, baseName] of cases) {
    const { client, calls } = recordingClient({ ...rerunRoutes, ...routes, [compareKey(baseSha)]: ok({ status }) });
    assert.deepEqual(await run(client), { exitCode: EXIT_CLAIMED, pr: 12 }, name);
    assert.equal(bodyOf(calls, POST_PULL).base, baseName, name);
  }
});

test('a rerun without a PR that cannot read the parent or the comparison exits 1 and writes nothing', async () => {
  const cases = [
    ['unread commit', { [CLAIM_COMMIT]: ok({ message: 'failed' }, 500) }, /head commit claim-sha of issue\/7/],
    ['missing parent', { [CLAIM_COMMIT]: ok({ message: 'chore(claim): #7 [session w85-a1]' }) }, /parent of the claim commit of issue\/7/],
    ['unknown status', { [compareKey('main-sha')]: ok({ status: 'sideways' }) }, /comparison of main with parent-sha/],
    ['failed compare', { [compareKey('main-sha')]: ok({ message: 'failed' }, 500) }, /comparison of main with parent-sha.*500 failed/],
  ];
  for (const [name, routes, what] of cases) {
    const { client, calls } = recordingClient({ ...rerunRoutes, ...routes });
    await assert.rejects(run(client), (error) => {
      assert.ok(error instanceof GitHubError, name);
      assert.match(error.message, what, name);
      assert.match(error.message, /could not be read.*rerun claim/, name);
      return true;
    }, name);
    assert.deepEqual(mutationKeys(calls), [], name);
  }
});

test('AC2: a 422 on the ref exits 3 and makes no further call', async () => {
  const { client, calls } = recordingClient({ ...creationRoutes, [POST_REF]: ok({ message: 'Reference already exists' }, 422) });
  assert.equal((await run(client)).exitCode, EXIT_HELD);
  assert.equal(calls.at(-1).key, POST_REF);
});

test('AC2: any other rejected ref response (403) exits 3 and makes no further call', async () => {
  const { client, calls } = recordingClient({ ...creationRoutes, [POST_REF]: ok({ message: 'forbidden' }, 403) });
  assert.equal((await run(client)).exitCode, EXIT_HELD);
  assert.equal(calls.at(-1).key, POST_REF);
});

test('AC3: pointer comment, draft PR and PR claim comment follow in order, from the templates', async () => {
  const { client, calls } = recordingClient(creationRoutes);
  assert.deepEqual(await run(client), { exitCode: EXIT_CLAIMED, pr: 12 });
  assert.deepEqual(writeKeys(calls), [POST_COMMIT, POST_REF, POST_ISSUE_COMMENT, POST_PULL, POST_PR_COMMENT]);
  assert.equal(bodyOf(calls, POST_ISSUE_COMMENT).body, 'Claimed on `issue/7` by session w85-a1.\n<!-- groundwork:claim -->');
  assert.equal(bodyOf(calls, POST_PR_COMMENT).body, 'Claim: #7, session w85-a1.\n<!-- groundwork:claim -->');
  const pull = bodyOf(calls, POST_PULL);
  assert.deepEqual([pull.draft, pull.head, pull.base, pull.title], [true, 'issue/7', 'main', 'feat: Build the thing']);
  assert.match(pull.body, /^Closes #7$/m);
  assert.match(pull.body, /^## State {2}\(checkpoint 0 · 2026-11-20 10:05 · sonnet\/claude-code · session w85-a1\)$/m);
  assert.match(pull.body, /^In progress: claimed, nothing built yet$/m);
  assert.match(pull.body, /\n---\nAgent: sonnet\/claude-code · session w85-a1\n?$/);
  assert.equal(parseSections(pull.body).byName.State.includes('<'), false);
  assert.match(pull.body, /<command>/, 'worker-owned placeholders stay for the worker');
});

/** A project root that holds groundwork's templates beside a PR template of its own. */
async function projectRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'claim-project-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(path.join(ROOT, '.github', 'groundwork', 'templates'), path.join(root, '.github', 'groundwork', 'templates'), { recursive: true });
  await writeFile(path.join(root, '.github', 'pull_request_template.md'), '## What changed\n\n## Our checklist\n');
  return root;
}

test('a project that keeps its own PR template still gets the claim PR body from ours', async (t) => {
  const { client, calls } = recordingClient(creationRoutes);
  const loaded = await loadTemplates(await projectRoot(t));
  await runClaim({ client, repo: REPO, config: CONFIG, number: 7, session: SESSION, agent: AGENT, templates: loaded, now: NOW, findUnmetReadiness: READY });
  const { body } = bodyOf(calls, POST_PULL);
  for (const line of [/^Closes #7$/m, /^## State {2}\(checkpoint 0 /m, /^## Evidence$/m, /^## Review log$/m]) assert.match(body, line);
  assert.match(body, /\n---\nAgent: sonnet\/claude-code · session w85-a1\n?$/);
  assert.doesNotMatch(body, /What changed|Our checklist/);
});

test('a missing template refuses in one line that names the file and the next step', async (t) => {
  for (const name of ['claim-comment.md', 'pull-request.md']) {
    const root = await projectRoot(t);
    await rm(path.join(root, '.github', 'groundwork', 'templates', name), { force: true });
    const refusal = new RegExp('^claim: cannot read \\.github/groundwork/templates/' + name
      + ' \\(ENOENT\\), so nothing was written; [^\\n]*Next: [^\\n]*kit-version\\.txt, then rerun claim$');
    await assert.rejects(loadTemplates(root), (error) => error instanceof GitHubError && refusal.test(error.message), name);
  }
});

test('the claim command reads its templates before it asks GitHub for anything', async (t) => {
  const root = await projectRoot(t);
  await cp(path.join(ROOT, 'scripts'), path.join(root, 'scripts'), { recursive: true });
  await rm(path.join(root, '.github', 'groundwork', 'templates', 'pull-request.md'), { force: true });
  // Without a token the first request would refuse with another message.
  const env = { ...process.env, GH_TOKEN: '', GITHUB_ACTIONS: '', GITHUB_REPOSITORY: 'o/r' };
  const script = path.join(root, 'scripts', 'agent', 'claim.mjs');
  const { status, stderr } = spawnSync(process.execPath, [script, '7', '--session', SESSION, '--agent', AGENT], { env, encoding: 'utf8' });
  assert.equal(status, EXIT_ERROR);
  assert.match(stderr, /^claim: cannot read \.github\/groundwork\/templates\/pull-request\.md [^\n]*\n$/);
});

test('AC4: a rerun after a failed PR creation completes the missing steps with no second commit or ref', async () => {
  const { client, calls } = recordingClient({
    ...creationRoutes,
    [REF]: ok({ object: { sha: 'claim-sha' } }),
    [ISSUE_PULLS]: ok([]),
    ...ownClaim('main-sha'),
    [ISSUE_COMMENTS]: ok(POINTER),
  });
  assert.deepEqual(await run(client), { exitCode: EXIT_CLAIMED, pr: 12 });
  assert.deepEqual(writeKeys(calls), [POST_PULL, POST_PR_COMMENT]);
});

test('AC4: a rerun with everything in place, head moved past the claim commit, writes nothing', async () => {
  const { client, calls } = recordingClient({
    ...creationRoutes,
    [REF]: ok({ object: { sha: 'later-sha' } }),
    [ISSUE_PULLS]: ok([pullOf()]),
    [ISSUE_COMMENTS]: ok(POINTER),
    [PR_COMMENTS]: ok(PR_CLAIM),
  });
  assert.deepEqual(await run(client), { exitCode: EXIT_CLAIMED, pr: 12 });
  assert.deepEqual(writeKeys(calls), []);
  assert.deepEqual(baseReadKeys(calls), []);
});

test('a rerun where only the PR claim comment is missing posts just that', async () => {
  const { client, calls } = recordingClient({
    ...creationRoutes,
    [REF]: ok({ object: { sha: 'later-sha' } }),
    [ISSUE_PULLS]: ok([pullOf()]),
    [ISSUE_COMMENTS]: ok(POINTER),
    [PR_COMMENTS]: ok([]),
  });
  assert.deepEqual(await run(client), { exitCode: EXIT_CLAIMED, pr: 12 });
  assert.deepEqual(writeKeys(calls), [POST_PR_COMMENT]);
  assert.deepEqual(baseReadKeys(calls), []);
});

test('a fresh claim posts a new pointer even when an older claim left one', async () => {
  const { client, calls } = recordingClient({ ...creationRoutes, [ISSUE_COMMENTS]: ok(POINTER) });
  await run(client);
  assert.deepEqual(writeKeys(calls), [POST_COMMIT, POST_REF, POST_ISSUE_COMMENT, POST_PULL, POST_PR_COMMENT]);
});

test('a rerun posts the pointer unless it names this session', async () => {
  const rerun = {
    ...creationRoutes,
    [REF]: ok({ object: { sha: 'claim-sha' } }),
    [ISSUE_PULLS]: ok([]),
    ...ownClaim('main-sha'),
  };
  const other = recordingClient({ ...rerun, [ISSUE_COMMENTS]: ok(OTHER_POINTER) });
  await run(other.client);
  assert.equal(writeKeys(other.calls)[0], POST_ISSUE_COMMENT);
});

test('AC1: a task that fails the Definition of Ready exits 3 before any write and names the unmet item', async () => {
  const { client, calls } = recordingClient(creationRoutes);
  const outcome = await run(client, async () => ({ code: 'blocked', reason: 'blocked by #5' }));
  assert.deepEqual(outcome, { exitCode: EXIT_HELD, reason: '#7 is not ready (blocked): blocked by #5' });
  assert.deepEqual(writeKeys(calls), []);
});

test('AC1: a rerun by the owning session skips the readiness check, since its own claim makes the task not ready', async () => {
  const { client } = recordingClient({
    ...creationRoutes,
    [REF]: ok({ object: { sha: 'claim-sha' } }),
    [ISSUE_PULLS]: ok([]),
    ...ownClaim('main-sha'),
  });
  const outcome = await run(client, async () => ({ code: 'claimed', reason: 'unreachable' }));
  assert.equal(outcome.exitCode, EXIT_CLAIMED);
});

test('an Epic, an untyped issue, a closed issue or a PR number exits 3 before any write', async () => {
  const targets = [{ type: { name: 'Epic' } }, { type: null }, { type: { name: 'Feature' }, state: 'closed' }, { type: { name: 'Feature' }, pull_request: {} }];
  for (const fields of targets) {
    const issue = { number: 7, title: 'T', ...fields };
    const { client, calls } = recordingClient({ ...creationRoutes, 'GET /repos/o/r/issues/7': ok(issue) });
    assert.equal((await run(client)).exitCode, EXIT_HELD);
    assert.deepEqual(writeKeys(calls), []);
  }
});

test('a PR with this session\'s footer by another author or from another repo is not ours (exit 3)', async () => {
  const spoofs = [pullOf({ user: { login: 'mallory' } }), pullOf({ head: { ref: 'issue/7', repo: { full_name: 'mallory/r' } } })];
  for (const spoof of spoofs) {
    const { client, calls } = recordingClient({
      ...creationRoutes,
      [REF]: ok({ object: { sha: 'other-sha' } }),
      [ISSUE_PULLS]: ok([spoof]),
      'GET /repos/o/r/git/commits/other-sha': ok({ message: 'chore(claim): #7 [session someone-else]' }),
    });
    assert.equal((await run(client)).exitCode, EXIT_HELD);
    assert.deepEqual(writeKeys(calls), []);
  }
});

test('another session\'s footer over a moved head is held (exit 3)', async () => {
  const { client, calls } = recordingClient({
    ...creationRoutes,
    [REF]: ok({ object: { sha: 'later-sha' } }),
    [ISSUE_PULLS]: ok([pullOf({ body: `body\n\n${foreignFooter}\n` })]),
    [PR_COMMENTS]: ok([]),
  });
  assert.equal((await run(client)).exitCode, EXIT_HELD);
  assert.deepEqual(writeKeys(calls), []);
});

test('a transport failure on the ref POST propagates (exit 1), with nothing written after it', async () => {
  const { client, calls } = recordingClient(creationRoutes);
  const failing = {
    ...client,
    request: (method, path, options) => (path.endsWith('/git/refs')
      ? Promise.reject(new GitHubError('network down'))
      : client.request(method, path, options)),
  };
  await assert.rejects(run(failing), GitHubError);
  assert.deepEqual(writeKeys(calls), [POST_COMMIT]);
});

test('a comment template with an unknown placeholder or a missing section refuses before any write', async () => {
  const unknown = { ...templates, claimComment: templates.claimComment.replace('<session>.', '<session> <pr>.') };
  const missing = { ...templates, claimComment: templates.claimComment.replace('## PR claim', '## Renamed') };
  for (const broken of [unknown, missing]) {
    const { client, calls } = recordingClient(creationRoutes);
    await assert.rejects(runClaim({ client, repo: REPO, config: CONFIG, number: 7, session: SESSION, agent: AGENT, templates: broken, now: NOW, findUnmetReadiness: READY }), GitHubError);
    assert.deepEqual(writeKeys(calls), []);
  }
});

test('an issue title with a closing reference becomes a fixed PR summary', async () => {
  const issue = { number: 7, title: 'Fix #45 and resolves wimdotgg/groundwork#3', type: { name: 'Bug' } };
  const { client, calls } = recordingClient({ ...creationRoutes, 'GET /repos/o/r/issues/7': ok(issue) });
  await run(client);
  assert.equal(bodyOf(calls, POST_PULL).title, 'fix: work on #7');
});

test('AC8: a Conventional type already in the issue title is not doubled in the PR title', async () => {
  for (const issueTitle of ['feat: add slugify module', 'feat(x): add slugify module']) {
    const issue = { number: 7, title: issueTitle, type: { name: 'Feature' } };
    const { client, calls } = recordingClient({ ...creationRoutes, 'GET /repos/o/r/issues/7': ok(issue) });
    await run(client);
    assert.equal(bodyOf(calls, POST_PULL).title, 'feat: add slugify module', issueTitle);
  }
});

test('AC8: a breaking marker in the issue title survives into the PR title', async () => {
  const issue = { number: 7, title: 'feat(x)!: drop the old API', type: { name: 'Feature' } };
  const { client, calls } = recordingClient({ ...creationRoutes, 'GET /repos/o/r/issues/7': ok(issue) });
  await run(client);
  assert.equal(bodyOf(calls, POST_PULL).title, 'feat!: drop the old API');
});

test('an existing ref claimed by another session is held (exit 3) with no write', async () => {
  const { client, calls } = recordingClient({
    ...creationRoutes,
    [REF]: ok({ object: { sha: 'other-sha' } }),
    [ISSUE_PULLS]: ok([]),
    'GET /repos/o/r/git/commits/other-sha': ok({ message: 'chore(claim): #7 [session someone-else]' }),
  });
  assert.equal((await run(client)).exitCode, EXIT_HELD);
  assert.deepEqual(writeKeys(calls), []);
});

test('AC5: a session holding a draft PR on another issue is refused with exit 1 before any other call', async () => {
  const held = pullOf({ number: 20, head: { ref: 'issue/9', repo: { full_name: 'o/r' } } });
  const { client, calls } = recordingClient({ [OPEN_PULLS]: ok([held]) });
  const outcome = await run(client);
  assert.equal(outcome.exitCode, EXIT_ERROR);
  assert.match(outcome.reason, /already holds draft PR #20/);
  assert.deepEqual(calls, [], 'no request beyond the draft PR listing (paginate)');
});

const OWN_UNREADABLE = [
  ['the first of two visible footers', `${FOOTER}\n${foreignFooter}`],
  ['the second of two visible footers', `${foreignFooter}\n${FOOTER}`],
  ['behind an unclosed comment', `${foreignFooter}\n<!-- open\n${FOOTER}`],
  ['behind an unclosed fence', `${foreignFooter}\n\`\`\`\n${FOOTER}`],
];

test('a draft whose unreadable footer names this session is held, with the repair', async () => {
  for (const [name, body] of OWN_UNREADABLE) {
    const held = pullOf({ number: 20, head: { ref: 'issue/9', repo: { full_name: 'o/r' } }, body });
    const { client, calls } = recordingClient({ [OPEN_PULLS]: ok([held]) });
    const outcome = await run(client);
    assert.equal(outcome.exitCode, EXIT_ERROR, name);
    assert.match(outcome.reason, /holds draft PR #20;.*PR #20 has .*footer.*gh pr edit 20 --body-file <file>/, name);
    assert.deepEqual(calls, [], name);
  }
});

test('a session named only in a quoted footer can claim', async () => {
  for (const quote of [`<!--\n${FOOTER}\n-->`, `\`\`\`\n${FOOTER}\n\`\`\``]) {
    const other = pullOf({ number: 20, head: { ref: 'issue/9', repo: { full_name: 'o/r' } }, body: `${quote}\n${foreignFooter}` });
    const { client } = recordingClient({ ...creationRoutes, [OPEN_PULLS]: ok([other]) });
    assert.equal((await run(client)).exitCode, EXIT_CLAIMED, quote);
  }
});

test('AC5: another session\'s draft PR and this session\'s ready PR do not block the claim', async () => {
  const others = [
    pullOf({ number: 20, head: { ref: 'issue/9', repo: { full_name: 'o/r' } }, body: `x\n\n${foreignFooter}\n` }),
    pullOf({ number: 21, draft: false, head: { ref: 'issue/8', repo: { full_name: 'o/r' } } }),
  ];
  const { client } = recordingClient({ ...creationRoutes, [OPEN_PULLS]: ok(others) });
  assert.equal((await run(client)).exitCode, EXIT_CLAIMED);
});

test('a released draft with this session\'s footer does not block the claim', async () => {
  const released = pullOf({ number: 20, head: { ref: 'issue/9', repo: { full_name: 'o/r' } }, body: `x\n<!-- groundwork:released -->\n\n${FOOTER}\n` });
  const { client } = recordingClient({ ...creationRoutes, [OPEN_PULLS]: ok([released]) });
  assert.equal((await run(client)).exitCode, EXIT_CLAIMED);
});

test('the limit comes from config.limits.tasksPerWorker', async () => {
  const held = pullOf({ number: 20, head: { ref: 'issue/9', repo: { full_name: 'o/r' } } });
  const { client } = recordingClient({ ...creationRoutes, [OPEN_PULLS]: ok([held]) });
  const roomy = { ...CONFIG, limits: { tasksPerWorker: 2 } };
  const outcome = await runClaim({ client, repo: REPO, config: roomy, number: 7, session: SESSION, agent: AGENT, templates, now: NOW, findUnmetReadiness: READY });
  assert.equal(outcome.exitCode, EXIT_CLAIMED);
});

const PATCH_REF = 'PATCH /repos/o/r/git/refs/heads/issue/7';
const PATCH_PULL = 'PATCH /repos/o/r/pulls/12';
const HEAD_COMMIT = 'GET /repos/o/r/git/commits/head-sha';
const OLD_FOOTER = '---\nAgent: a/b · session old-1';
const STALE_PULL = pullOf({ created_at: '2026-11-20T05:00:00Z', body: `body\n\n${OLD_FOOTER}\n` });
const mutationKeys = (calls) => calls.filter((call) => !call.key.startsWith('GET ')).map((call) => call.key);

const takeoverRoutes = {
  [OPEN_PULLS]: ok([]),
  'GET /repos/o/r/issues/7': ok({ number: 7, title: 'Build the thing', type: { name: 'Feature' } }),
  [REF]: ok({ object: { sha: 'head-sha' } }),
  [ISSUE_PULLS]: ok([STALE_PULL]),
  [PR_COMMENTS]: ok([{ user: { login: AGENT_LOGIN }, created_at: '2026-11-20T05:10:00Z', body: 'Claim: #7, session old-1.' }]),
  [HEAD_COMMIT]: ok({ tree: { sha: 'head-tree' }, message: 'feat: work', committer: { date: '2026-11-20T08:00:00Z' } }),
  [POST_COMMIT]: ok({ sha: 'takeover-sha' }, 201),
  [PATCH_REF]: ok({}, 200),
  [PATCH_PULL]: ok({}, 200),
  [POST_PR_COMMENT]: ok({}, 201),
};

test('AC1: an expired draft is taken over: commit on the observed head, then the ref update, body and comment', async () => {
  const { client, calls } = recordingClient(takeoverRoutes);
  assert.deepEqual(await run(client), { exitCode: EXIT_CLAIMED, pr: 12, mode: 'takeover' });
  assert.deepEqual(mutationKeys(calls), [POST_COMMIT, PATCH_REF, PATCH_PULL, POST_PR_COMMENT]);
  assert.deepEqual(bodyOf(calls, POST_COMMIT), { message: 'chore(claim): #7 takeover [session w85-a1]', tree: 'head-tree', parents: ['head-sha'] });
  assert.deepEqual(bodyOf(calls, PATCH_REF), { sha: 'takeover-sha', force: false });
  assert.deepEqual(baseReadKeys(calls), []);
});

test('AC1: a draft with the released marker is taken over although its lease is fresh', async () => {
  const released = pullOf({ body: `body\n<!-- groundwork:released -->\n\n${OLD_FOOTER}\n` });
  const { client } = recordingClient({ ...takeoverRoutes, [ISSUE_PULLS]: ok([released]), [PR_COMMENTS]: ok([]) });
  assert.equal((await run(client)).mode, 'takeover');
});

test('AC1: a released PR carrying this session\'s own footer is still taken over', async () => {
  const released = pullOf({ body: `body\n<!-- groundwork:released -->\n\n${FOOTER}\n` });
  const { client } = recordingClient({ ...takeoverRoutes, [ISSUE_PULLS]: ok([released]), [PR_COMMENTS]: ok([]) });
  assert.equal((await run(client)).mode, 'takeover');
});

test('AC1: a non-candidate exits 3 with no write', async () => {
  const freshAgentComment = [{ user: { login: AGENT_LOGIN }, created_at: '2026-11-20T09:30:00Z', body: 'Checkpoint 1' }];
  const outsiderComment = [{ user: { login: 'mallory' }, created_at: '2026-11-20T10:00:00Z', body: 'bump' }];
  const releasedBody = `x\n<!-- groundwork:released -->\n\n${OLD_FOOTER}\n`;
  const cases = {
    'ready PR': { pulls: [{ ...STALE_PULL, draft: false }] },
    'needs-decision label': { pulls: [{ ...STALE_PULL, labels: [{ name: 'needs-decision' }] }] },
    'released but needs-decision': { pulls: [{ ...STALE_PULL, body: releasedBody, labels: [{ name: 'needs-decision' }] }] },
    'fresh lease from a recent agent comment': { pulls: [STALE_PULL], comments: freshAgentComment },
    'no PR on the branch': { pulls: [] },
  };
  for (const [name, { pulls, comments }] of Object.entries(cases)) {
    const { client, calls } = recordingClient({ ...takeoverRoutes, [ISSUE_PULLS]: ok(pulls), ...(comments && { [PR_COMMENTS]: ok(comments) }) });
    assert.equal((await run(client)).exitCode, EXIT_HELD, name);
    assert.deepEqual(mutationKeys(calls), [], name);
  }
  const outsider = recordingClient({ ...takeoverRoutes, [PR_COMMENTS]: ok(outsiderComment) });
  assert.equal((await run(outsider.client)).mode, 'takeover', 'a comment by another author does not renew the lease');
});

test('a quoted released marker neither releases another draft nor enables takeover', async () => {
  const other = pullOf({ number: 21, head: { ref: 'issue/8', repo: { full_name: 'o/r' } }, body: `x \`<!-- groundwork:released -->\`\n${FOOTER}` });
  const held = recordingClient({ [OPEN_PULLS]: ok([other]) });
  assert.equal((await run(held.client)).exitCode, EXIT_ERROR);
  const quoted = pullOf({ body: `body \`<!-- groundwork:released -->\`\n${OLD_FOOTER}` });
  const comments = [{ user: { login: AGENT_LOGIN }, created_at: NOW.toISOString() }];
  const { client, calls } = recordingClient({ ...takeoverRoutes, [ISSUE_PULLS]: ok([quoted]), [PR_COMMENTS]: ok(comments) });
  assert.equal((await run(client)).exitCode, EXIT_HELD);
  assert.deepEqual(mutationKeys(calls), []);
});

test('a live PR with an unreadable footer exits 1 with its repair, a readable foreign one exits 3', async () => {
  const comments = [{ user: { login: AGENT_LOGIN }, created_at: NOW.toISOString() }];
  const labelled = { number: 7, title: 'Build the thing', type: { name: 'Feature' }, labels: [{ name: 'needs-decision' }] };
  const unreadable = `${OLD_FOOTER}\n${FOOTER}`;
  const takeover = ok({ tree: { sha: 'head-tree' }, message: 'chore(claim): #7 takeover [session other]', committer: { date: NOW.toISOString() } });
  const cases = [
    ['fresh lease', unreadable, { [PR_COMMENTS]: ok(comments) }, EXIT_ERROR],
    ['needs-decision', unreadable, { 'GET /repos/o/r/issues/7': ok(labelled) }, EXIT_ERROR],
    ['recent takeover', unreadable, { [HEAD_COMMIT]: takeover }, EXIT_HELD],
    ['readable', OLD_FOOTER, { [PR_COMMENTS]: ok(comments) }, EXIT_HELD],
  ];
  for (const [name, body, routes, exitCode] of cases) {
    const pull = pullOf({ created_at: STALE_PULL.created_at, body });
    const { client, calls } = recordingClient({ ...takeoverRoutes, [ISSUE_PULLS]: ok([pull]), ...routes });
    const outcome = await run(client);
    assert.equal(outcome.exitCode, exitCode, name);
    assert.deepEqual(mutationKeys(calls), [], name);
    if (exitCode === EXIT_HELD) continue;
    assert.match(outcome.reason, /PR #12 has 2 visible Agent footers.*gh pr edit 12 --body-file <file>/, name);
  }
});

test('AC2: a rejected ref update (422, 403 or a non-200 success) exits 3, posts nothing and changes no PR', async () => {
  for (const response of [ok({ message: 'Update is not a fast forward' }, 422), ok({ message: 'forbidden' }, 403), ok({}, 201)]) {
    const { client, calls } = recordingClient({ ...takeoverRoutes, [PATCH_REF]: response });
    assert.equal((await run(client)).exitCode, EXIT_HELD, String(response.status));
    assert.deepEqual(mutationKeys(calls), [POST_COMMIT, PATCH_REF], String(response.status));
  }
});

test('AC2: a transport failure on the ref update propagates (exit 1) with nothing posted', async () => {
  const { client, calls } = recordingClient(takeoverRoutes);
  const failing = {
    ...client,
    request: (method, path, options) => (method === 'PATCH' && path.includes('/git/refs/')
      ? Promise.reject(new GitHubError('network down'))
      : client.request(method, path, options)),
  };
  await assert.rejects(run(failing), GitHubError);
  assert.deepEqual(mutationKeys(calls), [POST_COMMIT]);
});

test('AC3: the winner drops the released marker, owns the footer as the last line and posts the takeover comment', async () => {
  const released = pullOf({ body: `Closes #7\n\n## State\nDone: x\n<!-- groundwork:released -->\n\n${OLD_FOOTER}\n` });
  const { client, calls } = recordingClient({ ...takeoverRoutes, [ISSUE_PULLS]: ok([released]), [PR_COMMENTS]: ok([]) });
  await run(client);
  const { body } = bodyOf(calls, PATCH_PULL);
  assert.equal(body.includes('groundwork:released'), false);
  assert.equal(body, `Closes #7\n\n## State\nDone: x\n\n---\nAgent: ${AGENT} · session ${SESSION}\n`);
  assert.equal(bodyOf(calls, POST_PR_COMMENT).body, 'Takeover: #7, session w85-a1, previous session old-1.\n<!-- groundwork:takeover -->');
});

test('AC3: a body without a footer gets one appended, and an unreadable previous session reads as unknown', async () => {
  const bare = pullOf({ created_at: '2026-11-20T05:00:00Z', body: 'Closes #7' });
  const { client, calls } = recordingClient({ ...takeoverRoutes, [ISSUE_PULLS]: ok([bare]), [PR_COMMENTS]: ok([]) });
  await run(client);
  assert.equal(bodyOf(calls, PATCH_PULL).body, `Closes #7\n\n${FOOTER}\n`);
  assert.match(bodyOf(calls, POST_PR_COMMENT).body, /previous session unknown\./);
});

test('AC3: an Agent line without a --- break is not a footer, so the new footer is appended under a break', async () => {
  const unbroken = pullOf({ created_at: '2026-11-20T05:00:00Z', body: 'Closes #7\nAgent: a/b · session old-1\n' });
  const { client, calls } = recordingClient({ ...takeoverRoutes, [ISSUE_PULLS]: ok([unbroken]), [PR_COMMENTS]: ok([]) });
  await run(client);
  assert.equal(bodyOf(calls, PATCH_PULL).body, `Closes #7\nAgent: a/b · session old-1\n\n${FOOTER}\n`);
  assert.match(bodyOf(calls, POST_PR_COMMENT).body, /previous session unknown\./);
});

test('takeover rewrites readable bodies and repairs hidden-footer refusals end to end', async () => {
  const originalFooter = '---\nAgent: sonnet/claude-code · session w87-a1';
  const originalBody = [
    'Closes #87', '', '## Summary', '- Problem: x', '',
    '## State  (checkpoint 2 · 2026-11-20 10:00 · sonnet/claude-code · session w87-a1)',
    'Done:        none', 'Open:        none', '', originalFooter, '',
  ].join('\n');
  const oldFooter = originalFooter.replace('w87-a1', 'old-1');
  const olderFooter = originalFooter.replace('w87-a1', 'older-1');
  const marker = '<!-- groundwork:released -->';
  const multiline = [
    '<!-- first', 'second', 'third -->', '```', 'fenced', '```', 'text after', '', '---', `Agent: ${AGENT} · session old-1`,
  ].join('\n');
  const cases = [
    {
      name: 'comment above', kind: 'comment', line: 10,
      body: originalBody.replace(originalFooter, `<!-- hidden\n${oldFooter}`),
      repair: (text) => text.replace('<!-- hidden\n', '<!-- hidden\n-->\n'),
    },
    { name: 'two visible footers', body: originalBody.replace(originalFooter, `${oldFooter}\n${olderFooter}`) },
    {
      name: 'comment below', kind: 'comment', line: 13,
      body: `${originalBody.replace(originalFooter, oldFooter)}\n<!-- forgotten`,
      repair: (text) => text.replace('<!-- forgotten', '<!-- forgotten -->'),
    },
    { name: 'closed comment below', body: `${originalBody.replace(originalFooter, oldFooter)}\n<!--\nclosed\n-->` },
    { name: 'closed comment with a rule', body: `${originalBody.replace(originalFooter, oldFooter)}\n<!--\n ---\n-->` },
    {
      name: 'unclosed fence', kind: 'code fence', line: 4,
      body: `Closes #7\n${OLD_FOOTER}\n\`\`\`\nkeep`,
      repair: (text) => text.replace('keep', 'keep\n```'),
    },
    { name: 'text below', body: `Closes #7\n${OLD_FOOTER}\nkeep this text` },
    { name: 'two footers, each under its own break', body: `Closes #7\n${OLD_FOOTER}\n${OLD_FOOTER}` },
    { name: 'multiline comment and fence', body: multiline, expected: `${multiline.replace('old-1', SESSION)}\n` },
    { name: 'spaced footer break', body: 'Closes #7\n--- ' },
    { name: 'comment touches session', body: 'Closes #87\n---\nAgent: a/b · session old-1<!-- Closes #9 -->' },
    { name: 'split footer', body: 'Closes #7\n---\nAgent: a/b <!-- k -->· session old-1' },
    { name: 'two markers', body: `<!-- open\n${marker}\ntext\n${marker}\n${OLD_FOOTER}` },
    { name: 'quoted opener below live marker', body: `${marker}\nCloses #7\n## Review log\n- \`<!--\`\n\n${OLD_FOOTER}` },
    { name: 'quoted marker and closed comment', body: `${marker}\nCloses #7\nGotchas: \`${marker}\`\n${OLD_FOOTER}\n<!-- closed -->` },
  ];
  for (const { name, kind, line, body, repair, expected } of cases) {
    const candidate = pullOf({ created_at: STALE_PULL.created_at, body });
    const first = recordingClient({ ...takeoverRoutes, [ISSUE_PULLS]: ok([candidate]) });
    const outcome = await run(first.client);
    if (!repair) {
      assert.deepEqual(outcome, { exitCode: EXIT_CLAIMED, pr: 12, mode: 'takeover' }, name);
      const rewritten = bodyOf(first.calls, PATCH_PULL).body;
      assert.equal(parseFooter(rewritten)?.session, SESSION, name);
      if (expected) assert.equal(rewritten, expected, name);
      assert.deepEqual(findClosingRefs(rewritten), findClosingRefs(body), name);
      continue;
    }
    assert.equal(outcome.exitCode, EXIT_ERROR, name);
    assert.deepEqual(mutationKeys(first.calls), [], name);
    const closer = kind === 'comment' ? '-->' : 'the closing fence';
    assert.match(outcome.reason, new RegExp(`PR #12.*unclosed ${kind} starting on body line ${line} `), name);
    assert.ok(outcome.reason.includes(`would hide the new footer; close it with ${closer} directly after the text it belongs to`), name);
    assert.ok(outcome.reason.includes('node scripts/agent/token.mjs exec -- gh pr view 12 --json body --jq .body'), name);
    assert.ok(outcome.reason.includes('node scripts/agent/token.mjs exec -- gh pr edit 12 --body-file <file>'), name);
    assert.ok(outcome.reason.endsWith('then rerun claim'), name);
    assert.equal(outcome.reason.includes('\n'), false, name);
    candidate.body = repair(candidate.body);
    const second = recordingClient({ ...takeoverRoutes, [ISSUE_PULLS]: ok([candidate]) });
    assert.deepEqual(await run(second.client), { exitCode: EXIT_CLAIMED, pr: 12, mode: 'takeover' }, name);
    assert.equal(parseFooter(bodyOf(second.calls, PATCH_PULL).body)?.session, SESSION, name);
  }
});

test('a needs-decision label on the issue blocks takeover of an expired draft', async () => {
  const labelled = { number: 7, title: 'Build the thing', type: { name: 'Feature' }, labels: [{ name: 'needs-decision' }] };
  const { client, calls } = recordingClient({ ...takeoverRoutes, 'GET /repos/o/r/issues/7': ok(labelled) });
  assert.equal((await run(client)).exitCode, EXIT_HELD);
  assert.deepEqual(mutationKeys(calls), []);
});

test('a head that is another session\'s takeover commit decides takeover by its age (2 minutes held, 20 minutes taken over)', async () => {
  const takeoverHead = (date, session = 'rival-1') => ok({
    tree: { sha: 'head-tree' }, message: `chore(claim): #7 takeover [session ${session}]`, committer: { date },
  });
  const cases = [
    ['2026-11-20T10:03:30Z', 'rival-1', EXIT_HELD],
    ['2026-11-20T09:45:30Z', 'rival-1', EXIT_CLAIMED],
    ['2026-11-20T10:03:30Z', SESSION, EXIT_CLAIMED],
  ];
  for (const [date, session, expected] of cases) {
    const { client, calls } = recordingClient({ ...takeoverRoutes, [HEAD_COMMIT]: takeoverHead(date, session) });
    assert.equal((await run(client)).exitCode, expected, `${date} ${session}`);
    if (expected === EXIT_HELD) assert.deepEqual(mutationKeys(calls), []);
  }
  const undated = recordingClient({ ...takeoverRoutes, [HEAD_COMMIT]: ok({ tree: { sha: 't' }, message: 'chore(claim): #7 takeover [session rival-1]' }) });
  assert.equal((await run(undated.client)).exitCode, EXIT_HELD, 'a missing date counts as recent');
});

test('AC4: no request in the takeover path sends force true, and the ref update sends force false', async () => {
  const { client, calls } = recordingClient(takeoverRoutes);
  await run(client);
  for (const call of calls) assert.equal(JSON.stringify(call.body ?? {}).includes('"force":true'), false, call.key);
  assert.equal(calls.filter((call) => call.body && 'force' in call.body).length, 1);
  assert.equal(bodyOf(calls, PATCH_REF).force, false);
});

test('a takeover comment template without its section refuses before the lock is taken', async () => {
  const broken = { ...templates, claimComment: templates.claimComment.replace('## PR takeover', '## Renamed') };
  const { client, calls } = recordingClient(takeoverRoutes);
  await assert.rejects(runClaim({ client, repo: REPO, config: CONFIG, number: 7, session: SESSION, agent: AGENT, templates: broken, now: NOW, findUnmetReadiness: READY }), GitHubError);
  assert.deepEqual(mutationKeys(calls), []);
});

const TYPE_LABELS = Object.fromEntries(['Epic', 'Feature', 'Bug', 'Chore', 'Spike'].map((type) => [`type:${type.toLowerCase()}`, type]));
const LABEL_CONFIG = { ...CONFIG, issueTypeLabels: TYPE_LABELS };
const native = (name) => ({ type: { name } });
const marked = (name) => ({ type: null, labels: [{ name: `type:${name.toLowerCase()}` }] });
const TWO_LABELS = { type: null, labels: [{ name: 'type:bug' }, { name: 'type:chore' }] };
const NOT_CLAIMABLE = '#7 is not a claimable issue (a PR, closed, or without a claimable type)';
const epicChild = (issue, epicType) => ({
  ...creationRoutes,
  'GET /repos/o/r/issues/7': ok({ number: 7, title: 'Build the thing', ...issue }),
  'GET /repos/o/r/issues/7/parent': ok({ number: 3, repository_url: 'https://api.github.com/repos/o/r', ...epicType }),
  'GET /repos/o/r/git/ref/heads/epic/3': ok({ object: { sha: 'epic-sha' } }),
  'GET /repos/o/r/git/commits/epic-sha': ok({ tree: { sha: 'epic-tree' } }),
});

for (const [type, prefix] of [['Feature', 'feat'], ['Bug', 'fix'], ['Chore', 'chore'], ['Spike', 'docs(spike)']]) {
  test(`#413 AC1: a label-marked ${type} under a label-marked Epic claims like the native pair`, async () => {
    const runs = [];
    for (const [config, typed] of [[CONFIG, native], [LABEL_CONFIG, native], [LABEL_CONFIG, marked]]) {
      const { client, calls } = recordingClient(epicChild(typed(type), typed('Epic')));
      runs.push({ outcome: await run(client, READY, config), calls });
    }
    assert.deepEqual(runs[0].outcome, { exitCode: EXIT_CLAIMED, pr: 12 });
    const { title, base } = bodyOf(runs[0].calls, POST_PULL);
    assert.deepEqual([title, base], [`${prefix}: Build the thing`, 'epic/3']);
    assert.deepEqual(runs[1], runs[0]);
    assert.deepEqual(runs[2], runs[0]);
  });
}

for (const [name, conflict] of [['a native type outside the five', native('Initiative')], ['two type labels', TWO_LABELS]]) {
  for (const [number, issue, epicType] of [[7, conflict, marked('Epic')], [3, marked('Feature'), conflict]]) {
    test(`#413 AC1: ${name} on #${number} exits 3 with the conflict and writes nothing`, async () => {
      const { client, calls } = recordingClient(epicChild(issue, epicType));
      const { exitCode, reason } = await run(client, READY, LABEL_CONFIG);
      assert.equal(exitCode, EXIT_HELD);
      assert.ok(reason.startsWith(`${NOT_CLAIMABLE}: issue #${number} has `), reason);
      assert.deepEqual(mutationKeys(calls), []);
    });
  }
}

test('#413 AC1: a conflict found by the readiness check exits 3 and writes nothing', async () => {
  const { client, calls } = recordingClient(creationRoutes);
  const conflict = async () => { throw new IssueTypeError('conflict'); };
  assert.deepEqual(await run(client, conflict), { exitCode: EXIT_HELD, reason: `${NOT_CLAIMABLE}: conflict` });
  assert.deepEqual(mutationKeys(calls), []);
});

test('#413 AC1: typeless, label-marked Epic, closed and PR issues keep the exact refusal', async () => {
  for (const issue of [{ type: null }, marked('Epic'), { ...TWO_LABELS, state: 'closed' }, { ...TWO_LABELS, pull_request: {} }]) {
    const { client, calls } = recordingClient(epicChild(issue, marked('Epic')));
    assert.deepEqual(await run(client, READY, LABEL_CONFIG), { exitCode: EXIT_HELD, reason: NOT_CLAIMABLE });
    assert.deepEqual(mutationKeys(calls), []);
  }
});

test('#414 AC7: a baselined issue is refused before its type is resolved and before any write, its stale draft PR included', async () => {
  const task = ok({ number: 7, title: 'Build the thing', type: { name: 'Task' } });
  const { client, calls } = recordingClient({ ...takeoverRoutes, 'GET /repos/o/r/issues/7': task });
  const adoption = { adopted: true, adoptedAt: Date.parse('2026-02-01T00:00:00Z'), baselined: new Set([7]) };
  const config = { ...CONFIG, issueTypeLabels: { 'type:feature': 'Feature' } };
  const outcome = await runClaim({
    client, repo: REPO, config, number: 7, session: SESSION, agent: AGENT, templates, now: NOW, findUnmetReadiness: READY, adoption,
  });
  assert.equal(outcome.exitCode, EXIT_HELD);
  assert.match(outcome.reason, /^#7 is in the adoption baseline.*pick-up --issue 7/);
  assert.deepEqual(calls.filter((call) => !call.key.startsWith('GET ')), []);
});
