import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isSha } from './facts.mjs';

const DEFAULT_LIMITS = Object.freeze({ commits: 50, bytes: 512 * 1024 * 1024, totalMs: 300_000, commandMs: 120_000 });
const SIZE_CHECK_MS = 100;
const MAX_OUTPUT_LENGTH = 1024 * 1024;
const MAX_REASON_LENGTH = 200;
const IS_WINDOWS = process.platform === 'win32';
// The rules of `git check-ref-format --branch`, so that a bad name is refused before Git starts.
const FORBIDDEN_IN_BRANCH = /^[-/.]|[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|\/\.|\.lock(?:\/|$)|[/.]$|^HEAD$/;
const BASE = 'refs/private/base';
const HEAD = 'refs/private/head';
// In a bare repository Git reads a PR's .gitattributes only when told to (attr.tree); info/attributes wins even then.
const NEUTRAL_ATTRIBUTES = '* !merge !text !eol !ident !filter !diff\n';

const isBranchName = (name) => typeof name === 'string' && name !== '' && !FORBIDDEN_IN_BRANCH.test(name);
const isLimit = (value) => Number.isSafeInteger(value) && value > 0;
const encodeToken = (token) => Buffer.from(`x-access-token:${token}`).toString('base64');

function inputProblem({ headSha, baseRef, limits }) {
  if (!isSha(headSha)) return 'the head is not a full commit SHA';
  if (!isBranchName(baseRef)) return 'the base is not a valid branch name';
  return Object.values(limits).every(isLimit) ? null : 'a limit is not a positive whole number';
}

/** A home without Git files hides the user's Git configuration, global attributes and saved logins. */
function gitEnvironment(home, token) {
  const inherited = Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name));
  // Small fetches stay packs too, so the size check has one folder to measure.
  const settings = [['fetch.unpackLimit', '1']];
  if (token) settings.push(['http.extraHeader', `Authorization: Basic ${encodeToken(token)}`]);
  return {
    ...Object.fromEntries(inherited),
    HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file:https',
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])),
  };
}

/** Fetch runs helper processes that keep downloading when only their parent is stopped. */
function killTree(child) {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (IS_WINDOWS) spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
  else process.kill(-child.pid, 'SIGKILL');
}

function runGit({ cwd, env, limits, deadline }, args, limitProblem) {
  const timeLeft = Math.min(limits.commandMs, deadline - performance.now());
  if (timeLeft <= 0) throw new Error('the time limit was reached');
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !IS_WINDOWS });
    const output = { stdout: '', stderr: '' };
    let stopReason = null;
    const stop = (reason) => {
      if (reason === null || stopReason !== null) return;
      stopReason = reason;
      killTree(child);
    };
    for (const name of ['stdout', 'stderr']) {
      child[name].setEncoding('utf8').on('data', (text) => {
        output[name] += text;
        if (output[name].length > MAX_OUTPUT_LENGTH) stop('Git printed too much');
      });
    }
    const timers = [setTimeout(stop, timeLeft, 'the time limit was reached'), setInterval(() => stop(limitProblem()), SIZE_CHECK_MS)];
    child.on('error', reject);
    // Waiting for close, not exit, means the helper processes are gone too.
    child.on('close', (code) => {
      timers.forEach(clearTimeout);
      if (stopReason === null) resolve({ code, ...output });
      else reject(new Error(stopReason));
    });
  });
}

async function git(repository, args, { answers = [0], limitProblem = () => null } = {}) {
  const { code, stdout, stderr } = await runGit(repository, args, limitProblem);
  if (!answers.includes(code)) throw new Error(`git ${args[0]} failed: ${stderr}`);
  return { code, text: stdout.trim() };
}

function packBytes(cwd) {
  const folder = path.join(cwd, 'objects', 'pack');
  const sizeOf = (name) => statSync(path.join(folder, name), { throwIfNoEntry: false })?.size ?? 0;
  return readdirSync(folder).reduce((total, name) => total + sizeOf(name), 0);
}

async function fetchCommits(repository, { remoteUrl, headSha, baseRef }) {
  const { cwd, limits } = repository;
  await git(repository, ['init', '--quiet', '--bare', '--template=', '.']);
  await mkdir(path.join(cwd, 'info'));
  await writeFile(path.join(cwd, 'info', 'attributes'), NEUTRAL_ATTRIBUTES);
  const limitProblem = () => (packBytes(cwd) > limits.bytes ? `the fetch passed the size limit of ${limits.bytes} bytes` : null);
  await git(repository, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--no-write-fetch-head',
    '--end-of-options', remoteUrl, `refs/heads/${baseRef}:${BASE}`, `${headSha}:${HEAD}`], { limitProblem });
  // A small fetch ends before the first check.
  const problem = limitProblem();
  if (problem !== null) throw new Error(problem);
}

