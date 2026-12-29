import { execFile } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildChildEnv, fetchBotUserId } from '../agent/token.mjs';
import { auditPlan, commitPlan } from '../kit-update.mjs';
import { loadConfig } from '../lib/config.mjs';
import { quote } from '../look-report.mjs';
import { cleanEnv, INSTALL_TITLE, previewInstall, readBlobs, refuse, requireTarget, runGit, safeSettings, treeEntries } from './install-preview.mjs';

const EXECUTABLE_MODE = '100755';
const WORKTREE = 'groundwork-install';
const KEEP_BRANCH = 'it stays as it is; pass another setup issue with --issue, or have its owner remove the branch';
// The commit gets the planned bytes, and the push only the branch and the token of the agent App, whatever the clone has configured.
const WRITE_SETTINGS = {
  'core.autocrlf': 'false', 'core.sparseCheckout': 'false', 'commit.gpgSign': 'false', 'gc.auto': '0', 'maintenance.auto': 'false',
  // The empty tree: no .gitattributes of the project converts a file.
  'attr.tree': '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  'core.askPass': '', 'push.followTags': 'false', 'push.gpgSign': 'false', 'push.recurseSubmodules': 'no',
};

const pushUrl = (target) => `https://github.com/${target}.git`;
/** Git in the clone and its worktrees; `publish` runs it as the agent App of the target, through the wrapper of the groundwork checkout. */
async function openProject({ clone, root, target }) {
  // Keyed by the whole push URL, so it also clears a header configured for the owner or the repository.
  const settings = { ...await safeSettings(clone), ...WRITE_SETTINGS, [`http.${pushUrl(target)}.extraHeader`]: '' };
  const gitIn = (cwd) => async (args, input) => (await runGit(args, { cwd, input, settings })).toString().trimEnd();
  const options = Object.entries(settings).flatMap(([key, value]) => ['-c', `${key}=${value}`]);
  const wrapper = [path.join(root, 'scripts/agent/token.mjs'), 'exec', '--', 'git', ...options];
  const env = { ...cleanEnv(), GITHUB_REPOSITORY: target, GIT_TERMINAL_PROMPT: '0' };
  const publish = (args, cwd = clone) => promisify(execFile)(process.execPath, [...wrapper, ...args], { cwd, env, windowsHide: true })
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

/** Asked, not read off the token: whatever a write creates belongs to the token's owner. */
export async function requireAgent({ client, root }) {
  const { viewer } = await client.graphql('query { viewer { login } }');
  const { name } = await readAgent({ client, root });
  if (viewer.login !== name) refuse(`GH_TOKEN belongs to ${viewer.login}, not to ${name}`, 'unset GH_TOKEN and rerun, because the command then starts itself through the wrapper');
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

/** url.*.insteadOf rules and a remote section named like the URL could send the push elsewhere or through another login. */
async function requirePlainUrl(git, url) {
  // Exits 1 without a match.
  const rules = await git(['config', '-z', '--get-regexp', '^(url\\..*\\.(push)?insteadof$|remote\\.)']).catch(() => '');
  const isRedirected = rules.split('\0').map((rule) => rule.split('\n'))
    .some(([key, value]) => key.startsWith(`remote.${url}.`) || (key.startsWith('url.') && url.startsWith(value)));
  if (isRedirected) refuse(`the git configuration redirects ${url}`, 'remove that url.*.insteadOf or pushInsteadOf rule, or that remote section, for this clone, then rerun');
}

async function remoteBranch({ client, base }, branch) {
  const read = async (route, options) => (await client.request('GET', `${base}/git/${route}`, options)).data;
  const sha = (await read(`ref/heads/${branch}`, { okStatuses: [404] }))?.object?.sha;
  if (!sha) return null;
  const { parents, tree, ...commit } = await read(`commits/${sha}`);
  const { tree: rows, truncated } = await read(`trees/${tree.sha}`, { query: { recursive: 1 } });
  if (truncated) refuse(`the remote branch ${branch} is too large to compare`, 'open its pull request by hand');
  return { ...commit, parents: parents.map((parent) => parent.sha), rows };
}

const labelCommand = (target, number, labels) => `with GITHUB_REPOSITORY=${target} set, run node scripts/agent/token.mjs exec -- gh pr edit ${number} --repo ${target}`
  // A label is text of the project, so it is a literal to the shell that runs this.
  + labels.map((label) => ` --add-label '${label.replaceAll("'", "'\\''")}'`).join('');

const LAST_EDIT = 'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { lastEditedAt } } }';
const isInstallTitle = (text) => text.startsWith(INSTALL_TITLE) && !text.includes('\n');

/** How an open pull request differs from an install, labels aside; without a plan, because the default branch and the decisions may have moved on. */
async function pullDifferences({ client, root, base }, { pull, repo }) {
  const agent = await readAgent({ client, root });
  const { data: commit } = await client.request('GET', `${base}/git/commits/${pull.head.sha}`);
  const [owner, name] = repo.full_name.split('/');
  const { repository } = await client.graphql(LAST_EDIT, { owner, name, number: pull.number });
  const message = commit.message.trimEnd();
  const isCommit = isByAgent(commit, agent) && commit.parents.length === 1 && isInstallTitle(message);
  return [
    pull.user?.login !== agent.name && `it was not opened by ${agent.name}`,
    pull.base.ref !== repo.default_branch && `its base is not ${repo.default_branch}`,
    !isCommit && 'its head commit is not the install commit',
    (!isInstallTitle(pull.title) || (isCommit && pull.title !== message)) && 'its title is not the install title',
    repository.pullRequest.lastEditedAt && 'its text was edited',
  ].filter(Boolean);
}

/** A pull request of the branch refuses, an open one too: without the plan its files cannot be compared. */
async function requireNoPull({ client, root, base }, { target, branch, labels }) {
  const { data: repo } = await client.request('GET', base);
  const query = { state: 'all', head: `${repo.full_name.split('/')[0]}:${branch}` };
  const pulls = (await client.paginate(`${base}/pulls`, { query })).filter(({ head }) => head.ref === branch && head.repo?.full_name === repo.full_name);
  if (pulls.length === 0) return;
  const pull = pulls.find(({ state }) => state === 'open');
  if (!pull) refuse(`${branch} already has the closed pull request #${pulls[0].number}: ${pulls[0].html_url}`, 'read it, then pass another setup issue with --issue');
  const missing = labels.filter((label) => !pull.labels.some(({ name }) => name === label));
  const differences = await pullDifferences({ client, root, base }, { pull, repo });
  const steps = differences.length > 0 ? ['read the pull request, then merge it if it is wanted, or pass another setup issue with --issue'] : [];
  if (missing.length > 0) {
    differences.push(`it lacks ${missing.map(quote).join(', ')}`);
    steps.push(`to add the labels, ${labelCommand(target, pull.number, missing)}`);
  }
  if (differences.length === 0) refuse(`${pull.html_url} is open on ${branch} and looks like an install, but its files were not compared; this run wrote and installed nothing`,
    'review it and merge it, or close it and pass another setup issue with --issue');
  return refuse(`${pull.html_url} is open on ${branch}, but nothing was written or installed:\n${differences.join('\n')}`, `\n${steps.join('\n')}`);
}

async function pushInstall(install, { api, url }) {
  const { project, branch, planned } = install;
  const remote = await remoteBranch(api, branch);
  if (remote && !isInstall(remote, planned)) refuse(`the remote branch ${branch} holds something else than this install`, KEEP_BRANCH);
  if (remote) return;
  const sha = await commitInstall(install);
  await project.publish(['push', url, `${sha}:refs/heads/${branch}`]);
}

/** Turns the preview into one commit on `issue/N`, a push and one pull request, or goes on from what an earlier run left. */
export async function writeInstall(request, { client, root, now }) {
  const { target, clone, issue } = request;
  requireTarget(target);
  const branch = `issue/${issue}`;
  const api = { client, root, base: `/repos/${target}` };
  await requireAgent(api);
  await requireNoPull(api, { target, branch, labels: request.labels });
  const preview = await previewInstall(request, { client, root, now });
  if (!preview.plan) refuse(`${preview.text}nothing was installed`, 'look at the preview before the next --write');

  const install = await readInstall({ clone, root, client }, preview);
  const url = pushUrl(target);
  await requirePlainUrl(install.project.git, url);
  await pushInstall(install, { api, url });
  const { title, body, labels, pin } = preview;
  const { data: pull } = await client.request('POST', `${api.base}/pulls`, { body: { title, body, head: branch, base: pin.branch, draft: false } });
  if (labels.length > 0) {
    await client.request('POST', `${api.base}/issues/${pull.number}/labels`, { body: { labels } })
      .catch((error) => refuse(`${pull.html_url} is open, but without its labels: ${error.message}`, labelCommand(target, pull.number, labels)));
  }
  return { text: `${pull.html_url}\n` };
}
