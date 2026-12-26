import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFixtureClient } from '../lib/github.mjs';
import * as tokenModule from './token.mjs';
import {
  buildChildEnv, createAppJwt, credentialOutput, fetchBotUserId, mintInstallationToken, nodeVersionError,
  resolveClientId, resolvePrivateKey,
} from './token.mjs';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const STORE = 'C:\\Users\\me\\AppData\\Roaming\\groundwork\\demo-agent';
const windows = { env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, platform: 'win32', slug: 'demo-agent' };
const linux = { env: {}, platform: 'linux', slug: 'demo-agent' };
const unreachable = async () => { throw new Error('unreachable'); };

test('buildChildEnv: token, bot identity and credential helper chain', () => {
  const env = buildChildEnv({
    baseEnv: { PATH: '/bin', GH_TOKEN: 'owner-token' }, token: 'ghs_x', slug: 'demo-agent', botId: 42,
    execPath: 'C:\\node\\node.exe', scriptPath: 'C:\\repo\\scripts\\agent\\token.mjs',
  });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.GH_TOKEN, 'ghs_x');
  for (const name of ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']) assert.equal(env[name], 'demo-agent[bot]');
  for (const name of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) assert.equal(env[name], '42+demo-agent[bot]@users.noreply.github.com');
  assert.equal(env.GIT_CONFIG_COUNT, '2');
  assert.equal(env.GIT_CONFIG_KEY_0, 'credential.https://github.com.helper');
  assert.equal(env.GIT_CONFIG_VALUE_0, '');
  assert.equal(env.GIT_CONFIG_KEY_1, env.GIT_CONFIG_KEY_0);
  assert.equal(env.GIT_CONFIG_VALUE_1, '!"C:/node/node.exe" "C:/repo/scripts/agent/token.mjs" credential');
});

test('credentialOutput: get prints the pair, store and erase print nothing', () => {
  assert.equal(credentialOutput('get', 'ghs_x'), 'username=x-access-token\npassword=ghs_x\n');
  assert.equal(credentialOutput('store', 'ghs_x'), '');
  assert.equal(credentialOutput('erase', 'ghs_x'), '');
});

test('resolveClientId: env wins, then the Windows metadata file (BOM tolerated), else an instruction', async () => {
  const fromEnv = { ...linux, env: { GROUNDWORK_AGENT_CLIENT_ID: 'Iv1' }, readText: unreachable };
  assert.equal(await resolveClientId(fromEnv), 'Iv1');
  const readText = async (file) => {
    assert.equal(file, `${STORE}.json`);
    return `\uFEFF${JSON.stringify({ clientId: 'Iv2' })}`;
  };
  assert.equal(await resolveClientId({ ...windows, readText }), 'Iv2');
  await assert.rejects(resolveClientId({ ...linux, readText: unreachable }), /GROUNDWORK_AGENT_CLIENT_ID/);
  await assert.rejects(resolveClientId({ ...windows, readText: async () => '{}' }), /GROUNDWORK_AGENT_CLIENT_ID/);
});

test('resolvePrivateKey: key file env wins, then DPAPI on Windows, else an instruction', async () => {
  const readText = async (file) => `pem from ${file}`;
  const decryptDpapi = async (file) => `decrypted ${file}`;
  const fromFile = { ...linux, env: { GROUNDWORK_AGENT_KEY_FILE: '/keys/a.pem' }, readText, decryptDpapi: unreachable };
  assert.equal(await resolvePrivateKey(fromFile), 'pem from /keys/a.pem');
  assert.equal(await resolvePrivateKey({ ...windows, readText: unreachable, decryptDpapi }), `decrypted ${STORE}.pem.dpapi`);
  await assert.rejects(resolvePrivateKey({ ...linux, readText, decryptDpapi }), /set GROUNDWORK_AGENT_KEY_FILE/);
  await assert.rejects(
    resolvePrivateKey({ ...windows, readText, decryptDpapi: unreachable }),
    (error) => /cannot read the App private key/.test(error.message) && !error.message.includes('\n'),
  );
});

test('createAppJwt: RS256, client ID as issuer, verifiable signature, key never echoed', () => {
  const now = new Date('2030-01-01T00:00:00Z');
  const [header, payload, signature] = createAppJwt({ clientId: 'Iv1', privateKey, now }).split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'RS256', typ: 'JWT' });
  const seconds = now.getTime() / 1000;
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url')), { iat: seconds - 60, exp: seconds + 540, iss: 'Iv1' });
  assert.ok(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicKey, signature, 'base64url'));
  assert.throws(() => createAppJwt({ clientId: 'Iv1', privateKey: 'secret-ish' }), (error) => !error.message.includes('secret-ish'));
});

