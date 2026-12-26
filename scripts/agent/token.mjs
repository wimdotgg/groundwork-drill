import { execFile, spawn } from 'node:child_process';
import { createSign } from 'node:crypto';
import { accessSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GitHubError, apiPath, createClient, repoFromEnv } from '../lib/github.mjs';
import { loadConfig, repoRoot } from '../lib/config.mjs';

/** @typedef {import('../lib/github.mjs').GitHubClient} GitHubClient */
/** @typedef {import('../lib/github.mjs').RepoRef} RepoRef */
/** @typedef {{ env: Record<string, string|undefined>, platform: string, slug: string,
 *   readText: (file: string) => Promise<string>, decryptDpapi: (file: string) => Promise<string> }} KeySources */

const KEY_FILE_VARIABLE = 'GROUNDWORK_AGENT_KEY_FILE';
const CLIENT_ID_VARIABLE = 'GROUNDWORK_AGENT_CLIENT_ID';
const GIT_HELPER_KEY = 'credential.https://github.com.helper';
const JWT_BACKDATE_SECONDS = 60;
const JWT_VALID_SECONDS = 540;
const DPAPI_SCRIPT = '$s = Get-Content $env:GROUNDWORK_DPAPI_FILE | ConvertTo-SecureString; '
  + '[Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))';
const USAGE = 'usage: token.mjs exec -- <command> [args...] | token.mjs credential <get|store|erase>';

const MIN_NODE_MAJOR = 24;
const NOT_INSTALLED_STATUSES = [403, 404];
const OWNER_PATTERN = /^[A-Za-z0-9-]+$/;
const REPO_PATTERN = /^[A-Za-z0-9._-]+$/;
const ORIGIN_PATTERNS = [
  /^https:\/\/(?:[^\\/?#@]*@)?github\.com(?::443)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i,
  /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i,
  /^ssh:\/\/git@(?:github\.com(?::22)?|ssh\.github\.com:443)\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i,
];
// Git or the caller can set these, and they would point the exec parent and the credential helper at different repositories.
const GIT_REDIRECT_VARIABLES = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT'];
const REPOSITORY_OVERRIDE = 'set GITHUB_REPOSITORY=<owner>/<repo>';

/**
 * Every agent script ends with `if (import.meta.main)`, which an old Node leaves undefined, so the script would
 * exit 0 having done nothing. Every script imports this module, so the check below runs for all of them.
 * @param {string} version `process.versions.node`
 * @returns {string|null} the one-line error, or null when the version is supported
 */
export function nodeVersionError(version) {
  if (Number(version.split('.')[0]) >= MIN_NODE_MAJOR) return null;
  return `groundwork agent scripts need Node ${MIN_NODE_MAJOR} or newer (running ${version})`;
}

const unsupportedNode = nodeVersionError(process.versions.node);
if (unsupportedNode) {
  console.error(unsupportedNode);
  process.exit(1);
}

/** @returns {string|undefined} where setup stores `<slug><suffix>` on Windows */
function windowsStorePath({ env, platform, slug }, suffix) {
  if (platform !== 'win32' || !env.APPDATA) return undefined;
  return path.win32.join(env.APPDATA, 'groundwork', `${slug}${suffix}`);
}

function sourceConfigured(file, checkAccess) {
  if (!file) return false;
  try {
    checkAccess(file);
    return true;
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}

/** Only an absent source can be skipped; a present but broken source must keep the existing failure. */
export function credentialSourcesConfigured(sources, checkAccess = accessSync) {
  const client = Boolean(sources.env[CLIENT_ID_VARIABLE]) || sourceConfigured(windowsStorePath(sources, '.json'), checkAccess);
  const key = Boolean(sources.env[KEY_FILE_VARIABLE]) || sourceConfigured(windowsStorePath(sources, '.pem.dpapi'), checkAccess);
  return client && key;
}

const isAutomaticCheckpoint = (rest) => rest.length === 4 && rest[1] === 'node' && rest[2] === 'scripts/agent/checkpoint.mjs' && rest[3] === '--auto';

/**
 * @param {KeySources} sources
 * @returns {Promise<string>} the App client ID: env first, else the Windows metadata file
 */
export async function resolveClientId(sources) {
  if (sources.env[CLIENT_ID_VARIABLE]) return sources.env[CLIENT_ID_VARIABLE];
  const metadataFile = windowsStorePath(sources, '.json');
  try {
    // PowerShell writes the metadata with a byte order mark, which JSON.parse rejects.
    const clientId = JSON.parse((await sources.readText(metadataFile)).replace(/^﻿/, '')).clientId;
    if (typeof clientId === 'string' && clientId !== '') return clientId;
  } catch {
    // No usable metadata file: fall through to the instruction.
  }
  throw new GitHubError(`token: set ${CLIENT_ID_VARIABLE} to the App client ID`);
}

/**
 * @param {KeySources} sources
 * @returns {Promise<string>} the App private key as PEM: key file first, else DPAPI on Windows
 */
export async function resolvePrivateKey(sources) {
  const keyFile = sources.env[KEY_FILE_VARIABLE];
  const dpapiFile = windowsStorePath(sources, '.pem.dpapi');
  if (!keyFile && !dpapiFile) throw new GitHubError(`token: set ${KEY_FILE_VARIABLE} to the App private key PEM path`);
  try {
    return await (keyFile ? sources.readText(keyFile) : sources.decryptDpapi(dpapiFile));
  } catch {
    throw new GitHubError(`token: cannot read the App private key; check ${keyFile ?? dpapiFile} or set ${KEY_FILE_VARIABLE}`);
  }
}

/**
 * @param {{ clientId: string, privateKey: string, now?: Date }} options
 * @returns {string} RS256 JWT
 */
export function createAppJwt({ clientId, privateKey, now = new Date() }) {
  const seconds = Math.floor(now.getTime() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = { iat: seconds - JWT_BACKDATE_SECONDS, exp: seconds + JWT_VALID_SECONDS, iss: clientId };
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}`;
  try {
    return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(privateKey, 'base64url')}`;
  } catch {
    throw new GitHubError('token: private key is not a usable RSA PEM');
  }
}

// "." and ".." pass the character set, but fetch would normalise them into another endpoint.
const isRepository = ({ owner, repo }) => OWNER_PATTERN.test(owner) && REPO_PATTERN.test(repo) && repo !== '.' && repo !== '..';

function repositoryFromEnv(env) {
  const malformed = 'token: GITHUB_REPOSITORY must be <owner>/<repo>; correct or unset it';
  let repository;
  try {
    repository = repoFromEnv(env);
  } catch {
    throw new GitHubError(malformed);
  }
  if (!isRepository(repository)) throw new GitHubError(malformed);
  return repository;
}

function readOrigin({ env, root }) {
  const gitEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !GIT_REDIRECT_VARIABLES.includes(name.toUpperCase())));
  return new Promise((resolve, reject) => {
    const unreadable = () => new GitHubError(`token: cannot read the origin remote; add it, or ${REPOSITORY_OVERRIDE}`);
    execFile('git', ['-C', root, 'remote', 'get-url', 'origin'], { env: gitEnv, windowsHide: true },
      (error, stdout) => (error ? reject(unreadable()) : resolve(stdout.trim())));
  });
}

