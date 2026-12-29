import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ADOPTION_FILE, parseAdoption } from '../lib/adoption.mjs';
import { loadConfig } from '../lib/config.mjs';
import { loadDesiredState } from '../lib/settings.mjs';
import { normalizeLogin } from '../lib/trust.mjs';
import { look } from '../look.mjs';
import { inOrder, readOnly } from '../look-read.mjs';
import { compare, failureText, inline, quote } from '../look-report.mjs';
import { CODEOWNERS_PATH, buildBootstrapTree, contentPaths } from './bootstrap-tree.mjs';
import { MERGEABLE_PATHS, foreignOwners } from './install-merge.mjs';
import { installCollisions, planInstall } from './install-tree.mjs';

const DECISION_KEYS = ['schemaVersion', 'target', 'head', 'kitTag', 'adoptedAt', 'issues', 'files', 'leaveOut', 'typeLabels'];
// GitHub reads the first of these that exists.
const CODEOWNERS_PLACES = [CODEOWNERS_PATH, 'CODEOWNERS', 'docs/CODEOWNERS'];
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;
const TARGET = /^(?!\.\.?\/)[\w.-]+\/(?!\.\.?$)[\w.-]+$/;
// Without one of these the plan would miss a collision or an issue.
const NEEDED_BY_PLAN = /^ {2}WHAT (collisions|issues|labels|workflow files) WHY .*$/gm;
// The contents API, through which the baseline is read, returns no larger file.
const MAX_BASELINE_BYTES = 1_000_000;
const MAX_BODY_CHARACTERS = 65_536;
export const INSTALL_TITLE = 'chore(adopt): install groundwork ';

export const refuse = (what, next) => { throw new Error(`${what}; ${next}`); };
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

export function refusalText(error) {
  if (error.field || error.path) return failureText(error).trimEnd();
  return ['install refused', ...error.message.split('\n').map(inline)].join('\n');
}