const installationRoutes = (owner, data = { id: 7, account: { login: owner } }, status = 200) => ({
  [`GET /repos/${owner}/repo/installation`]: { status, data },
  'POST /app/installations/7/access_tokens': { status: 201, data: { token: 'ghs_x' } },
});

test('mintInstallationToken: organization and personal repositories use the repository installation', async () => {
  for (const owner of ['Acme-Org', 'some-person']) {
    const calls = [];
    const client = createFixtureClient(installationRoutes(owner, { id: 7, account: { login: owner.toLowerCase() } }),
      { onCall: (record) => calls.push(`${record.method} ${record.path}`) });
    assert.equal(await mintInstallationToken(client, { owner, repo: 'repo' }), 'ghs_x');
    assert.deepEqual(calls, [`GET /repos/${owner}/repo/installation`, 'POST /app/installations/7/access_tokens']);
  }
});

test('mintInstallationToken: failures are one line naming the repository and the next action', async () => {
  const install = (problem) => new RegExp(`^token: acme/repo: .*${problem}.*install the agent App on acme with access to repo, then rerun$`);
  const moved = /^token: acme\/repo: .*update the origin remote or GITHUB_REPOSITORY$/;
  const denied = { message: 'Not\nallowed' };
  const post = (status, data) => ({ ...installationRoutes('acme'), 'POST /app/installations/7/access_tokens': { status, data } });
  const cases = [
    [installationRoutes('acme', denied, 403), install('403 Not allowed')],
    [installationRoutes('acme', { message: 'Not Found' }, 404), install('404 Not Found')],
    [installationRoutes('acme', {}), install('200')],
    [installationRoutes('acme', { id: '7', account: { login: 'acme' } }), install('200')],
    [installationRoutes('acme', { id: 7, account: { login: 'other' } }), moved],
    [installationRoutes('acme', { id: 7 }), moved],
    [post(403, denied), install('403 Not allowed')],
    [post(404, {}), install('404')],
    [post(201, {}), install('201')],
    [installationRoutes('acme', { message: 'Bad credentials' }, 401), /401 Bad credentials/],
  ];
  for (const [routes, expected] of cases) {
    const calls = [];
    const client = createFixtureClient(routes, { onCall: (record) => calls.push(record.method) });
    await assert.rejects(mintInstallationToken(client, { owner: 'acme', repo: 'repo' }), (error) => expected.test(error.message));
    if (expected === moved) assert.deepEqual(calls, ['GET']);
  }
});

const git = (cwd, ...args) => assert.equal(spawnSync('git', args, { cwd }).status, 0, args.join(' '));