/** @returns {Promise<RepoRef>} `GITHUB_REPOSITORY` when set, else the github.com repository of the origin of `root` */
export async function resolveRepository({ env, root }) {
  if (env.GITHUB_REPOSITORY) return repositoryFromEnv(env);
  const url = await readOrigin({ env, root });
  const match = ORIGIN_PATTERNS.map((pattern) => pattern.exec(url)).find(Boolean);
  const repository = match && { owner: match[1], repo: match[2] };
  // The URL stays out of the message: it can hold a credential.
  if (!repository || !isRepository(repository)) {
    throw new GitHubError(`token: origin is not a github.com repository URL; fix it, or ${REPOSITORY_OVERRIDE}`);
  }
  return repository;
}

function installationError({ owner, repo }, response, problem) {
  const detail = [response.status, response.data?.message].filter(Boolean).join(' ');
  return new GitHubError(`token: ${owner}/${repo}: ${problem} (HTTP ${detail}); install the agent App on ${owner} with access to ${repo}, then rerun`);
}

/**
 * @param {GitHubClient} client authenticated with the App JWT
 * @param {RepoRef} repository
 * @returns {Promise<string>} installation token covering every repository of the installation
 */
export async function mintInstallationToken(client, repository) {
  const options = { okStatuses: NOT_INSTALLED_STATUSES };
  const installation = await client.request('GET', apiPath('/repos/{owner}/{repo}/installation', repository), options);
  const id = installation.data?.id;
  if (typeof id !== 'number') throw installationError(repository, installation, 'no installation of this App');
  // A transferred repository redirects to the new owner, whose installation must not be used.
  if (installation.data.account?.login?.toLowerCase() !== repository.owner.toLowerCase()) {
    throw new GitHubError(`token: ${repository.owner}/${repository.repo}: the installation belongs to another account; `
      + 'update the origin remote or GITHUB_REPOSITORY');
  }
  const response = await client.request('POST', apiPath('/app/installations/{id}/access_tokens', { id }), options);
  if (!response.data?.token) throw installationError(repository, response, 'no installation token');
  return response.data.token;
}

