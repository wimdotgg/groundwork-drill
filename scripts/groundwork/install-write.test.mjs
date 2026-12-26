import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { main } from '../gw.mjs';
import { createClient } from '../lib/github.mjs';
import { previewInstall, refusalText } from './install-preview.mjs';
import { commitInstall, readInstall, writeInstall } from './install-write.mjs';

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
// `gw` loads the installer from there, so it has to be this one.
for (const name of ['install-write.mjs', 'install-preview.mjs']) copyFileSync(path.join(ROOT, 'scripts/groundwork', name), path.join(KIT, 'scripts/groundwork', name));
writeFileSync(path.join(KIT, 'scripts/agent/token.mjs'), `import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { buildChildEnv } from ${JSON.stringify(new URL('../agent/token.mjs', import.meta.url).href)};
export { buildChildEnv, fetchBotUserId } from ${JSON.stringify(new URL('../agent/token.mjs', import.meta.url).href)};
if (import.meta.main) {
const target = process.env.GITHUB_REPOSITORY;
const base = ${JSON.stringify(`${TEMP.replaceAll('\\', '/')}/`)} + target.split('/')[1];
const url = 'https://github.com/' + target + '.git';
const args = process.argv.slice(4).map((arg) => arg === url ? base + '.git' : arg);
const step = args.includes('push') ? 'push' : 'commit';
// The disk stands in for GitHub, so only this shows which header git would send along.
if (step === 'push') appendFileSync(base + '.headers', spawnSync(args[0], [...args.slice(1, args.indexOf('push')), 'config', '--get-urlmatch', 'http.extraHeader', url]).stdout);
if (existsSync(base + '.stop-' + step)) { console.error('stopped at ' + step); process.exit(1); }
appendFileSync(base + '.log', step + '\\n');
const env = buildChildEnv({ baseEnv: process.env, token: 't', slug: 'wimdotgg-agent', botId: 1, execPath: 'node', scriptPath: 'token.mjs' });
process.exitCode = spawnSync(args[0], args.slice(1), { env, stdio: 'inherit' }).status;
}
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
  return { dir, remote: `${dir}.git`, target: `acme/${name}`, head: await git(dir, 'rev-parse', 'HEAD'), pulls: [], writes: [], stop: null,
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
    '/issues': [setup], '/labels': [{ name: 'type:chore' }, { name: 'type:bug' }], '/tags': [], [`/users/${AGENT}`]: { id: 1 },
  };
  const revision = (name) => git(shop.remote, 'rev-parse', '--verify', '-q', name).catch(() => null);
  const commitOf = async (sha) => {
    const [parents, message, name, email, ...by] = (await git(shop.remote, 'show', '-s', '--format=%P%n%s%n%an%n%ae%n%cn%n%ce', sha)).split('\n');
    return { message, author: { name, email }, committer: { name: by[0], email: by[1] }, tree: { sha: await revision(`${sha}^{tree}`) }, parents: parents.split(' ').map((parent) => ({ sha: parent })) };
  };
  const read = async (route, query) => {
    if (route in fixed) return fixed[route];
    if (route === '/pulls') return query.get('state') === 'all' ? shop.pulls : [];
    if (route === '/branches/main') return { commit: { sha: await revision('main') } };
    const [, kind, name] = /^\/git\/(ref\/heads|commits|trees)\/(.*)$/.exec(route) ?? [];
    if (kind === 'commits') return commitOf(name);
    if (kind === 'trees') return { truncated: false, tree: await rowsOf(shop.remote, name) };
    const sha = kind && await revision(`refs/heads/${name}`);
    return sha ? { object: { sha } } : null;
  };
  const write = async (route, body) => {
    if (route === shop.stop) return null;
    shop.writes.push([route, body]);
    if (route === '/pulls') {
      shop.pulls.push({ number: 50, state: 'open', title: body.title, body: body.body, user: { login: AGENT }, html_url: 'https://github.com/x/pull/50', labels: [], base: { ref: body.base },
        head: { ref: body.head, sha: await revision(body.head), repo: { full_name: shop.target } } });
    }
    if (body.labels) shop.pulls.at(-1).labels = body.labels.map((name) => ({ name }));
    return shop.pulls.at(-1);
  };
  const fetchImpl = async (url, { method, body }) => {
    const { pathname, searchParams } = new URL(url);
    const route = decodeURIComponent(pathname).replace(base, '');
    if (route === '/graphql') return Response.json({ data: { viewer: { login: AGENT }, repository: { pullRequest: { lastEditedAt: shop.pulls[0]?.lastEditedAt ?? null } } } });
    const data = method === 'GET' ? await read(route, searchParams) : await write(route, JSON.parse(body), method);
    if (method !== 'GET') assert.equal(method, 'POST');
    return data ? Response.json(data) : Response.json({ message: 'hidden' }, { status: route.startsWith('/git/') ? 404 : 403 });
  };
  return createClient({ env: {}, token: 'unused', fetchImpl });
}

const requestOf = (shop) => ({ target: shop.target, clone: shop.dir, issue: 9, labels: ['type:chore'] });
const depsOf = (shop) => ({ client: clientOf(shop), root: KIT, now: NOW });
const placeOf = (shop) => ({ clone: shop.dir, ...depsOf(shop) });
const preview = (shop) => previewInstall(requestOf(shop), depsOf(shop));
const write = async (shop) => (await writeInstall(requestOf(shop), depsOf(shop))).text;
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
async function stopAt(shop, step, run) {
  writeFileSync(`${shop.dir}.stop-${step}`, '');
  await refuses(run(shop), new RegExp(`stopped at ${step}`));
  rmSync(`${shop.dir}.stop-${step}`);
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

async function runMain(shop) {
  const out = [];
  const argv = ['install', shop.target, '--clone', shop.dir, '--issue', '9', '--label', 'type:chore', '--write'];
  const [env, print] = [{ GH_TOKEN: 'ghs_unused', GITHUB_REPOSITORY: shop.target }, (text) => out.push(text)];
  return [await main({ argv, env, ...depsOf(shop), stdout: print, stderr: print }), out.join('')];
}

describe('install --write', { concurrency: 4 }, () => {
  test('#415 AC1, AC2, AC5 the command pushes the one commit and opens one pull request, runs nothing of the clone and writes nothing else', async () => {
    const { shop, mark, before } = await spiedShop();
    const { title, body } = await preview(shop);
    assert.deepEqual(await runMain(shop), [0, 'https://github.com/x/pull/50\n']);
    assert.deepEqual(shop.writes, [['/pulls', { title, body, head: 'issue/9', base: 'main', draft: false }], ['/issues/50/labels', { labels: ['type:chore'] }]]);
    assert.equal(await git(shop.remote, 'log', '--format=%P|%an|%ae|%cn|%s', 'main..issue/9'), commitLine(shop, title));
    const sha = await git(shop.dir, 'rev-parse', BRANCH);
    assert.equal(await refsOf(shop.remote), `${BRANCH} ${sha}\nrefs/heads/main ${shop.head}`);
    assert.deepEqual([existsSync(mark), await cloneState(shop)], [false, before]);
  });

  const OPEN = /pull\/50 is open on issue\/9 .*files were not compared.* wrote and installed nothing; review it and merge it, or close it and .* --issue/;

  // Each stop leaves what a killed run leaves; a run that is killed while it writes also leaves its own worktree.
  const stops = {
    branch: leaveHalfWritten,
    commit: (shop) => stopAt(shop, 'push', write),
    push: (shop) => refusesAt(shop, '/pulls', /hidden/),
    'pull request': (shop) => refusesAt(shop, '/issues/50/labels', /pull\/50 is open, but without its labels.*gh pr edit 50 --repo acme\/shop\d+ --add-label 'type:chore'/),
    labels: write,
  };
  async function refusesAt(shop, route, pattern) {
    shop.stop = route;
    await refuses(write(shop), pattern);
    shop.stop = null;
  }
  for (const [step, stop] of Object.entries(stops)) {
    test(`#415 AC3, AC4 a run that stopped after the step "${step}" goes on, with one commit and one pull request in the end`, async () => {
      const shop = await decidedShop();
      await stop(shop);
      const reached = await git(shop.dir, 'rev-parse', BRANCH);
      // The label it lacks is then added, as the printed command does.
      if (step === 'pull request') await refuses(write(shop), /it lacks "type:chore"/).then(() => { shop.pulls[0].labels = [{ name: 'type:chore' }]; });
      if (shop.pulls.length === 0) assert.equal(await write(shop), 'https://github.com/x/pull/50\n');
      if (step !== 'branch') assert.equal(await git(shop.dir, 'rev-parse', BRANCH), reached);
      assert.equal(await git(shop.remote, 'log', '--format=%P', 'main..issue/9'), shop.head);
      assert.deepEqual([shop.pulls.length, readFileSync(`${shop.dir}.log`, 'utf8')], [1, 'commit\npush\n']);
      // The default branch moves and a decision changes: the pull request stays the answer.
      await git(shop.remote, 'update-ref', 'refs/heads/main', 'issue/9');
      rmSync(shop.decisions);
      const [writes, refs] = [shop.writes.length, await refsOf(shop.remote)];
      await refuses(write(shop), OPEN);
      assert.deepEqual([shop.writes.length, await refsOf(shop.remote), existsSync(shop.decisions)], [writes, refs, false]);
    });
  }

  test('#415 AC3 a clone without the branch goes on from the pushed one', async () => {
    const shop = await decidedShop();
    await stops.push(shop);
    await git(shop.dir, 'update-ref', '-d', BRANCH);
    await write(shop);
    assert.deepEqual([shop.pulls.length, readFileSync(`${shop.dir}.log`, 'utf8')], [1, 'commit\npush\n']);
  });

  test('#415 AC1 a moved head and a missing decision file refuse before the first write', async () => {
    const [moved, fresh] = await Promise.all([decidedShop(), scratchShop()]);
    await git(moved.dir, 'push', '-q', moved.remote, `${await commitFrom(moved, moved.head)}:refs/heads/main`);
    const before = await Promise.all([moved, fresh].flatMap((shop) => [cloneState(shop), refsOf(shop.dir), refsOf(shop.remote)]));
    await refuses(write(moved), /has head .* not /);
    await refuses(write(fresh), /decision file written[^]*nothing was installed/);
    assert.deepEqual(await Promise.all([moved, fresh].flatMap((shop) => [cloneState(shop), refsOf(shop.dir), refsOf(shop.remote)])), before);
    assert.deepEqual([moved.writes, fresh.writes], [[], []]);
  });

  test('#415 AC3 anything else on issue/N on GitHub refuses, names the branch and stays: the branch or a closed pull request', async () => {
    const pullOf = (shop, state, sha) => ({ number: 7, state, user: { login: AGENT }, html_url: 'u', labels: [], base: { ref: 'main' },
      head: { ref: 'issue/9', sha, repo: { full_name: shop.target } } });
    const put = (shop, sha) => git(shop.dir, 'push', '-q', shop.remote, `${sha}:${BRANCH}`);
    const cases = [
      [/remote branch issue\/9/, put],
      [/remote branch issue\/9/, (shop) => put(shop, shop.head)],
      [/issue\/9 .*closed pull request #7/, (shop) => shop.pulls.push(pullOf(shop, 'closed', shop.head))],
    ];
    await Promise.all(cases.map(async ([pattern, prepare]) => {
      const shop = await decidedShop();
      await prepare(shop, await commitFrom(shop, shop.head));
      const before = [await refsOf(shop.dir), await refsOf(shop.remote)];
      await refuses(write(shop), pattern);
      assert.deepEqual([await refsOf(shop.dir), await refsOf(shop.remote), shop.writes], [...before, []]);
    }));
  });

  test('#415 AC3 a pushed commit that somebody imitated refuses and stays', async () => {
    const shop = await decidedShop();
    await stops.push(shop);
    const sha = await git(shop.dir, 'rev-parse', BRANCH);
    for (const change of IMITATIONS) {
      const other = await imitate(shop, sha, change);
      await git(shop.dir, 'push', '-qf', shop.remote, `${other}:${BRANCH}`);
      await refuses(write(shop), /remote branch issue\/9/);
      assert.deepEqual([await git(shop.remote, 'rev-parse', BRANCH), shop.writes], [other, []]);
    }
  });

  test('#415 AC3 an open pull request is never written to: the run exits 1 and says why, also when it looks like an install', async () => {
    const shop = await decidedShop();
    await write(shop);
    const [sha, clean] = [await git(shop.dir, 'rev-parse', BRANCH), shop.pulls[0]];
    const headOf = async (change) => {
      const other = await imitate(shop, sha, change);
      await git(shop.dir, 'push', '-qf', shop.remote, `${other}:${BRANCH}`);
      return { head: { ...clean.head, sha: other } };
    };
    const [user, older] = [{ login: 'owner' }, 'chore(adopt): install groundwork v1.0.0'];
    const cases = [
      [/installed:\nit was not opened by wimdotgg-agent\[bot\]; \nread the pull request, then merge .* --issue\n$/, { user }],
      [/installed:\nits base is not main;/, { base: { ref: 'dev' } }],
      [/installed:\nits title is not the install title;/, { title: older }],
      [/installed:\nits text was edited;/, { lastEditedAt: DAY_1 }],
      [/installed:\nit lacks "type:chore"; \nto add the labels, .*GITHUB_REPOSITORY=(acme\/shop\d+) .* gh pr edit 50 --repo \1 --add-label 'type:chore'\n$/, { labels: [] }],
      [/not opened by .*\nit lacks "type:chore"; \nread the pull request.*\nto add the labels, .*gh pr edit 50/, { user, labels: [] }],
      [/installed:\nits head commit is not the install commit;/, await headOf({ name: 'owner' })],
      // The agent App opens its task pull requests from issue/N too.
      [/its head commit is not .*\nits title is not .*;/, { title: 'chore: a task', ...await headOf({ title: 'chore(claim): #9 [session s]' }) }],
    ];
    const [writes, refs] = [shop.writes.length, await refsOf(shop.remote)];
    for (const [pattern, change] of cases) {
      shop.pulls[0] = { ...clean, ...change };
      const [code, output] = await runMain(shop);
      assert.match(`${code} ${output}`, /^1 install refused\nhttps:\/\/github\.com\/x\/pull\/50 is open on issue\/9, but nothing was written/);
      assert.match(output, pattern);
    }
    assert.deepEqual([shop.writes.length, await refsOf(shop.remote)], [writes, refs]);
    shop.pulls[0] = { ...clean, title: older, ...await headOf({ title: older }) };
    assert.match((await runMain(shop)).join(' '), /^1 [^]*files were not compared/);
    // A label is text of the project, which the shell that runs the printed command must not expand.
    await refuses(writeInstall({ ...requestOf(shop), labels: ['$(printf INJECTED)', "it's"] }, depsOf(shop)), /--add-label '\$\(printf INJECTED\)' --add-label 'it'\\''s'/);
  });

  test('#415 AC2 a write runs only with a token of the agent App for the target', async (t) => {
    const [wrapped, sent, err] = [[], [], []];
    const runWrapped = async (args, extraEnv) => wrapped.push([args.at(-1), extraEnv]) && { code: 0, stdout: 'url\n', stderr: '' };
    const io = { root: KIT, runWrapped, stdout: () => {}, stderr: (text) => err.push(text) };
    const argv = ['install', 'o/r', '--clone', 'x', '--issue', '5', '--label=a', '--label=-b', '--write'];
    // With a token of another repository it starts again through the wrapper, which then names the target.
    for (const env of [{}, { GH_TOKEN: 'other' }]) assert.equal(await main({ argv, env, ...io }), 0);
    assert.deepEqual(wrapped, Array(2).fill(['--write', { GITHUB_REPOSITORY: 'o/r' }]));
    // The token's owner opens the pull request, so GitHub names them; GITHUB_ACTIONS must not put GITHUB_TOKEN in the place of GH_TOKEN.
    t.mock.method(globalThis, 'fetch', async (url, { headers, body }) => {
      sent.push(headers.Authorization);
      return Response.json(body ? { data: { viewer: { login: 'other[bot]' } } } : { id: 1 });
    });
    assert.equal(await main({ argv, env: { GITHUB_API_URL: 'https://api.github.com/', GH_TOKEN: 'ghs_foreign', GITHUB_REPOSITORY: 'o/r', GITHUB_ACTIONS: 'true', GITHUB_TOKEN: 'actions' }, ...io }), 1);
    assert.match(err.join(''), /GH_TOKEN belongs to other\[bot\], not to wimdotgg-agent\[bot\]; unset GH_TOKEN and rerun/);
    // A prepared endpoint would get the token, so neither the wrapper nor a client starts.
    for (const env of [{}, { GH_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }]) assert.equal(await main({ argv, env: { ...env, GITHUB_API_URL: 'https://evil.example/api' }, ...io }), 1);
    assert.match(err.at(-1), /GITHUB_API_URL.*unset it/);
    assert.deepEqual([sent, wrapped.length, err.join('').includes('foreign')], [Array(2).fill('Bearer ghs_foreign'), 2, false]);
  });

  test('#415 AC2 a clone that sends github.com elsewhere refuses, so no other login pushes', async () => {
    const shop = await decidedShop();
    const rules = ['pushInsteadOf', 'insteadOf'].map((rule) => [`url.git@github.com:.${rule}`, 'https://github.com/']);
    for (const [key, value] of [...rules, [`remote.https://github.com/${shop.target}.git.pushurl`, shop.remote]]) {
      await git(shop.dir, 'config', key, value);
      await refuses(write(shop), /insteadOf/);
      await git(shop.dir, 'config', '--unset', key);
    }
    assert.deepEqual([await refsOf(shop.dir), shop.writes], [`refs/heads/main ${shop.head}`, []]);
    // A push by URL ignores the pushurl of a remote with another name, and the headers that the clone holds for that URL are dropped.
    await git(shop.dir, 'config', 'remote.fork.pushurl', `${shop.dir}.elsewhere`);
    for (const scope of ['acme', `${shop.target}.git`]) await git(shop.dir, 'config', `http.https://github.com/${scope}.extraHeader`, 'Authorization: Basic foreign');
    await write(shop);
    assert.deepEqual([readFileSync(`${shop.dir}.headers`, 'utf8'), await git(shop.remote, 'log', '--format=%P', 'main..issue/9')], ['\n', shop.head]);
  });
});
