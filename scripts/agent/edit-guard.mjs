import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, basename, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);
const ISSUE_BRANCH = /^(issue|epic|plan|sync)\/[1-9][0-9]*$/;
const GIT_ENV_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES', 'GIT_OBJECT_DIRECTORY'];
const SETUP_FILES = new Set(['.github/groundwork/config.json', '.github/CODEOWNERS', '.release-please-manifest.json', 'version.txt', 'CHANGELOG.md']);
const SETUP_DOC = /^docs\/runs\/\d{4}-\d{2}-\d{2}-setup-consent\.md$/;
// All Git calls of one check share this, counted from process start; the hook in .claude/settings.json stops the guard at 15 s.
const GIT_BUDGET_MS = 10000;
const WARNINGS = {
  input: ['The edit guard received empty or malformed hook input', 'retry the edit; if it repeats, ask the owner to inspect the hook'],
  path: ['The edit guard received no file path', 'retry the edit; if it repeats, ask the owner to inspect the hook configuration'],
  missingGit: ['Git was not found', 'put git on PATH, then retry the edit'],
  timeout: ['Git timed out while checking the edit', 'retry the edit; if it repeats, ask the owner to inspect the repository'],
  git: ['Git refused the repository or failed while checking it', 'run `git status` in that folder, then retry the edit'],
  other: ['The edit guard hit an unexpected problem', 'retry the edit; if it repeats, ask the owner to inspect the guard'],
};
function warning(kind) {
  const [problem, next] = WARNINGS[kind];
  return { systemMessage: `${problem}. The edit was not checked. Next step: ${next}.` };
}
function failure(error) {
  if (error.name === 'MissingFilePath') return warning('path');
  if (error.isGitError && error.code === 'ENOENT') return warning('missingGit');
  if (error.isGitError && error.killed) return warning('timeout');
  if (error.isGitError) return warning('git');
  return warning('other');
}
function gitEnvironment() {
  const env = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' };
  for (const key of GIT_ENV_KEYS) delete env[key];
  return env;
}
export function runGit(directory, args) {
  // execFile treats a timeout of 0 as no limit.
  const timeout = Math.max(1, Math.ceil(GIT_BUDGET_MS - performance.now()));
  const options = { encoding: 'utf8', env: gitEnvironment(), timeout, windowsHide: true };
  return new Promise((resolvePromise, reject) => {
    execFile('git', ['-C', directory, ...args], options, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr, isGitError: true }));
      else resolvePromise(stdout.trim());
    });
  });
}
function resolveTarget(filePath, cwd) {
  let current = resolve(cwd, filePath);
  const missing = [];
  while (!existsSync(current) || (missing.length > 0 && !statSync(current).isDirectory())) {
    missing.unshift(basename(current));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const existing = realpathSync.native(current);
  if (!statSync(existing).isDirectory()) return { directory: dirname(existing), target: existing };
  return { directory: existing, target: join(existing, ...missing) };
}
function isExternalError(error, directory) {
  const text = String(error?.stderr).toLowerCase();
  if (text.includes('must be run in a work tree')) return true;
  if (!text.includes('not a git repository')) return false;
  let current = directory;
  while (!existsSync(join(current, '.git'))) {
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
  return false;
}
async function repository(directory, run) {
  try {
    const [common, root] = (await run(directory, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'])).split(/\r?\n/);
    return { common: realpathSync.native(common), root };
  } catch (error) {
    if (isExternalError(error, directory)) return null;
    throw error;
  }
}
async function branch(directory, run) {
  try { return await run(directory, ['symbolic-ref', '--quiet', 'HEAD']).then((ref) => ref.replace(/^refs\/heads\//, '')); }
  catch (error) { if (error.code === 1 && !error.stdout && !error.stderr) return null; throw error; }
}
async function ignored(directory, file, run) {
  try {
    await run(directory, ['check-ignore', '-q', '--', `./${file}`]);
    return true;
  } catch (error) {
    if (error.code === 1 && !error.stderr) return false;
    throw error;
  }
}
function setupAllowed(file, env = process.env) {
  if (!SETUP_FILES.has(file) && !SETUP_DOC.test(file)) return false;
  const stateFile = env.GROUNDWORK_SETUP_STATE_FILE
    || (process.platform === 'win32' && env.APPDATA ? join(env.APPDATA, 'groundwork', 'setup-state.json') : null);
  if (!stateFile) return false;
  try {
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (state?.schemaVersion !== 1 || !state.steps || typeof state.steps !== 'object' || Array.isArray(state.steps)) return false;
    const step = state.steps['repo-copy'];
    return step === undefined || step?.status === 'pending';
  } catch { return false; }
}
function gwCommand(root, guardFile) {
  if (existsSync(join(root, 'scripts', 'gw.mjs'))) return 'node scripts/gw.mjs';
  const fallback = resolve(dirname(guardFile), '..', 'gw.mjs').split(sep).join('/');
  return `node "${fallback}"`;
}
function denyReason(repo, target, currentBranch, sessionId) {
  const file = relative(repo.root, target) || basename(target);
  const location = currentBranch ? `on branch '${currentBranch}'` : 'on a detached HEAD';
  const session = typeof sessionId === 'string' && /^[A-Za-z0-9._-]+$/.test(sessionId) ? `'${sessionId}'` : 'your session id';
  return `Blocked the edit of ${file} in checkout ${repo.root}.\n`
    + `The checkout is ${location}, not on an issue branch. Every change to this repository, new files included, needs an `
    + 'issue first; nothing was written.\n'
    + 'Next steps, run in that checkout folder:\n'
    + `1. If the issue exists, run \`${repo.gw} start --issue N\`. If not, write a draft with the headings from `
    + `\`.github/groundwork/templates/\` to \`.artifacts/issue.md\`, then run `
    + `\`${repo.gw} start --type Feature --size S --title "TITLE" --body-file .artifacts/issue.md\`. `
    + 'Type is Feature, Bug, Chore or Spike; size is S or M. If Git does not ignore `.artifacts/` here, keep the draft '
    + 'outside the repository and pass that path instead.\n'
    + `2. Run the claim command it prints, replacing SESSION_ID with ${session} and MODEL/HARNESS with this session's model and harness `
    + '(for example claude-opus-5-6/claude-code).\n'
    + '3. Run `git fetch origin`, then `git switch issue/N`, and repeat the edit. If git refuses the switch, '
    + 'commit or move the changes it names, or continue in the worktree it names.';
}
export async function check(input, { guardFile = fileURLToPath(import.meta.url), runGit: run = runGit } = {}) {
  if (!TOOLS.has(input.tool_name)) return null;
  if (typeof input.tool_input?.file_path !== 'string') throw Object.assign(new Error(), { name: 'MissingFilePath' });
  const { directory, target } = resolveTarget(input.tool_input.file_path, input.cwd);
  const pendingBranch = branch(directory, run);
  // A branch error counts only once the repository is known; until then it must not surface as an unhandled rejection.
  pendingBranch.catch(() => {});
  const repo = await repository(directory, run);
  if (!repo) return null;
  const currentBranch = await pendingBranch;
  if (currentBranch && ISSUE_BRANCH.test(currentBranch)) return null;
  const ownCommon = realpathSync.native(await run(dirname(guardFile), ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  if (relative(repo.common, ownCommon) !== '') return null;
  const gitPath = relative(repo.root, target).split(sep).join('/');
  if (setupAllowed(gitPath) || await ignored(repo.root, gitPath, run)) return null;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: denyReason({ ...repo, gw: gwCommand(repo.root, guardFile) }, target, currentBranch, input.session_id) } };
}
async function readStdin() {
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}
export async function main({ runGit: injectedGit } = {}) {
  let output;
  try {
    let input;
    try { input = JSON.parse(await readStdin()); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    if (!input || typeof input !== 'object' || typeof input.tool_name !== 'string') output = warning('input');
    else output = await check(input, { runGit: injectedGit ?? runGit });
  } catch (error) {
    output = failure(error);
  }
  if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = 0;
}
// Old Node leaves import.meta.main undefined; testing only true would silently disable the guard there.
if (import.meta.main !== false) main();