async function isOnBase(repository, commit) {
  const { code } = await git(repository, ['merge-base', '--is-ancestor', commit, BASE], { answers: [0, 1] });
  return code === 0;
}

/**
 * The base commit that a merge brings in, or null. An Epic takes the base in through a sync branch, so the merged commit may also be
 * one merge of the base into the same previous commit. With the same files it adds nothing that the merge itself does not show.
 */
async function mergedBaseCommit(repository, tree, [previous, merged]) {
  if (await isOnBase(repository, merged)) return merged;
  const { text } = await git(repository, ['rev-list', '--no-walk', '--no-commit-header', '--format=%T %P', merged]);
  const [syncTree, ...syncParents] = text.split(' ');
  if (syncParents.length !== 2 || syncParents[0] !== previous || syncTree !== tree) return null;
  return await isOnBase(repository, syncParents[1]) ? syncParents[1] : null;
}

/** Why a commit is not a clean update of its first parent, or null when it is one. */
async function breakReason(repository, tree, parents) {
  if (parents.length < 2) return 'it is an ordinary commit, not a merge of the base branch';
  if (parents.length > 2) return `it merges ${parents.length} parents; a clean update has exactly two`;
  const baseCommit = await mergedBaseCommit(repository, tree, parents);
  if (baseCommit === null) return 'its second parent is not on the base branch, nor a merge of it into the first parent with the same files';
  const merge = await git(repository, ['merge-tree', '--write-tree', '--no-messages', parents[0], baseCommit], { answers: [0, 1] });
  if (merge.code === 1) return 'the merge has a conflict, so its files were decided by hand';
  return merge.text === tree ? null : 'its files differ from the merge that Gate computes';
}

async function walk(repository, progress) {
  const { commits: maxCommits } = repository.limits;
  const from = [];
  const { text } = await git(repository, ['rev-list', '--first-parent', `--max-count=${maxCommits + 1}`, '--no-commit-header', '--format=%H %T %P', HEAD]);
  if (!text.startsWith(progress.commit.toLowerCase())) throw new Error('the head is not a commit');
  for (const [index, line] of text.split('\n').entries()) {
    const [commit, tree, ...parents] = line.trim().split(' ');
    progress.commit = commit;
    if (index === maxCommits) throw new Error(`the limit of ${maxCommits} commits was reached`);
    const reason = await breakReason(repository, tree, parents);
    if (reason !== null) return { from, stop: { commit, reason } };
    from.push(parents[0]);
  }
  throw new Error('the history ended without an ordinary commit');
}

async function compute({ limits, token, ...input }, progress) {
  const problem = inputProblem({ ...input, limits });
  if (problem !== null) throw new Error(problem);
  const deadline = performance.now() + limits.totalMs;
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'groundwork-clean-update-'));
  try {
    const cwd = path.join(temporary, 'repo');
    await mkdir(cwd);
    const repository = { cwd, env: gitEnvironment(temporary, token), limits, deadline };
    await fetchCommits(repository, input);
    return await walk(repository, progress);
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function plainReason(error, token) {
  const secrets = token ? [encodeToken(token), String(token)] : [];
  const text = secrets.reduce((cleaned, secret) => cleaned.replaceAll(secret, '[redacted]'), String(error.message));
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_LENGTH);
}

/**
 * Finds the earlier commits of a PR that differ from its head only by clean updates from the base branch.
 * Git runs in an empty bare repository: nothing is checked out and nothing from the PR is executed.
 * @returns {Promise<{ from: string[]|null, stop: { commit: string, reason: string }|null }>}
 *   from: commits from which the head is reached only by clean updates; null = not computed.
 *   stop: the commit that ended the chain, or that could not be judged, and why.
 */
export async function findCleanUpdates(input) {
  const { remoteUrl, headSha, baseRef, token, limits } = input ?? {};
  const progress = { commit: String(headSha) };
  try {
    return await compute({ remoteUrl, headSha, baseRef, token, limits: { ...DEFAULT_LIMITS, ...limits } }, progress);
  } catch (error) {
    return { from: null, stop: { commit: progress.commit, reason: plainReason(error, token) } };
  }
}