async function withCheckout(run) {
  const directory = await mkdtemp(path.join(tmpdir(), 'token-origin-'));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(directory, 'none'), GIT_CONFIG_NOSYSTEM: '1' };
  delete env.GITHUB_REPOSITORY;
  try {
    git(directory, 'init', '-q');
    await run({ root: directory, env });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('resolveRepository: GITHUB_REPOSITORY wins and is validated', async () => {
  const resolve = (value) => tokenModule.resolveRepository({ env: { GITHUB_REPOSITORY: value }, root: 'unused' });
  assert.deepEqual(await resolve('Some-Person/my.repo_1'), { owner: 'Some-Person', repo: 'my.repo_1' });
  for (const value of ['acme', 'acme/repo/extra', '../repo', 'acme/..', 'acme/.', 'ac_me/repo', 'ac.me/repo']) {
    await assert.rejects(resolve(value), /^GitHubError: token: GITHUB_REPOSITORY must be <owner>\/<repo>; correct or unset it$/, value);
  }
});

test('resolveRepository: accepts github.com origins and refuses the rest without echoing them', async () => {
  await withCheckout(async (checkout) => {
    git(checkout.root, 'remote', 'add', 'origin', 'https://github.com/acme/repo');
    const accepted = [
      'https://github.com/acme/repo', 'https://GitHub.com/acme/repo.git', 'https://github.com/acme/repo/',
      'https://user:s3cret@github.com/acme/repo.git/', 'git@github.com:acme/repo', 'git@github.com:acme/repo.git',
      'ssh://git@github.com/acme/repo', 'ssh://git@github.com:22/acme/repo.git', 'ssh://git@ssh.github.com:443/acme/repo.git',
      'https://github.com:443/acme/repo.git', 'git@github.com:acme/repo.git/', 'ssh://git@github.com/acme/repo.git/', 'ssh://git@ssh.github.com:443/acme/repo/',
    ];
    for (const url of accepted) {
      git(checkout.root, 'config', 'remote.origin.url', url);
      assert.deepEqual(await tokenModule.resolveRepository(checkout), { owner: 'acme', repo: 'repo' }, url);
    }
    const refused = [
      'http://github.com/acme/repo', 'https://github.com.evil.test/acme/repo', 'https://evil.test/github.com/acme/repo', 'https://github.com@evil.test/acme/repo',
      'https://user:s3cret@gitlab.com/acme/repo', 'https://github.com/acme', 'https://github.com/acme/repo/extra', 'https://github.com/acme/repo?x=1',
      'https://github.com/acme/repo#x', 'https://github.com/acme/..', 'https://github.com/ac_me/repo', 'git@evil.test:acme/repo', 'git@github.com:/acme/repo',
      'ssh://git@ssh.github.com/acme/repo', 'ssh://git@github.com:443/acme/repo', 'ssh://s3cret@github.com/acme/repo',
      'https://github.com:8443/acme/repo', 'https://github.com:443@evil.test/acme/repo', 'git@github.com:acme/repo//', 'ssh://git@github.com/acme/repo.git/extra',
      'https://evil.test\\@github.com/acme/repo', 'https://evil.test\\@github.com:443/acme/repo',
    ];
    for (const url of refused) {
      git(checkout.root, 'config', 'remote.origin.url', url);
      await assert.rejects(tokenModule.resolveRepository(checkout),
        (error) => /^token: origin is not .*set GITHUB_REPOSITORY=<owner>\/<repo>$/.test(error.message) && !error.message.includes('s3cret'), url);
    }
    // The variables git exports to a credential helper must not redirect the lookup.
    git(checkout.root, 'config', 'remote.origin.url', accepted[0]);
    await withCheckout(async (other) => {
      git(other.root, 'remote', 'add', 'origin', 'https://github.com/other/other');
      const gitDir = path.join(other.root, '.git');
      const env = { ...checkout.env, GIT_DIR: gitDir, GIT_COMMON_DIR: gitDir, GIT_WORK_TREE: other.root,
        GIT_CONFIG_PARAMETERS: "'remote.origin.url=https://github.com/other/other'",
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.https://github.com/other/.insteadOf', GIT_CONFIG_VALUE_0: 'https://github.com/acme/' };
      assert.deepEqual(await tokenModule.resolveRepository({ ...checkout, env }), { owner: 'acme', repo: 'repo' });
    });
  });
});

test('resolveRepository: no origin or no git is one line with the next action', async () => {
  await withCheckout(async (checkout) => {
    const expected = /^GitHubError: token: cannot read the origin remote; add it, or set GITHUB_REPOSITORY=<owner>\/<repo>$/;
    await assert.rejects(tokenModule.resolveRepository(checkout), expected);
    await assert.rejects(tokenModule.resolveRepository({ ...checkout, env: { PATH: checkout.root } }), expected);
  });
});

test('CODEOWNERS protects the token wrapper', async () => {
  assert.match(await readFile(path.join(ROOT, '.github/CODEOWNERS'), 'utf8'), /^\/scripts\/agent\/token\* +@\S+\r?$/m);
});

test('fetchBotUserId: reads the bot user id', async () => {
  const client = createFixtureClient({ 'GET /users/demo-agent%5Bbot%5D': { status: 200, data: { id: 42 } } });
  assert.equal(await fetchBotUserId(client, 'demo-agent[bot]'), 42);
});

test('nodeVersionError: names Node 24 for an older major, null from 24 on', () => {
  assert.match(nodeVersionError('22.23.4'), /Node 24 or newer \(running 22\.23\.4\)/);
  assert.equal(nodeVersionError('24.0.0'), null);
  assert.equal(nodeVersionError('26.13.1'), null);
});

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TOKEN_SCRIPT = fileURLToPath(new URL('./token.mjs', import.meta.url));
const AUTO = ['node', 'scripts/agent/checkpoint.mjs', '--auto'];
const HOOK_COMMAND = 'node scripts/agent/token.mjs exec -- node scripts/agent/checkpoint.mjs --auto';
const CREDENTIAL_ERROR = 'token: set GROUNDWORK_AGENT_CLIENT_ID to the App client ID\n';

const runToken = (args, configure) => runWrapper(['exec', '--', ...args], configure);

async function runWrapper(argv, configure, script = TOKEN_SCRIPT) {
  const directory = await mkdtemp(path.join(tmpdir(), 'token-wrapper-'));
  const childFile = path.join(directory, 'child');
  const fetchFile = path.join(directory, 'fetch');
  const recorder = path.join(directory, 'recorder.mjs');
  const stub = `import { appendFileSync } from 'node:fs';
    if (!process.argv[1]?.endsWith('token.mjs')) appendFileSync(${JSON.stringify(childFile)}, 'child');
    globalThis.fetch = async (input) => {
      appendFileSync(${JSON.stringify(fetchFile)}, String(input) + '\\n');
      const pathname = new URL(input).pathname;
      const installation = { id: 7, account: { login: pathname.split('/')[2] } };
      const data = pathname.endsWith('/installation') ? installation : pathname.endsWith('/access_tokens') ? { token: 'test' } : { id: 42 };
      return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    };`;
  await writeFile(recorder, stub);
  const env = {
    PATH: path.dirname(process.execPath), APPDATA: directory,
    NODE_OPTIONS: `--import=${pathToFileURL(recorder).href}`, ...(configure ? await configure(directory) : {}),
  };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  try {
    const result = spawnSync(process.execPath, [script, ...argv], { cwd: ROOT, env, encoding: 'utf8', timeout: 15_000 });
    const fetches = existsSync(fetchFile) ? (await readFile(fetchFile, 'utf8')).trim().split('\n') : [];
    return { result, child: existsSync(childFile), fetches };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('automatic checkpoint skips without agent credentials', async () => {
  const { result, child, fetches } = await runToken(AUTO);
  assert.equal(result.status, 0, JSON.stringify({ stdout: result.stdout, stderr: result.stderr }));
  assert.match(result.stdout, /GROUNDWORK_AGENT_CLIENT_ID/);
  assert.match(result.stdout, /GROUNDWORK_AGENT_KEY_FILE/);
  assert.match(result.stdout, /docs\/setup\.md/);
  assert.equal(result.stderr, '');
  assert.equal(child, false);
  assert.deepEqual(fetches, []);
});

test('only the exact automatic checkpoint skips without credentials', async () => {
  const cases = [
    ['node', 'scripts/agent/checkpoint.mjs', '--session', 'S'], ['node', 'scripts/agent/checkpoint.mjs'], ['node', 'scripts/agent/next.mjs'],
    [...AUTO, 'extra'], ['node', '--auto', 'scripts/agent/checkpoint.mjs'], ['node', './scripts/agent/checkpoint.mjs', '--auto'],
    ['node', path.join(ROOT, 'scripts/agent/checkpoint.mjs'), '--auto'], ['node', 'scripts\\agent\\checkpoint.mjs', '--auto'], [...AUTO, '--json'],
  ];
  for (const args of cases) {
    const { result, child, fetches } = await runToken(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stderr, CREDENTIAL_ERROR, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
    assert.equal(child, false, args.join(' '));
    assert.deepEqual(fetches, [], args.join(' '));
  }
});

test('configured but broken automatic-checkpoint credentials still fail', async () => {
  const cases = [
    [(directory) => ({ GROUNDWORK_AGENT_CLIENT_ID: 'Iv1', GROUNDWORK_AGENT_KEY_FILE: path.join(directory, 'missing.pem') }), /cannot read the App private key/],
    [async (directory) => {
      const keyFile = path.join(directory, 'invalid.pem');
      await writeFile(keyFile, 'not a PEM');
      return { GROUNDWORK_AGENT_CLIENT_ID: 'Iv1', GROUNDWORK_AGENT_KEY_FILE: keyFile };
    }, /private key is not a usable RSA PEM/],
  ];
  if (process.platform === 'win32') {
    const { apps } = JSON.parse(await readFile(path.join(ROOT, '.github/groundwork/config.json'), 'utf8'));
    for (const json of ['{', '{}']) cases.push([async (directory) => {
      const store = path.join(directory, 'groundwork');
      await mkdir(store); await writeFile(path.join(store, `${apps.agent}.json`), json);
      return { GROUNDWORK_AGENT_KEY_FILE: path.join(directory, 'missing.pem') };
    }, /set GROUNDWORK_AGENT_CLIENT_ID/]);
  }
  for (const [configure, reason] of cases) {
    const { result, fetches } = await runToken(AUTO, configure);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim().split(/\r?\n/).length, 1);
    assert.match(result.stderr, reason);
    assert.deepEqual(fetches, []);
  }
});

test('exact automatic checkpoint with usable credentials still runs', async () => {
  const { result, child, fetches } = await runToken(AUTO, async (directory) => {
    const keyFile = path.join(directory, 'test-key.pem');
    await writeFile(keyFile, privateKey, { mode: 0o600 });
    return { GROUNDWORK_AGENT_CLIENT_ID: 'Iv1', GROUNDWORK_AGENT_KEY_FILE: keyFile, GITHUB_REPOSITORY: 'some-person/project' };
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /checkpoint skipped: no session id/);
  assert.equal(child, true);
  assert.equal(fetches.length, 3);
  assert.equal(fetches[0], 'https://api.github.com/repos/some-person/project/installation');
});

async function usableCredentials(directory) {
  const keyFile = path.join(directory, 'test-key.pem');
  await writeFile(keyFile, privateKey, { mode: 0o600 });
  return { GROUNDWORK_AGENT_CLIENT_ID: 'Iv1', GROUNDWORK_AGENT_KEY_FILE: keyFile };
}

test('credential get uses the same repository', async () => {
  const { result, fetches } = await runWrapper(['credential', 'get'],
    async (directory) => ({ ...await usableCredentials(directory), GITHUB_REPOSITORY: 'some-person/project' }));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, credentialOutput('get', 'test'));
  assert.equal(fetches[0], 'https://api.github.com/repos/some-person/project/installation');
});

test('the wrapper takes origin and the setup hint from its own checkout, not the cwd', async () => {
  await withCheckout(async ({ root }) => {
    for (const name of ['scripts/agent', 'scripts/lib', '.github/groundwork']) await mkdir(path.join(root, name), { recursive: true });
    for (const file of ['scripts/agent/token.mjs', 'scripts/lib/github.mjs', 'scripts/lib/config.mjs']) {
      await writeFile(path.join(root, file), await readFile(path.join(ROOT, file)));
    }
    const config = JSON.parse(await readFile(path.join(ROOT, '.github/groundwork/config.json'), 'utf8'));
    await writeFile(path.join(root, '.github/groundwork/config.json'), JSON.stringify({ ...config, org: 'fixture-org' }));
    git(root, 'remote', 'add', 'origin', 'git@github.com:fixture-org/fixture-repo.git');
    const script = path.join(root, 'scripts/agent/token.mjs');
    const skipped = await runWrapper(['exec', '--', ...AUTO], undefined, script);
    assert.ok(skipped.result.stdout.includes(`see https://github.com/fixture-org/${config.controlRepo}/blob/main/docs/setup.md`), skipped.result.stdout);
    const found = await runWrapper(['credential', 'get'], async (directory) => ({ ...await usableCredentials(directory), PATH: process.env.PATH }), script);
    assert.equal(found.result.status, 0, found.result.stderr);
    assert.equal(found.fetches[0], 'https://api.github.com/repos/fixture-org/fixture-repo/installation');
  });
});

test('credential source configuration distinguishes absence from an access failure', () => {
  const sources = { env: { APPDATA: 'C:\\store' }, platform: 'win32', slug: 'agent' };
  const absent = () => { const error = new Error('missing'); error.code = 'ENOENT'; throw error; };
  const denied = () => { const error = new Error('denied'); error.code = 'EACCES'; throw error; };
  assert.equal(tokenModule.credentialSourcesConfigured(sources, absent), false);
  assert.equal(tokenModule.credentialSourcesConfigured(sources, denied), true);
  const keyOnly = { ...sources, env: { ...sources.env, GROUNDWORK_AGENT_KEY_FILE: 'missing.pem' } };
  assert.equal(tokenModule.credentialSourcesConfigured(keyOnly, (file) => file.endsWith('.json') ? undefined : absent()), true);
  assert.equal(tokenModule.credentialSourcesConfigured({ ...sources, platform: 'linux' }, absent), false);
});

test('the hook command is the exact command the wrapper skips', () => {
  assert.deepEqual(HOOK_COMMAND.split(' '), ['node', 'scripts/agent/token.mjs', 'exec', '--', ...AUTO]);
});
