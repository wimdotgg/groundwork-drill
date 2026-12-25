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

test('mintInstallationToken: org installation lookup, then token; failures are one line', async () => {
  const calls = [];
  const client = createFixtureClient({
    'GET /orgs/acme/installation': { status: 200, data: { id: 7 } },
    'POST /app/installations/7/access_tokens': { status: 201, data: { token: 'ghs_x' } },
  }, { onCall: (record) => calls.push(`${record.method} ${record.path}`) });
  assert.equal(await mintInstallationToken(client, 'acme'), 'ghs_x');
  assert.deepEqual(calls, ['GET /orgs/acme/installation', 'POST /app/installations/7/access_tokens']);
  const noInstallation = createFixtureClient({ 'GET /orgs/acme/installation': { status: 200, data: {} } });
  await assert.rejects(mintInstallationToken(noInstallation, 'acme'), /acme has no installation/);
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

async function runToken(args, configure) {
  const directory = await mkdtemp(path.join(tmpdir(), 'token-wrapper-'));
  const childFile = path.join(directory, 'child');
  const fetchFile = path.join(directory, 'fetch');
  const recorder = path.join(directory, 'recorder.mjs');
  const stub = `import { appendFileSync } from 'node:fs';
    if (!process.argv[1]?.endsWith('token.mjs')) appendFileSync(${JSON.stringify(childFile)}, 'child');
    globalThis.fetch = async (input) => {
      appendFileSync(${JSON.stringify(fetchFile)}, String(input) + '\\n');
      const pathname = new URL(input).pathname;
      const data = pathname.endsWith('/installation') ? { id: 7 } : pathname.endsWith('/access_tokens') ? { token: 'test' } : { id: 42 };
      return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    };`;
  await writeFile(recorder, stub);
  const env = {
    PATH: path.dirname(process.execPath), APPDATA: directory,
    NODE_OPTIONS: `--import=${pathToFileURL(recorder).href}`, ...(configure ? await configure(directory) : {}),
  };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  try {
    const result = spawnSync(process.execPath, [TOKEN_SCRIPT, 'exec', '--', ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 15_000 });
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
    return { GROUNDWORK_AGENT_CLIENT_ID: 'Iv1', GROUNDWORK_AGENT_KEY_FILE: keyFile };
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /checkpoint skipped: no session id/);
  assert.equal(child, true);
  assert.equal(fetches.length, 3);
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
