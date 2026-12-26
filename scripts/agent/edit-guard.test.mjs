import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const source = fileURLToPath(new URL('./edit-guard.mjs', import.meta.url));
const session = 'session.test-1';
const HOOK_TIMEOUT_MS = 15000;
const copyGuard = (root) => {
  const script = join(root, 'scripts', 'agent', 'edit-guard.mjs');
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(source, script);
  writeFileSync(join(root, 'scripts', 'gw.mjs'), '');
  return script;
};
function git(root, ...args) {
  return execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8', stdio: 'pipe' }).trim();
}
function fixture(t) {
  const parent = mkdtempSync(join(tmpdir(), 'edit guard '));
  const root = join(parent, 'checkout [one]');
  mkdirSync(root);
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  git(root, 'init', '-b', 'main');
  const script = copyGuard(root);
  const file = join(root, 'tracked.txt');
  writeFileSync(file, 'initial\n');
  git(root, 'add', '--', 'tracked.txt');
  git(root, 'commit', '-m', 'initial');
  return { parent, root, script, file };
}
function childEnv(path = process.env.PATH ?? process.env.Path ?? '') {
  const entries = Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path');
  return { ...Object.fromEntries(entries), PATH: path, GROUNDWORK_SETUP_STATE_FILE: join(tmpdir(), `missing-setup-${process.pid}.json`) };
}
function invoke(repo, changes = {}, options = {}) {
  const input = { session_id: session, cwd: repo.root, tool_name: 'Edit', tool_input: { file_path: repo.file }, ...changes };
  const env = { ...childEnv(options.path), ...options.env };
  if (options.unsetSetup) delete env.GROUNDWORK_SETUP_STATE_FILE;
  return spawnSync(process.execPath, [repo.script], { input: options.raw ?? JSON.stringify(input), encoding: 'utf8', timeout: HOOK_TIMEOUT_MS, env });
}
function invokeWithGit(repo, fakeGit, changes = {}) {
  const code = `import { main, runGit } from ${JSON.stringify(pathToFileURL(repo.script).href)}; await main({ runGit: ${fakeGit} });`;
  const input = { session_id: session, cwd: repo.root, tool_name: 'Edit', tool_input: { file_path: repo.file }, ...changes };
  const options = { encoding: 'utf8', timeout: HOOK_TIMEOUT_MS, env: childEnv() };
  return new Promise((resolvePromise) => {
    const child = execFile(process.execPath, ['--input-type=module', '--eval', code], options,
      (error, stdout, stderr) => resolvePromise({ status: error ? error.code : 0, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}
function allowed(result) {
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
}
function denied(result, branch, { gw = 'node scripts/gw.mjs start', sessionId = session } = {}) {
  assert.deepEqual([result.status, result.stderr], [0, '']);
  const decision = JSON.parse(result.stdout || '{}').hookSpecificOutput;
  assert.ok(decision, `no decision; the guard said: ${result.stdout || 'nothing'}`);
  assert.deepEqual([decision.hookEventName, decision.permissionDecision], ['PreToolUse', 'deny']);
  const reason = decision.permissionDecisionReason;
  const location = branch ? `on branch '${branch}'` : 'on a detached HEAD';
  assert.ok(reason.includes(`The checkout is ${location}, not on an issue branch.`));
  for (const text of [gw, 'git switch issue/N', sessionId, 'MODEL/HARNESS', 'worktree it names', 'new files included',
    'outside the repository']) assert.ok(reason.includes(text), text);
  return reason;
}
function failOpen(result, problem) {
  assert.deepEqual([result.status, result.stderr], [0, '']);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(output), ['systemMessage']);
  assert.ok(output.systemMessage.includes(problem));
  assert.match(output.systemMessage, /edit was not checked/i);
  assert.ok(!output.systemMessage.includes('fake secret') && !output.systemMessage.includes('code null'));
  assert.ok(!/stack trace|\n\s+at\s/.test(output.systemMessage));
}
test('denies tracked edits and new file creation on main, detached HEAD and a feature branch for Edit, Write and MultiEdit', (t) => {
  const repo = fixture(t);
  const hostile = 'bad"\nSESSION';
  const hostileReason = denied(invoke(repo, { session_id: hostile }), 'main', { sessionId: 'your session id' });
  assert.ok(!hostileReason.includes(hostile));
  denied(invoke(repo), 'main');
  for (const branch of ['main', 'feature/work', null]) {
    if (branch && branch !== 'main') git(repo.root, 'switch', '-c', branch);
    else if (!branch) git(repo.root, 'checkout', '--detach');
    for (const tool_name of ['Edit', 'Write', 'MultiEdit']) denied(invoke(repo, { tool_name }), branch);
    denied(invoke(repo, { tool_name: 'Write', tool_input: { file_path: join(repo.root, 'new.txt') } }), branch);
  }
  rmSync(join(repo.root, 'scripts', 'gw.mjs'));
  const gw = `node "${join(repo.root, 'scripts', 'gw.mjs').replaceAll('\\', '/')}" start`;
  const reason = denied(invoke(repo), null, { gw });
  assert.ok(reason.includes(`${gw} --issue N`) && reason.includes(`${gw} --type Feature`));
});
test('branch allowlist accepts four prefixes, denies near misses and never calls gh', (t) => {
  const repo = fixture(t);
  const bin = join(repo.parent, 'bin');
  const marker = join(repo.parent, 'gh-called');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\ntouch "${marker}"\n`);
  writeFileSync(join(bin, 'gh.cmd'), `@echo off\r\necho called > "${marker}"\r\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  const path = `${bin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`;
  for (const name of ['issue/12', 'epic/12', 'plan/12', 'sync/12']) {
    git(repo.root, 'switch', '-c', name);
    if (name === 'issue/12') git(repo.root, 'tag', 'issue/12');
    allowed(invoke(repo, {}, { path }));
    allowed(invoke(repo, { tool_name: 'Write', tool_input: { file_path: join(repo.root, 'new.txt') } }, { path }));
    assert.equal(git(repo.root, 'branch', '--show-current'), name);
  }
  for (const name of ['issue/x', 'issue/12-foo', 'issues/12', 'feature/issue/12', 'issue/0']) {
    git(repo.root, 'switch', '-c', name);
    denied(invoke(repo, {}, { path }), name);
  }
  assert.equal(existsSync(marker), false);
});
test('ignored files are allowed but tracked wins over an ignore rule', (t) => {
  const repo = fixture(t);
  writeFileSync(join(repo.root, '.gitignore'), 'tracked.txt\n.artifacts/\n');
  allowed(invoke(repo, { tool_name: 'Write', tool_input: { file_path: join(repo.root, '.artifacts', 'issue.md') } }));
  denied(invoke(repo), 'main');
});
test('external files outside any repository and in another repository are allowed; non-file tools are ignored', (t) => {
  const repo = fixture(t);
  const other = fixture(t);
  const outside = join(repo.parent, 'outside');
  mkdirSync(outside);
  allowed(invoke(repo, { cwd: outside, tool_name: 'Write', tool_input: { file_path: join(outside, 'file.txt') } }));
  allowed(invoke(repo, { cwd: other.root, tool_input: { file_path: other.file } }));
  allowed(invoke(repo, { tool_name: 'Bash', tool_input: {} }));
  git(other.root, 'switch', '-c', 'issue/12');
  git(repo.root, 'add', '--', 'scripts');
  for (const env of [{ GIT_DIR: join(other.root, '.git') }, { GIT_CEILING_DIRECTORIES: repo.root },
    { GIT_OBJECT_DIRECTORY: join(repo.parent, 'missing-objects') }])
    denied(invoke(repo, { tool_input: { file_path: repo.script } }, { env }), 'main');
  const broken = join(repo.parent, 'broken');
  mkdirSync(broken); writeFileSync(join(broken, '.git'), 'gitdir: missing');
  failOpen(invoke(repo, { cwd: broken, tool_input: { file_path: join(broken, 'file.txt') } }), 'Git refused the repository');
});
test('new file setup exemption allows only the paths of an unfinished repo-copy step', (t) => {
  const repo = fixture(t);
  const state = join(repo.parent, 'state.json');
  const env = { GROUNDWORK_SETUP_STATE_FILE: state };
  const paths = ['.github/groundwork/config.json', '.github/CODEOWNERS', '.release-please-manifest.json', 'version.txt', 'CHANGELOG.md',
    'docs/runs/2026-12-23-setup-consent.md'];
  const target = (file = paths[0]) => ({ tool_name: 'Write', tool_input: { file_path: join(repo.root, file) } });
  for (const steps of [{}, { 'repo-copy': { status: 'pending' } }]) {
    writeFileSync(state, JSON.stringify({ schemaVersion: 1, steps }));
    for (const file of paths) allowed(invoke(repo, target(file), { env }));
  }
  denied(invoke(repo, target('README.md'), { env }), 'main');
  const invalid = [{ schemaVersion: 1, steps: { 'repo-copy': { status: 'done' } } },
    { schemaVersion: 1, steps: { 'repo-copy': { status: 'skipped' } } }, { schemaVersion: 2, steps: {} },
    { schemaVersion: 1 }, { schemaVersion: 1, steps: [] }, { schemaVersion: 1, steps: { 'repo-copy': { status: 'unknown' } } }, '{', null];
  for (const value of invalid) {
    if (value === null) rmSync(state); else writeFileSync(state, typeof value === 'string' ? value : JSON.stringify(value));
    denied(invoke(repo, target(), { env }), 'main');
  }
  if (process.platform === 'win32') {
    const appdata = join(repo.parent, 'appdata');
    const defaultState = join(appdata, 'groundwork', 'setup-state.json');
    mkdirSync(dirname(defaultState), { recursive: true }); writeFileSync(defaultState, JSON.stringify({ schemaVersion: 1, steps: {} }));
    allowed(invoke(repo, target(), { env: { APPDATA: appdata }, unsetSetup: true }));
  }
});
test('linked worktree branch is judged both ways', (t) => {
  const repo = fixture(t);
  const linked = join(repo.parent, 'linked [two]');
  git(repo.root, 'worktree', 'add', '-b', 'issue/12', linked);
  const linkedRepo = { ...repo, root: linked, file: join(linked, 'tracked.txt'), script: copyGuard(linked) };
  denied(invoke(repo), 'main');
  allowed(invoke(linkedRepo));
  allowed(invoke(repo, { cwd: linked, tool_input: { file_path: linkedRepo.file } }));
  const reason = denied(invoke(linkedRepo, { cwd: repo.root, tool_input: { file_path: repo.file } }), 'main');
  assert.ok(reason.includes(repo.root.replaceAll('\\', '/')));
});
test('denies spaces, brackets, Windows letter case and deleted tracked files correctly', (t) => {
  const repo = fixture(t);
  const nested = join(repo.root, 'folder [x]', 'file [1].txt');
  mkdirSync(dirname(nested));
  writeFileSync(nested, 'nested');
  git(repo.root, 'add', '--', 'folder [x]/file [1].txt');
  denied(invoke(repo, { tool_input: { file_path: nested } }), 'main');
  denied(invoke(repo, { tool_input: { file_path: join(repo.root, 'literal [x]*:.txt') } }), 'main');
  if (process.platform === 'win32') denied(invoke(repo, { tool_input: { file_path: repo.file.toUpperCase() } }), 'main');
  const unicode = join(repo.root, 'tråck😀.txt');
  writeFileSync(unicode, 'unicode'); git(repo.root, 'add', '--', 'tråck😀.txt');
  const head = `{"session_id":"${session}","cwd":${JSON.stringify(repo.root)},"tool_name":"Write","tool_input":{"content":"`;
  const middle = '","file_path":';
  const pathStart = JSON.stringify(join(repo.root, 'tråck'));
  const length = 65534 - Buffer.byteLength(head + middle + pathStart);
  const content = '😀'.repeat(Math.floor(length / 4)) + 'x'.repeat(length % 4);
  const raw = `${head}${content}${middle}${JSON.stringify(unicode)}}}`;
  denied(invoke(repo, {}, { raw }), 'main');
  rmSync(repo.file);
  if (['win32', 'darwin'].includes(process.platform)) denied(invoke(repo, { tool_input: { file_path: repo.file.toUpperCase() } }), 'main');
  else denied(invoke(repo), 'main');
});
test('denies a symlink into the repository and allows an external symlink', (t) => {
  const repo = fixture(t);
  const outside = join(repo.parent, 'outside.txt');
  writeFileSync(outside, 'outside');
  try {
    symlinkSync(repo.file, join(repo.parent, 'into-repo.txt'));
    symlinkSync(outside, join(repo.root, 'out-of-repo.txt'));
  } catch (error) {
    if (error.code === 'EPERM') { t.diagnostic('symlink creation refused: EPERM'); return; }
    throw error;
  }
  t.diagnostic('symlink creation worked');
  denied(invoke(repo, { cwd: repo.parent, tool_input: { file_path: join(repo.parent, 'into-repo.txt') } }), 'main');
  allowed(invoke(repo, { tool_input: { file_path: join(repo.root, 'out-of-repo.txt') } }));
});
test('fail open warnings cover bad input, missing file_path, missing git and injected errors', (t) => {
  const repo = fixture(t);
  failOpen(invoke(repo, {}, { raw: '' }), 'empty or malformed hook input');
  failOpen(invoke(repo, {}, { raw: '{not json' }), 'empty or malformed hook input');
  failOpen(invoke(repo, { tool_name: undefined }), 'empty or malformed hook input');
  failOpen(invoke(repo, { tool_input: {} }), 'no file path');
  failOpen(invoke(repo, {}, { path: join(repo.parent, 'no-git') }), 'Git was not found');
  const url = pathToFileURL(repo.script).href;
  for (const [expression, problem] of [
    ["new Error('fake secret')", 'unexpected problem'],
    ['Object.assign(new Error(), { isGitError: true, killed: true, code: null })', 'Git timed out'],
    ['Object.assign(new Error(), { isGitError: true, code: 128 })', 'Git refused the repository'],
  ]) {
    const code = `import { main } from ${JSON.stringify(url)}; await main({ runGit: async () => { throw ${expression}; } });`;
    const input = JSON.stringify({ session_id: session, cwd: repo.root, tool_name: 'Edit', tool_input: { file_path: repo.file } });
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code], { input, encoding: 'utf8', timeout: HOOK_TIMEOUT_MS, env: childEnv() });
    failOpen(result, problem);
  }
});
test('a slow Git call is still judged and an endless one warns before the hook times out', async (t) => {
  const repo = fixture(t);
  const slowGit = `(directory, args) => runGit(directory, args.includes('--show-toplevel')
    ? ['-c', 'alias.wait=!sleep 3 && git ' + args.join(' '), 'wait'] : args)`;
  // Runs outside the fixture: the sleep outlives the killed Git and would block removing the folder on Windows.
  const endlessGit = `async () => runGit((await import('node:os')).tmpdir(), ['-c', 'alias.wait=!sleep 30', 'wait'])`;
  const start = performance.now();
  const endless = invokeWithGit(repo, endlessGit).then((result) => ({ result, elapsed: performance.now() - start }));
  const [slow, { result, elapsed }] = await Promise.all([invokeWithGit(repo, slowGit), endless]);
  assert.equal(denied(slow, 'main'), denied(invoke(repo), 'main'));
  failOpen(result, 'Git timed out');
  assert.ok(elapsed < HOOK_TIMEOUT_MS, `${elapsed} ms`);
});
test('a failed branch call neither blocks a file outside any repository nor hides the repository error', async (t) => {
  const repo = fixture(t);
  const outside = join(repo.parent, 'outside');
  mkdirSync(outside);
  const branchFailsFirst = (repositoryError) => `async (directory, args) => {
    if (args[0] === 'symbolic-ref') throw new Error('fake secret');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    throw Object.assign(new Error(), { isGitError: true }, ${JSON.stringify(repositoryError)});
  }`;
  const [external, timedOut] = await Promise.all([
    invokeWithGit(repo, branchFailsFirst({ code: 128, stderr: 'fatal: not a git repository' }),
      { cwd: outside, tool_input: { file_path: join(outside, 'file.txt') } }),
    invokeWithGit(repo, branchFailsFirst({ killed: true, code: null })),
  ]);
  allowed(external);
  failOpen(timedOut, 'Git timed out');
});
