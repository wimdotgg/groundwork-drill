import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createClient } from '../lib/github.mjs';
import { previewInstall, refusalText } from './install-preview.mjs';
import { commitInstall, readInstall } from './install-write.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TEMP = mkdtempSync(path.join(os.tmpdir(), 'gw-write-'));
after(() => rmSync(TEMP, { recursive: true, force: true, maxRetries: 5 }));
const DAY_1 = '2026-01-01T00:00:00Z';
const NOW = new Date('2026-02-01T00:00:00Z');
const AGENT = 'wimdotgg-agent[bot]';
const AGENT_MAIL = `1+${AGENT}@users.noreply.github.com`;
const BRANCH = 'refs/heads/issue/9';
const git = async (cwd, ...args) => (await promisify(execFile)('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args],
  { cwd, maxBuffer: Infinity })).stdout.trim();
let sequence = 0;

// The real kit, with a wrapper that needs no App: it sets the real child environment and stops on demand.
const KIT = path.join(TEMP, 'kit');
await git(TEMP, 'clone', '-q', '--no-tags', ROOT, KIT);
writeFileSync(path.join(KIT, 'scripts/agent/token.mjs'), `import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { buildChildEnv } from ${JSON.stringify(new URL('../agent/token.mjs', import.meta.url).href)};
const target = process.env.GITHUB_REPOSITORY;
const base = ${JSON.stringify(`${TEMP.replaceAll('\\', '/')}/`)} + target.split('/')[1];
const args = process.argv.slice(4);
if (existsSync(base + '.stop-commit')) { console.error('stopped at commit'); process.exit(1); }
appendFileSync(base + '.log', 'commit\\n');
const env = buildChildEnv({ baseEnv: process.env, token: 't', slug: 'wimdotgg-agent', botId: 1, execPath: 'node', scriptPath: 'token.mjs' });
process.exitCode = spawnSync(args[0], args.slice(1), { env, stdio: 'inherit' }).status;
`);
// Fewer files to write in every test.
await git(KIT, 'rm', '-rqf', '--ignore-unmatch', '*.test.mjs', '*/fixtures/*', 'docs', '.claude/skills', 'scripts/gate', 'scripts/human', 'scripts/admin');
await git(KIT, 'commit', '-qam', 'wrapper');
await git(KIT, 'tag', 'v9.9.9');

/** A project of its own per call: a clone, and a bare repository in the place of GitHub. */
async function scratchShop(files = { 'a.txt': 'a\n' }) {
  const name = `shop${sequence += 1}`;
  const dir = path.join(TEMP, name);
  await git(TEMP, 'init', '-q', '-b', 'main', dir);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
    // An old time, so git trusts its index and does not convert the file again.
    utimesSync(path.join(dir, file), NOW, NOW);
  }
  // The bytes as they are, also where .gitattributes would convert them.
  await git(dir, '-c', 'attr.tree=4b825dc642cb6eb9a060e54bf8d69288fbee4904', 'add', '-A');
  await git(dir, 'commit', '-qm', 'x');
  await git(TEMP, 'clone', '-q', '--bare', dir, `${dir}.git`);
  await git(dir, 'remote', 'add', 'origin', `git@github.com:acme/${name}.git`);
  return { dir, remote: `${dir}.git`, target: `acme/${name}`, head: await git(dir, 'rev-parse', 'HEAD'),
    decisions: path.join(KIT, `.artifacts/adoption/acme-${name}.json`) };
}

async function rowsOf(dir, commit) {
  const row = /^(?<mode>\d+) (?<type>\w+) (?<sha>\w+)\t(?<path>.*)$/;
  return (await git(dir, 'ls-tree', '-r', '-t', commit)).split('\n').map((line) => row.exec(line).groups);
}

/** GitHub as far as the install needs it; the bare repository answers for the branches. */
function clientOf(shop) {
  const base = `/repos/${shop.target}`;
  const setup = { number: 9, state: 'open', body: '', created_at: DAY_1, labels: [], user: { login: 'x' }, sub_issues_summary: { total: 0 } };
  const fixed = {
    '': { full_name: shop.target, default_branch: 'main', visibility: 'public', owner: { type: 'Organization' }, description: null },
    '/repos/wimdotgg/groundwork/git/trees/HEAD': { truncated: false, tree: [{ path: 'AGENTS.md', type: 'blob', mode: '100644', sha: 'x' }] },
    '/issues': [setup], '/labels': [{ name: 'type:chore' }, { name: 'type:bug' }], '/tags': [], [`/users/${AGENT}`]: { id: 1 }, '/pulls': [],
  };
  const read = async (route) => {
    if (route in fixed) return fixed[route];
    if (route === '/branches/main') return { commit: { sha: await git(shop.remote, 'rev-parse', 'main') } };
    return route === '/git/trees/main' ? { truncated: false, tree: await rowsOf(shop.remote, 'main') } : null;
  };
  const fetchImpl = async (url, { method }) => {
    assert.equal(method, 'GET');
    const data = await read(decodeURIComponent(new URL(url).pathname).replace(base, ''));
    return data ? Response.json(data) : Response.json({ message: 'hidden' }, { status: 403 });
  };
  return createClient({ env: {}, token: 'unused', fetchImpl });
}