export function cleanEnv() {
  // An inherited GIT_DIR would point at another repository; the rest keeps git from writing, fetching and swapping objects.
  const inherited = Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_'));
  return { ...Object.fromEntries(inherited), GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
}

export async function runGit(args, { cwd, input, settings = {} }) {
  const env = cleanEnv();
  const pairs = Object.entries(settings);
  pairs.forEach(([key, value], index) => Object.assign(env, { [`GIT_CONFIG_KEY_${index}`]: key, [`GIT_CONFIG_VALUE_${index}`]: value }));
  env.GIT_CONFIG_COUNT = String(pairs.length);
  const running = promisify(execFile)('git', args, { cwd, env, encoding: 'buffer', maxBuffer: Infinity, windowsHide: true });
  running.child.stdin.end(input);
  return (await running).stdout;
}

/** Settings that switch off the hooks, the monitor and the filters that the configuration of a checkout names. */
export async function safeSettings(cwd) {
  const names = (await runGit(['config', '--name-only', '-z', '--list'], { cwd })).toString().split('\0');
  const filters = Object.fromEntries(names.filter((key) => key.startsWith('filter.')).map((key) => [key, key.endsWith('.required') ? 'false' : '']));
  return { 'core.fsmonitor': 'false', 'core.hooksPath': '/dev/null', ...filters };
}

/** Git in one clean checkout. */
async function openGit(cwd, name) {
  let bytes, changes;
  try {
    const settings = await safeSettings(cwd);
    bytes = (args, input) => runGit(args, { cwd, input, settings });
    changes = await bytes(['status', '--porcelain', '-unormal', '--ignore-submodules=dirty']);
  } catch (error) {
    return refuse(`${name} ${quote(cwd)} is no readable git checkout (${error.code ?? 'git failed'})`, 'check the folder and rerun');
  }
  if (changes.length > 0) refuse(`${name} ${quote(cwd)} has uncommitted changes`, 'commit or remove them, then rerun');
  return { bytes, git: async (...args) => (await bytes(args)).toString().trimEnd() };
}

export const treeEntries = async ({ git }, commit) => (await git('ls-tree', '-r', '-t', '-z', '--full-tree', commit)).split('\0').filter(Boolean)
  .map((line) => /^(?<mode>\d+) (?<type>\w+) (?<sha>\w+)\t(?<path>.*)$/s.exec(line).groups);

/** The committed bytes of `paths`, so no checkout conversion counts. */
export async function readBlobs({ bytes }, entries, paths) {
  const wanted = entries.filter(({ path: name, type }) => type === 'blob' && paths.includes(name));
  const output = await bytes(['cat-file', '--batch'], wanted.map(({ sha }) => `${sha}\n`).join(''));
  let start = 0;
  return Object.fromEntries(wanted.map(({ path: name }) => {
    const headEnd = output.indexOf('\n', start);
    const size = Number(output.toString('utf8', start, headEnd).split(' ')[2]);
    if (!Number.isInteger(size)) refuse(`the content of ${quote(name)} is not in the checkout`, 'fetch the whole commit, then rerun');
    start = headEnd + size + 2;
    return [name, output.subarray(headEnd + 1, headEnd + 1 + size)];
  }));
}

async function readKit(root) {
  const checkout = await openGit(root, 'the groundwork checkout');
  const tags = (await checkout.git('tag', '--points-at', 'HEAD')).split('\n').filter((tag) => RELEASE_TAG.test(tag));
  if (tags.length !== 1) refuse('the groundwork checkout is not at one release tag', 'check out a vX.Y.Z tag there, then rerun');
  const entries = (await treeEntries(checkout, 'HEAD')).filter(({ type }) => type === 'blob');
  const blobs = await readBlobs(checkout, entries, [...contentPaths(entries), ...MERGEABLE_PATHS]);
  const texts = Object.fromEntries(Object.entries(blobs).map(([name, bytes]) => [name, bytes.toString()]));
  return { tag: tags[0], tagSha: await checkout.git('rev-parse', 'HEAD'), entries, texts };
}

async function openClone(clone, target) {
  const checkout = await openGit(clone, 'the clone');
  const isTarget = new RegExp(`^(?:https://(?:[^@/]+@)?github\\.com/|(?:ssh://)?git@github\\.com[:/])${RegExp.escape(target)}(?:\\.git)?/?$`, 'i');
  // The URL can hold a password, so it is not shown.
  const remotes = (await checkout.git('remote', '-v')).split('\n').filter((line) => line.startsWith('origin\t')).map((line) => line.split(/[\t ]/)[1]);
  if (remotes.length === 0 || !remotes.every((url) => isTarget.test(url))) refuse(`origin is not ${target} on github.com`, 'pass its clone');
  return checkout;
}

export function requireTarget(target) {
  if (!TARGET.test(target)) refuse('the target is not OWNER/REPO', 'pass its name on GitHub');
}

async function readTarget(client, target) {
  const read = readOnly(client);
  const base = `/repos/${target}`;
  const dataOf = (field, { denied, data }) =>
    denied ? refuse(`could not read the ${field} of ${target}: ${denied}`, 'check the access of the agent App, then rerun') : data;
  const list = async (field, query) => dataOf(field, await read.list(`${base}/${field}`, { query }));
  const repo = dataOf('settings', await read.get(base));
  // Oldest first, so an issue opened between two pages shifts none of them.
  const issues = await list('issues', { state: 'all', sort: 'created', direction: 'asc' });
  const isIssue = ({ number, created_at: created, body }) => Number.isInteger(number) && Date.parse(created) > 0 && typeof (body ?? '') === 'string';
  if (!issues.every(isIssue) || new Set(issues.map(({ number }) => number)).size !== issues.length) refuse('the list of issues is malformed', 'rerun');
  const [labels, tags] = [await list('labels'), await list('tags')].map((items) => items.map(({ name }) => name));
  // Last, so a head that moved during the reads above is seen.
  const branch = dataOf('default branch', await read.get(`${base}/branches/${encodeURIComponent(repo.default_branch)}`));
  return { repo, issues, labels, tags, head: branch.commit.sha };
}

function requireSetupIssue(issues, number) {
  const setup = issues.find((issue) => issue.number === number);
  const next = 'pass an open issue without sub-issues with --issue';
  if (!setup) return refuse(`#${number} is not an issue of the target`, next);
  if (setup.pull_request) return refuse(`#${number} is a pull request`, next);
  if (setup.state !== 'open') return refuse(`the setup issue #${number} is closed`, next);
  if (setup.sub_issues_summary?.total !== 0) refuse(`the setup issue #${number} has sub-issues, or their number is unreadable`, next);
}

function requireLabels(chosen, existing) {
  const missing = chosen.find((label) => !existing.includes(label));
  if (missing !== undefined) refuse(`the project has no label ${quote(missing)}`, 'use an existing one, case included');
  const [types, areas] = [/^type:/i, /^area:/i].map((pattern) => [existing, chosen].map((names) => names.filter((name) => pattern.test(name))));
  const next = ([names]) => `use --label with one of ${names.map(quote).join(', ')}`;
  if (types[0].length > 0 && types[1].length !== 1) refuse('the pull request needs exactly one type:* label', next(types));
  if (areas[0].length > 0 && areas[1].length === 0) refuse('the pull request needs at least one area:* label', next(areas));
}

// JSON.parse keeps the last of two equal keys and says nothing, so one decision of the owner would vanish.
function repeatedKey(text) {
  const objects = [];
  for (const [token, key] of text.matchAll(/("(?:[^"\\]|\\.)*")\s*:|"(?:[^"\\]|\\.)*"|[{}]/g)) {
    if (token === '{') objects.push(new Set());
    if (token === '}') objects.pop();
    if (key && objects.at(-1).has(JSON.parse(key))) return JSON.parse(key);
    if (key) objects.at(-1).add(JSON.parse(key));
  }
}

function readDecisions(file) {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, 'utf8');
  const bad = (problem) => refuse(`the decision file ${quote(file)} ${problem}`, 'repair it, or rename it and rerun for a new one');
  let decisions;
  try {
    decisions = JSON.parse(text);
  } catch {
    return bad('is not valid JSON');
  }
  const repeated = repeatedKey(text);
  if (repeated !== undefined) bad(`has the key ${quote(repeated)} twice`);
  if (Object.keys(Object(decisions)).sort().join() !== DECISION_KEYS.toSorted().join()) bad(`needs exactly the keys ${DECISION_KEYS.join(', ')}`);
  const { schemaVersion, issues, files, leaveOut, typeLabels } = decisions;
  const isRow = (row) => Number.isInteger(row?.number) && /^[0-9a-f]{64}$/.test(row.bodySha256);
  const isValid = schemaVersion === 1 && [files, typeLabels].every(isObject) && [leaveOut, issues].every(Array.isArray) && issues.every(isRow);
  return isValid ? decisions : bad('has a field of the wrong form');
}

function newDecisions({ target, kit, live, now, setupIssue }) {
  const listed = live.issues.filter((issue) => !issue.pull_request && issue.number !== setupIssue);
  // A clock behind GitHub's would put a listed issue after the adoption.
  const adopted = listed.reduce((latest, issue) => Math.max(latest, Date.parse(issue.created_at)), now.getTime());
  const issues = listed.map(({ number, body }) => ({ number, bodySha256: sha256(body ?? '') }));
  return { schemaVersion: 1, target, head: live.head, kitTag: kit.tag, adoptedAt: new Date(adopted).toISOString().replace(/\.\d+/, ''),
    issues, files: {}, leaveOut: [], typeLabels: {} };
}

function requireSamePin(decisions, expected) {
  const moved = Object.entries(expected).find(([key, value]) => decisions[key] !== value);
  const next = 'rename it, rerun for a new one and carry the decisions over';
  if (moved) refuse(`the decision file has ${moved[0]} ${quote(decisions[moved[0]])}, not ${quote(moved[1])}`, next);
}

function baselineText({ adoptedAt, issues }) {
  const rows = issues.toSorted((a, b) => a.number - b.number).map(({ number, bodySha256 }) => `\n    ${JSON.stringify({ number, bodySha256 })}`);
  const text = `{\n  "schemaVersion": 1,\n  "adoptedAt": ${JSON.stringify(adoptedAt)},\n  "issues": [${rows.join(',')}\n  ]\n}\n`;
  if (Buffer.byteLength(text) > MAX_BASELINE_BYTES) refuse(`the baseline of ${issues.length} issues is over 1 MB`, 'groundwork cannot read it');
  // The reader of the project refuses a broken file, so the install does too.
  parseAdoption(text);
  return text;
}

/** The recorded issues against the live ones; `since` holds the issues that came later. */
function compareIssues({ baseline, live, setupIssue }) {
  const { baselined, adoptedAt } = parseAdoption(baseline);
  if (baselined.has(setupIssue)) refuse(`the setup issue #${setupIssue} is in the baseline`, 'pass the issue of the first run');
  const issues = live.issues.filter((issue) => !issue.pull_request && issue.number !== setupIssue);
  const [listed, since] = [true, false].map((isListed) => issues.filter(({ number }) => baselined.has(number) === isListed));
  // GitHub stamps whole seconds, so an issue of the same second can be on either side.
  const wrong = listed.find((issue) => Date.parse(issue.created_at) > adoptedAt) ?? since.find((issue) => Date.parse(issue.created_at) < adoptedAt);
  if (wrong) refuse(`#${wrong.number} does not fit the issues and adoptedAt of the decision file`, 'rename the file and rerun for a new one');
  const closed = listed.filter((issue) => issue.state === 'closed').length;
  return { since, total: baselined.size, closed };
}

/** Our protected paths that the CODEOWNERS after the install gives to somebody else, one text per deciding line. */
function foreignLines({ plan, kit, ours, theirs, owner }) {
  const textAt = (place) => {
    const entry = plan.entries.find((candidate) => candidate.path === place);
    return entry ? entry.content ?? kit.texts[place] : theirs[place]?.toString();
  };
  const codeowners = CODEOWNERS_PLACES.map(textAt).find((text) => text !== undefined) ?? '';
  const isProtected = (name) => foreignOwners({ codeowners: ours, paths: [name], owner }).length === 0;
  const foreign = foreignOwners({ codeowners, paths: plan.entries.map((entry) => entry.path).filter(isProtected), owner });
  return [...Map.groupBy(foreign, ({ number }) => number)].map(([number, [{ line, path: name }, ...more]]) =>
    `${number === null ? 'no line' : `line ${number} ${quote(line)}`} decides ${quote(name)} and ${more.length} more`);
}

const section = (title, note, rows) => [`## ${title}`, note, '', '```text', ...(rows.length > 0 ? rows : ['none']), '```', ''].join('\n');
/** One block of the Look report, as printed. */
const lookBlock = (report, title) => new RegExp(`^${title}:.*\\n(?: {2}.*\\n)*`, 'm').exec(report)[0].trimEnd().split('\n');

function newlyIgnored({ plan, kit, theirs }) {
  if (!plan.entries.some((entry) => entry.path === '.gitignore')) return [];
  const held = new Set((theirs['.gitignore'] ?? '').toString().split(/\r?\n/));
  return kit.texts['.gitignore'].split('\n').filter((line) => line && !line.startsWith('#') && !held.has(line)).map(quote);
}

// Text of the target stands only quoted inside code blocks, where GitHub follows no mention and no closing word.
function prBody({ plan, kit, theirs, entries, report, issues, foreign, setupIssue, target }) {
  const present = new Set(entries.map((entry) => entry.path));
  const added = plan.entries.map((entry) => entry.path).filter((name) => !present.has(name));
  const { total, closed } = issues;
  return [`Closes #${setupIssue}\n`,
    section('Files with a decision', 'Path, state, decision and result.',
      plan.table.map((row) => `${quote(row.path)} | ${row.state} | ${row.decision} | ${row.result}`)),
    section('Files added', `${added.length} files from groundwork ${kit.tag}.`, added.map(quote)),
    section('Workflows added', 'They start after the merge.', added.filter((name) => name.startsWith('.github/workflows/')).map(quote)),
    section('Newly ignored by Git', 'Our `.gitignore` lines that the project lacks. Files already tracked stay tracked.', newlyIgnored({ plan, kit, theirs })),
    section('Left out', 'Retired and left-out files, with the reason.', plan.leftOut.map((row) => `${quote(row.path)} | ${row.reason}`)),
    section('Code owners', 'Warning: these CODEOWNERS lines give protected paths to somebody else, or to nobody.', foreign),
    section('Labels and rulesets', 'All labels and rulesets stay untouched until On. These have the name of one of ours:',
      lookBlock(report, 'decisions').filter((row) => /^ {2}(?:label|ruleset) /.test(row))),
    section('Look: blockers and findings', 'Blockers stop On, not this install.', lookBlock(report, 'findings')),
    section('Look: unreadable', 'What Look could not read.', lookBlock(report, 'unreadable')),
    section('Open pull requests', 'They stay on their branches and are not part of the baseline.', lookBlock(report, 'pull requests')),
    '## Baseline', `${total} issues: ${total - closed} open, ${closed} closed. They stay as they are until somebody picks them up.\n`,
    '## Before the merge', 'A new public repository needs its Dependency graph on, or the dependency review fails: '
      + `https://github.com/${target}/settings/security_analysis\n`,
    '## Merge', 'The owner of the project merges this under the rules of the project. Groundwork does not merge it.\n',
    '## Rollback', 'Revert this one pull request. It changes no setting, ruleset, label or issue.\n'].join('\n');
}

function writeDecisions({ file, decisions, collisions }) {
  mkdirSync(path.dirname(file), { recursive: true });
  // wx: a file that appeared meanwhile holds decisions of the owner.
  writeFileSync(file, `${JSON.stringify(decisions, null, 2)}\n`, { flag: 'wx' });
  const rows = collisions.map(({ path: name, state, allowed }) => `  ${quote(name)} | ${state} | ${allowed.join(', ')}`);
  return { text: ['decision file written, every collision is set to keep:', `  ${file}`, 'collisions and the possible words:',
    ...(rows.length > 0 ? rows : ['  none']), 'edit the file, then run the same command again for the preview', ''].join('\n') };
}

/**
 * Reads only: GitHub through GET, the clone through git. The first run writes the decision file, a later one builds the preview.
 * @param {{ target: string, clone: string, issue: number, labels: string[] }} request
 * @param {{ client: object, root: string, now?: Date }} deps
 * @returns {Promise<{ text: string, plan?: object, baseline?: string, title?: string, body?: string, labels?: string[], pin?: object }>}
 */
export async function previewInstall({ target, clone, issue: setupIssue, labels }, { client, root, now = new Date() }) {
  requireTarget(target);
  const file = path.join(root, '.artifacts/adoption', `${normalizeLogin(target).replace('/', '-')}.json`);
  const recorded = readDecisions(file);
  const [kit, checkout] = await inOrder([readKit(root), openClone(clone, target)]);
  const [config, desired] = await Promise.all([loadConfig({ root }), loadDesiredState({ root })]);
  const report = await look({ client, target, config, desired, typeLabels: recorded?.typeLabels });
  const unread = [...report.matchAll(NEEDED_BY_PLAN)].map(([, field]) => field);
  if (unread.length > 0) refuse(`Look could not read ${unread.join(', ')}`, `run scripts/look.mjs ${target} and follow its NEXT`);
  const live = await readTarget(client, target);
  const chosen = [...new Set(labels)];
  requireSetupIssue(live.issues, setupIssue);
  requireLabels(chosen, live.labels);
  const decisions = recorded ?? newDecisions({ target: live.repo.full_name, kit, live, now, setupIssue });
  requireSamePin(decisions, { target: live.repo.full_name, head: live.head, kitTag: kit.tag });
  const baseline = baselineText(decisions);
  const issues = compareIssues({ baseline, live, setupIssue });

  const { head } = live;
  const entries = await treeEntries(checkout, head).catch(() =>
    refuse(`the clone does not hold ${head}, the head of the default branch`, 'run git fetch there, then rerun'));
  const theirs = await readBlobs(checkout, entries, [...MERGEABLE_PATHS, ...CODEOWNERS_PLACES]);
  const [, name] = target.split('/');
  const tree = buildBootstrapTree({ entries: kit.entries, contents: kit.texts, org: config.org, controlRepo: config.controlRepo, repo: name,
    description: live.repo.description ?? name, tag: kit.tag, tagSha: kit.tagSha });
  const options = { kit: tree, kitTexts: kit.texts, target: { entries, texts: theirs, tags: live.tags, labels: live.labels }, decisions };
  if (!recorded) {
    const collisions = installCollisions(options);
    // Refuses an installed project and a path that has to move first, before the file asks for decisions.
    decisions.files = Object.fromEntries(collisions.map((collision) => [collision.path, 'keep']));
    planInstall(options);
    return writeDecisions({ file, decisions, collisions });
  }

  const plan = planInstall(options);
  plan.entries = [...plan.entries, { path: ADOPTION_FILE, mode: '100644', content: baseline }].sort((a, b) => compare(a.path, b.path));
  const ours = tree.find((entry) => entry.path === CODEOWNERS_PATH).content ?? kit.texts[CODEOWNERS_PATH];
  const foreign = foreignLines({ plan, kit, ours, theirs, owner: config.accounts.owner });
  if (foreign.length > 0 && decisions.files[CODEOWNERS_PATH] === 'merge') {
    refuse(`${CODEOWNERS_PATH} after the merge: ${foreign.join('\n')}`, 'change that line in the project, or decide keep or add-beside for this file');
  }
  const title = `${INSTALL_TITLE}${kit.tag}`;
  const body = prBody({ plan, kit, theirs, entries, report, issues, foreign, setupIssue, target });
  if (body.length > MAX_BODY_CHARACTERS) refuse(`the pull request text is over ${MAX_BODY_CHARACTERS} characters`, 'shorten what Look lists');
  const pin = { target: live.repo.full_name, branch: live.repo.default_branch, head, tag: kit.tag, tagSha: kit.tagSha,
    adoptedAt: decisions.adoptedAt, issue: setupIssue };
  const since = issues.since.length > 0 ? ` (${issues.since.map(({ number }) => `#${number}`).join(', ')})` : '';
  const text = ['preview, nothing was written', `head: ${head}`, `issues opened since: ${issues.since.length}${since}`, `title: ${title}`,
    `labels: ${chosen.map(quote).join(', ') || 'none'}`, '--- body ---', body].join('\n');
  return { plan, baseline, title, body, labels: chosen, pin, text };
}