/**
 * @param {GitHubClient} client authenticated with the installation token (the user endpoint rejects the App JWT)
 * @param {string} botLogin for example `my-app[bot]`
 * @returns {Promise<number>}
 */
export async function fetchBotUserId(client, botLogin) {
  const response = await client.request('GET', apiPath('/users/{login}', { login: botLogin }));
  if (typeof response.data?.id !== 'number') throw new GitHubError(`token: user ${botLogin} not found`);
  return response.data.id;
}

/**
 * @param {{ baseEnv: Record<string, string|undefined>, token: string, slug: string, botId: number,
 *   execPath: string, scriptPath: string }} options
 * @returns {Record<string, string|undefined>} environment for the child process
 */
export function buildChildEnv({ baseEnv, token, slug, botId, execPath, scriptPath }) {
  const botLogin = `${slug}[bot]`;
  const email = `${botId}+${botLogin}@users.noreply.github.com`;
  // Forward slashes survive the sh that git runs helpers through; backslashes do not.
  const helper = `!"${execPath.replaceAll('\\', '/')}" "${scriptPath.replaceAll('\\', '/')}" credential`;
  return {
    ...baseEnv,
    GH_TOKEN: token,
    GIT_AUTHOR_NAME: botLogin,
    GIT_COMMITTER_NAME: botLogin,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_EMAIL: email,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: GIT_HELPER_KEY,
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: GIT_HELPER_KEY,
    GIT_CONFIG_VALUE_1: helper,
  };
}

/**
 * @param {string} action git credential action: get, store or erase
 * @param {string} token
 * @returns {string} what the helper prints to stdout
 */
export function credentialOutput(action, token) {
  return action === 'get' ? `username=x-access-token\npassword=${token}\n` : '';
}

function decryptWithPowershell(file) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', DPAPI_SCRIPT], {
      env: { ...process.env, GROUNDWORK_DPAPI_FILE: file },
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(output) : reject(new Error('decrypt failed'))));
  });
}

function runChild(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: 'inherit' });
    child.on('error', (error) => reject(new GitHubError(`token: cannot run ${command}: ${error.code ?? 'spawn failed'}`)));
    child.on('close', (code) => resolve(code ?? 1));
  });
}

async function main(argv) {
  const [mode, ...rest] = argv;
  const isCredential = mode === 'credential';
  if (isCredential && rest[0] !== 'get') return 0;
  if (!isCredential && (mode !== 'exec' || rest[0] !== '--' || rest.length < 2)) throw new GitHubError(USAGE);
  const root = repoRoot(import.meta.url);
  const config = await loadConfig({ root });
  const slug = config.apps.agent;
  if (!slug) throw new GitHubError('token: config.json has no apps.agent');
  const sources = {
    env: process.env, platform: process.platform, slug,
    readText: (file) => readFile(file, 'utf8'), decryptDpapi: decryptWithPowershell,
  };
  if (!isCredential && isAutomaticCheckpoint(rest) && !credentialSourcesConfigured(sources)) {
    // Projects made from the template have no docs/setup.md of their own.
    const setupPage = `https://github.com/${config.org}/${config.controlRepo}/blob/main/docs/setup.md`;
    process.stdout.write(`token: automatic checkpoint skipped; set ${CLIENT_ID_VARIABLE} and ${KEY_FILE_VARIABLE}; see ${setupPage}\n`);
    return 0;
  }
  const jwt = createAppJwt({ clientId: await resolveClientId(sources), privateKey: await resolvePrivateKey(sources) });
  const repository = await resolveRepository({ env: process.env, root });
  const token = await mintInstallationToken(createClient({ env: process.env, token: jwt }), repository);
  if (isCredential) {
    process.stdout.write(credentialOutput('get', token));
    return 0;
  }
  const botId = await fetchBotUserId(createClient({ env: process.env, token }), `${slug}[bot]`);
  const scriptPath = fileURLToPath(import.meta.url);
  const env = buildChildEnv({ baseEnv: process.env, token, slug, botId, execPath: process.execPath, scriptPath });
  return runChild(rest[1], rest.slice(2), env);
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message.split(/\r?\n/)[0] : 'token: failed');
    process.exitCode = 1;
  }
}