const requestOf = (shop) => ({ target: shop.target, clone: shop.dir, issue: 9, labels: ['type:chore'] });
const depsOf = (shop) => ({ client: clientOf(shop), root: KIT, now: NOW });
const placeOf = (shop) => ({ clone: shop.dir, ...depsOf(shop) });
const preview = (shop) => previewInstall(requestOf(shop), depsOf(shop));
const commit = async (shop) => commitInstall(await readInstall(placeOf(shop), await preview(shop)));
const refuses = (promise, pattern) => assert.rejects(promise, (error) => {
  assert.match(refusalText(error), pattern);
  return true;
});

/** A shop whose decision file exists, with `edits` as the owner's decisions. */
async function decidedShop(files, edits = {}) {
  const shop = await scratchShop(files);
  await preview(shop);
  const decisions = JSON.parse(readFileSync(shop.decisions, 'utf8'));
  Object.assign(decisions.files, edits);
  writeFileSync(shop.decisions, JSON.stringify(decisions));
  return shop;
}

/** What the person sees in the clone: every file, the index, the branch and the registered worktrees. */
async function cloneState({ dir }) {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name)).filter((file) => !file.startsWith(path.join(dir, '.git')) || file.endsWith('index'));
  return [files.sort().map((file) => [file, readFileSync(file, 'base64')]), await git(dir, 'symbolic-ref', 'HEAD'), await git(dir, 'worktree', 'list')];
}
const refsOf = (dir) => git(dir, 'for-each-ref', '--format=%(refname) %(objectname)');
const commitFrom = (shop, parent, message = 'x') => git(shop.dir, 'commit-tree', `${shop.head}^{tree}`, '-p', parent, '-m', message);

/** The same files on the same parent as the install commit `sha`, with another title or by somebody else. */
const imitate = (shop, sha, { name = AGENT, email = AGENT_MAIL, title = 'chore(adopt): install groundwork v9.9.9' }) =>
  git(shop.dir, '-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit-tree', `${sha}^{tree}`, '-p', shop.head, '-m', title);
const IMITATIONS = [{ title: 'x' }, { name: 'owner' }, { email: 'owner@example.test' }];

/** Hooks, filters and settings that would run code of the clone or change what is written. */
async function spiedShop() {
  const files = { '.gitattributes': 'AGENTS.md text\n*.txt filter=spy\n', 'AGENTS.md': 'mine\r\n', 'a.txt': 'a\r\n', 'b/c.bin': '\0\r\n', '.gitignore': 'x\n' };
  const shop = await decidedShop(files, { 'AGENTS.md': 'merge', '.gitignore': 'merge' });
  const mark = `${shop.dir}.ran`.replaceAll('\\', '/');
  const hooks = `${shop.dir}.hooks`;
  mkdirSync(hooks);
  for (const hook of ['post-checkout', 'pre-commit', 'commit-msg', 'post-commit', 'pre-push', 'reference-transaction']) {
    writeFileSync(path.join(hooks, hook), `#!/bin/sh\ntouch '${mark}'\nexit 1\n`, { mode: 0o755 });
  }
  await git(shop.dir, 'switch', '-qc', 'other');
  await git(shop.dir, 'commit', '-qm', 'not for the pull request', '--allow-empty');
  await git(shop.dir, 'tag', '-am', 'x', 'local-tag');
  const settings = { 'core.hooksPath': hooks, 'core.autocrlf': 'true', 'filter.spy.clean': `touch '${mark}'; cat`, 'filter.spy.smudge': `touch '${mark}'; cat`,
    'commit.template': 'absent', 'commit.gpgSign': 'true', 'gpg.program': 'absent', 'push.followTags': 'true' };
  for (const [key, value] of Object.entries(settings)) await git(shop.dir, 'config', key, value);
  return { shop, mark, before: await cloneState(shop) };
}

const commitLine = ({ head }, title) => `${head}|${AGENT}|${AGENT_MAIL}|${AGENT}|${title}`;
async function leaveHalfWritten(shop, branch = 'issue/9') {
  const own = path.join(shop.dir, '.git/groundwork-install');
  await git(shop.dir, 'worktree', 'add', '-q', '-b', branch, own, shop.head);
  writeFileSync(path.join(own, 'half-written'), '');
  return own;
}

