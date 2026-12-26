import { execFile } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildChildEnv, fetchBotUserId } from '../agent/token.mjs';
import { auditPlan, commitPlan } from '../kit-update.mjs';
import { loadConfig } from '../lib/config.mjs';
import { quote } from '../look-report.mjs';
import { cleanEnv, readBlobs, refuse, runGit, safeSettings, treeEntries } from './install-preview.mjs';

const EXECUTABLE_MODE = '100755';
const WORKTREE = 'groundwork-install';
const KEEP_BRANCH = 'it stays as it is; pass another setup issue with --issue, or have its owner remove the branch';
// The commit gets the planned bytes, whatever the clone has configured.
const WRITE_SETTINGS = {
  'core.autocrlf': 'false', 'core.sparseCheckout': 'false', 'commit.gpgSign': 'false', 'gc.auto': '0', 'maintenance.auto': 'false',
  // The empty tree: no .gitattributes of the project converts a file.
  'attr.tree': '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
};

/** Git in the clone and its worktrees; `publish` runs it as the agent App of the target, through the wrapper of the groundwork checkout. */
async function openProject({ clone, root, target }) {
  const settings = { ...await safeSettings(clone), ...WRITE_SETTINGS };
  const gitIn = (cwd) => async (args, input) => (await runGit(args, { cwd, input, settings })).toString().trimEnd();
  const options = Object.entries(settings).flatMap(([key, value]) => ['-c', `${key}=${value}`]);
  const wrapper = [path.join(root, 'scripts/agent/token.mjs'), 'exec', '--', 'git', ...options];
  const env = { ...cleanEnv(), GITHUB_REPOSITORY: target };
  const publish = (args, cwd) => promisify(execFile)(process.execPath, [...wrapper, ...args], { cwd, env, windowsHide: true })
    .catch((error) => { throw new Error(`git ${args[0]} failed: ${error.stderr?.trim() || error.code}`, { cause: error }); });
  return { git: gitIn(clone), gitIn, publish };
}

const filesOf = (rows) => new Map(rows.filter(({ type }) => type !== 'tree').map(({ path: name, mode, sha }) => [name, `${mode} ${sha}`]));
/** The same files on the same parent can come from somebody else. */
const isByAgent = ({ author, committer }, agent) => [author, committer].every(({ name, email }) => name === agent.name && email === agent.email);
const isInstall = (commit, { head, files, title, agent }) => {
  const found = filesOf(commit.rows);
  return isByAgent(commit, agent) && commit.message.trimEnd() === title && commit.parents.join() === head
    && found.size === files.size && [...files].every(([name, row]) => found.get(name) === row);
};

/** The agent App as the wrapper names it on a commit. */
async function readAgent({ client, root }) {
  const slug = (await loadConfig({ root })).apps.agent;
  const botId = await fetchBotUserId(client, `${slug}[bot]`);
  const env = buildChildEnv({ baseEnv: {}, token: '', slug, botId, execPath: '', scriptPath: '' });
  return { name: env.GIT_AUTHOR_NAME, email: env.GIT_AUTHOR_EMAIL };
}

async function localCommit(git, sha) {
  // Raw, because `git show` can run the signature program of the configuration.
  const [header, ...message] = (await git(['cat-file', 'commit', sha])).split('\n\n');
  const [author, committer] = ['author', 'committer'].map((role) => new RegExp(`^${role} (?<name>.*) <(?<email>.*)> `, 'm').exec(header)?.groups ?? {});
  const parents = [...header.matchAll(/^parent (\w+)$/gm)].map(([, parent]) => parent);
  return { author, committer, message: message.join('\n\n'), parents, rows: await treeEntries({ git: (...args) => git(args) }, sha) };
}

/** Every planned file with its bytes. */
async function readWrites({ entries, root, git }) {
  const settings = await safeSettings(root);
  const rows = entries.filter(({ content }) => content === undefined).map((entry) => ({ ...entry, type: 'blob' }));
  const blobs = await readBlobs({ bytes: (args, input) => runGit(args, { cwd: root, input, settings }) }, rows, rows.map((row) => row.path));
  return Promise.all(entries.map(async ({ path: name, mode, sha, content }) => {
    const bytes = blobs[name] ?? Buffer.from(content);
    return { path: name, type: 'blob', mode, sha: sha ?? await git(['hash-object', '--stdin'], bytes), content: bytes };
  }));
}