describe('install commit', { concurrency: 4 }, () => {
  test('#576 AC1, AC2 one commit of the agent App on the pinned head, with exact bytes and modes, and an untouched clone', async () => {
    const { shop, mark, before } = await spiedShop();
    const { plan, title } = await preview(shop);
    const sha = await commit(shop);
    assert.equal(await git(shop.dir, 'rev-parse', BRANCH), sha);
    assert.equal(await git(shop.dir, 'log', '--format=%P|%an|%ae|%cn|%s', 'main..issue/9'), commitLine(shop, title));
    const [old, now] = (await Promise.all([rowsOf(shop.dir, 'main'), rowsOf(shop.dir, 'issue/9')]))
      .map((rows) => new Map(rows.filter(({ type }) => type === 'blob').map((row) => [row.path, `${row.mode} ${row.sha}`])));
    const planned = new Set(plan.entries.map((entry) => entry.path));
    assert.deepEqual([...now].filter(([name]) => !planned.has(name)), [...old].filter(([name]) => !planned.has(name)));
    for (const { path: name, mode, sha: kitSha } of plan.entries) assert.match(now.get(name), new RegExp(`^${mode} ${kitSha ?? ''}`), name);
    assert.ok(plan.entries.some(({ mode }) => mode === '100755'));
    const { content } = plan.entries.find((entry) => entry.path === 'AGENTS.md');
    assert.ok(content.startsWith('mine\r\n'));
    assert.equal(await git(shop.dir, 'cat-file', 'blob', 'issue/9:AGENTS.md'), content.trim());
    assert.deepEqual([existsSync(mark), await cloneState(shop)], [false, before]);
  });

  test('#576 AC4 a rerun goes on from the worktree of a killed run and from its own commit, without a second commit', async () => {
    const shop = await decidedShop();
    await leaveHalfWritten(shop);
    const sha = await commit(shop);
    assert.equal(await git(shop.dir, 'log', '--format=%P', 'main..issue/9'), shop.head);
    assert.deepEqual([await commit(shop), readFileSync(`${shop.dir}.log`, 'utf8')], [sha, 'commit\n']);
  });

  test('#576 AC4 anything else on the local issue/N refuses and stays, also the planned files under another title, name or address', async () => {
    const shop = await decidedShop();
    const sha = await commit(shop);
    const others = await Promise.all([commitFrom(shop, shop.head), ...IMITATIONS.map((change) => imitate(shop, sha, change))]);
    for (const other of others) {
      await git(shop.dir, 'update-ref', BRANCH, other);
      await refuses(commit(shop), /local branch issue\/9/);
      assert.equal(await git(shop.dir, 'rev-parse', BRANCH), other);
    }
  });

  test('#576 AC4 a folder in the place of our worktree that git does not know refuses and stays', async () => {
    const shop = await decidedShop();
    const file = path.join(shop.dir, '.git/groundwork-install/person.txt');
    mkdirSync(path.dirname(file));
    writeFileSync(file, 'work');
    await refuses(commit(shop), /groundwork-install.*is no worktree.*move it away/);
    assert.deepEqual([readFileSync(file, 'utf8'), await refsOf(shop.dir)], ['work', `refs/heads/main ${shop.head}`]);
  });

  test('#576 AC4 a worktree in that place on another branch, or on none, refuses with the next step and keeps its uncommitted work', async () => {
    const shop = await decidedShop();
    const own = await leaveHalfWritten(shop, 'other');
    for (const args of [['checkout', '-q', 'other'], ['checkout', '-q', '--detach']]) {
      await git(own, ...args);
      const before = [await cloneState(shop), await refsOf(shop.dir)];
      await refuses(commit(shop), /groundwork-install.*is no worktree on issue\/9.*git worktree move/);
      assert.deepEqual([existsSync(path.join(own, 'half-written')), await cloneState(shop), await refsOf(shop.dir)], [true, ...before]);
    }
  });

  test('#576 AC5 a plan that replaces a file without the decision merge refuses', async () => {
    const shop = await decidedShop({ 'AGENTS.md': 'mine\n' }, { 'AGENTS.md': 'merge' });
    const { plan, ...rest } = await preview(shop);
    await refuses(readInstall(placeOf(shop), { ...rest, plan: { ...plan, table: [] } }), /replace "AGENTS\.md" without/);
  });

  test('#576 AC4 issue/N checked out in the clone refuses before any write and says to switch', async () => {
    const shop = await decidedShop();
    await git(shop.dir, 'switch', '-qc', 'issue/9');
    const before = await cloneState(shop);
    await refuses(commit(shop), /issue\/9 is checked out in .*switch .*to another branch/);
    assert.deepEqual([await cloneState(shop), await git(shop.dir, 'rev-parse', BRANCH)], [before, shop.head]);
  });

  test('#576 AC3 a failed commit and a commit with other bytes than planned are rolled back, and the clone stays byte for byte as it was', async () => {
    const shop = await decidedShop({ 'AGENTS.md': 'mine\r\n' }, { 'AGENTS.md': 'merge' });
    const before = await cloneState(shop);
    writeFileSync(`${shop.dir}.stop-commit`, '');
    await refuses(commit(shop), /stopped at commit/);
    rmSync(`${shop.dir}.stop-commit`);
    assert.deepEqual(await cloneState(shop), before);
    const attributes = path.join(shop.dir, '.git/info/attributes');
    mkdirSync(path.dirname(attributes), { recursive: true });
    writeFileSync(attributes, 'AGENTS.md text\n');
    await refuses(commit(shop), /not the planned.*the tree was restored/);
    assert.deepEqual(await cloneState(shop), before);
    assert.equal(await git(shop.dir, 'rev-parse', BRANCH), shop.head);
    rmSync(attributes);
    await commit(shop);
    assert.equal(await git(shop.dir, 'log', '--format=%P', 'main..issue/9'), shop.head);
  });
});