function requireDecided({ plan, rows }) {
  const present = new Set(rows.map((row) => row.path));
  const merged = new Set(plan.table.filter(({ decision }) => decision === 'merge').map((row) => row.path));
  const undecided = plan.entries.find((entry) => present.has(entry.path) && !merged.has(entry.path));
  if (undecided) refuse(`the plan would replace ${quote(undecided.path)} without the decision merge`, 'report this as a bug of groundwork');
}

/** A worktree of its own, so the files, the index and the branch that the person has in the clone never change. */
async function openWorktree(git, { branch, planned: { head }, isNew }) {
  const dir = path.join(await git(['rev-parse', '--path-format=absolute', '--git-common-dir']), WORKTREE);
  // Only a worktree on our branch is what a killed run left and is dropped below; anything else belongs to the person.
  const usedIn = await git(['for-each-ref', '--format=%(worktreepath)', `refs/heads/${branch}`]);
  const isOwn = usedIn !== '' && path.resolve(usedIn) === path.resolve(dir);
  if (usedIn && !isOwn) refuse(`${branch} is checked out in ${quote(usedIn)}`, 'switch that folder to another branch, then rerun');
  if (existsSync(dir) && !isOwn) refuse(`${quote(dir)} is no worktree on ${branch}, and the install needs that place`, 'move it away (git worktree move if git lists it), then rerun');
  const drop = async () => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    // Fails when none is registered; a second --force also takes one whose creation was cut short.
    await git(['worktree', 'remove', '--force', '--force', dir]).catch(() => {});
  };
  await drop();
  await git(['worktree', 'add', ...(isNew ? ['-b', branch, dir, head] : [dir, branch])]);
  return { dir, [Symbol.asyncDispose]: drop };
}

/**
 * Everything the commit of a preview needs, read before anything is written. Refuses when `issue/N` of the clone holds something else.
 * @param {{ clone: string, root: string, client: object }} place
 */
export async function readInstall({ clone, root, client }, { plan, pin, title }) {
  const project = await openProject({ clone, root, target: pin.target });
  const { git } = project;
  const branch = `issue/${pin.issue}`;
  const rows = await treeEntries({ git: (...args) => git(args) }, pin.head);
  requireDecided({ plan, rows });
  const writes = await readWrites({ entries: plan.entries, root, git });
  const planned = { head: pin.head, title, agent: await readAgent({ client, root }), files: new Map([...filesOf(rows), ...filesOf(writes)]) };
  const tip = await git(['for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`]);
  const hasCommit = tip !== '' && tip !== pin.head;
  if (hasCommit && !isInstall(await localCommit(git, tip), planned)) refuse(`the local branch ${branch} holds something else than this install`, KEEP_BRANCH);
  return { project, branch, writes, planned, isNew: tip === '', sha: hasCommit ? tip : null };
}

/** The sha of the one install commit on `issue/N` of the clone; created unless `readInstall` found it. */
export async function commitInstall(install) {
  const { project, writes, planned, sha } = install;
  if (sha) return sha;
  await using worktree = await openWorktree(project.git, install);
  const { dir } = worktree;
  const git = project.gitIn(dir);
  const isExecutable = ({ mode }) => mode === EXECUTABLE_MODE;
  const files = new Map(writes.map((write) => [write.path, { content: write.content, executable: isExecutable(write) }]));
  const audit = await auditPlan({ root: dir, git, writes: files, removals: [] });
  const publish = async ([, ...args]) => {
    // chmod does nothing on Windows.
    await git(['update-index', '--chmod=+x', '--', ...writes.filter(isExecutable).map((write) => write.path)]);
    await project.publish(args, dir);
    if (!isInstall(await localCommit(git, await git(['rev-parse', 'HEAD'])), planned)) throw new Error('git made a commit that is not the planned one: other bytes, modes, title or author');
  };
  await commitPlan({ root: dir, git, publish, plan: { writes: files, ...audit }, message: planned.title });
  // Awaited here, because the worktree is gone after the return.
  return await git(['rev-parse', 'HEAD']);
}
