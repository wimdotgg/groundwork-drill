import { parseArgs } from 'node:util';
import { GitHubError, apiPath, createClient } from './lib/github.mjs';
import { loadConfig, repoRoot } from './lib/config.mjs';
import { ISSUE_TYPES } from './lib/issue-model.mjs';
import { loadDesiredState } from './lib/settings.mjs';
import { normalizeLabel, normalizeLogin } from './lib/trust.mjs';
import { inOrder, readField, readOnly } from './look-read.mjs';
import { compare, failureText, notRead, quote, renderReport } from './look-report.mjs';
import { inspectRules } from './look-rules.mjs';
import { inspectLists } from './look-lists.mjs';
import { inspectFiles } from './look-files.mjs';
import { inspectTree } from './look-tree.mjs';

const TARGET_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DOT_SEGMENT = /(?:^|\/)\.\.?(?:\/|$)/;
const USAGE = 'Usage: node scripts/agent/token.mjs exec -- node scripts/look.mjs OWNER/REPO [--type-label LABEL=Type]...';
const VISIBILITIES = ['public', 'private', 'internal'];
const ACCOUNT_KINDS = ['User', 'Organization'];

// Each part takes { read, target, config, desired, typeLabels, repo, lists } and returns { findings, unreadable, sections, decisions? }.
export const PARTS = [
  inspectRules,
  inspectLists,
  inspectFiles,
  inspectTree,
];

// An item without what Look reads from it is a wrong answer, not a value to print.
async function readList(field, operation, isItem) {
  const result = await readField(field, operation);
  if (result.denied || result.data.every(isItem)) return result;
  throw Object.assign(new GitHubError('the answer holds a malformed item'), { field });
}

const isObject = (item) => typeof item === 'object' && item !== null && !Array.isArray(item);

const repositoryFailure = (message, next) => Object.assign(new Error(message), { field: 'repository', next });

async function readRepository(read, target) {
  const [owner, name] = target.split('/');
  const result = await readField('repository', read.get(apiPath('/repos/{owner}/{name}', { owner, name })));
  const check = `open https://github.com/${target}, check the name and the agent App access, then rerun Look`;
  if (result.denied) throw repositoryFailure(result.denied, check);
  const repo = result.data;
  if (typeof repo?.full_name !== 'string' || typeof repo.default_branch !== 'string') {
    throw repositoryFailure('the answer has no full_name or default_branch');
  }
  if (normalizeLogin(repo.full_name) === normalizeLogin(target)) return repo;
  throw repositoryFailure(`the repository is now ${quote(repo.full_name)}`, `rerun Look with ${quote(repo.full_name)}`);
}

async function readData(read, target) {
  const base = `/repos/${target}`;
  const open = { query: { state: 'open' } };
  const [releases, issues, pulls, secrets] = await inOrder([
    readList('releases', read.list(`${base}/releases`), (release) => typeof release?.tag_name === 'string'),
    readList('issues', read.list(`${base}/issues`, open), isObject),
    readList('pull requests', read.list(`${base}/pulls`, open), isObject),
    readList('secrets', read.list(`${base}/actions/secrets`, { itemsKey: 'secrets' }), (secret) => typeof secret?.name === 'string'),
  ]);
  return { releases, issues, pulls, secrets };
}

// A mapping for a label that the target does not have would hide that its issue type is missing.
async function requireLabels(read, target, typeLabels) {
  const given = Object.keys(typeLabels);
  if (!given.length) return;
  const labels = await readList('labels', read.list(`/repos/${target}/labels`), (label) => typeof label?.name === 'string');
  // The lists part reports a denied label list.
  if (labels.denied) return;
  const names = new Set(labels.data.map(({ name }) => normalizeLabel(name)));
  const missing = given.find((label) => !names.has(normalizeLabel(label)));
  if (missing === undefined) return;
  throw usageError('type-label', `the target has no label ${quote(missing)}`,
    `use a label that exists at https://github.com/${target}/labels, or create it first`);
}

function inspectCore(target, { releases, issues, pulls, secrets }) {
  const web = `https://github.com/${target}`;
  const moveSecrets = `open ${web}/settings/secrets/actions and move every secret there to an environment restricted to main`;
  const unreadable = [
    ['releases', releases, `open ${web}/releases and read the latest release`],
    ['issues', issues, `open ${web}/issues and count the open issues`],
    ['pull requests', pulls, `open ${web}/pulls and count the open pull requests`],
    ['secrets', secrets, moveSecrets],
  ].filter(([, result]) => result.denied).map(([field, result, next]) => notRead(field, result, next));
  // Only the name is ever taken from a secret item.
  const names = secrets.denied ? null : secrets.data.map(({ name }) => quote(name)).sort(compare);
  const findings = (names ?? []).map((name) => ({ blocks: true, what: `repository Actions secret ${name}`,
    why: 'branch workflows can read repository-level secrets', by: 'owner', next: moveSecrets }));
  return { findings, unreadable, sections: [{ title: 'secrets', rows: names }] };
}

function latestRelease(releases) {
  if (releases.denied) return 'unreadable';
  const stable = releases.data.filter((release) => !release.draft && !release.prerelease)
    .sort((a, b) => compare(String(b.published_at ?? ''), String(a.published_at ?? '')));
  return stable.length ? quote(stable[0].tag_name) : 'none';
}

const known = (value, values) => values.includes(value) ? value : 'unreadable';
const count = (result, keep = () => true) => result.denied ? 'unreadable' : result.data.filter(keep).length;

const factRows = (repo, { releases, issues, pulls }) => [
  ['visibility', known(repo.visibility, VISIBILITIES)],
  ['account kind', known(repo.owner?.type, ACCOUNT_KINDS)],
  ['default branch', quote(repo.default_branch)],
  ['latest release', latestRelease(releases)],
  ['open issues', count(issues, (issue) => !issue.pull_request)],
  ['open pull requests', count(pulls)],
];

/** Build a complete report or throw; no partial report is returned. */
export async function look({ client, target, config, desired, typeLabels = {}, parts = PARTS }) {
  const read = readOnly(client);
  const repo = await readRepository(read, target);
  await requireLabels(read, target, typeLabels);
  const data = await readData(read, target);
  const context = { read, target, config, desired, typeLabels, repo, lists: { issues: data.issues, pulls: data.pulls } };
  const results = [inspectCore(target, data), ...await inOrder(parts.map((part) => part(context)))];
  return renderReport({
    target,
    facts: factRows(repo, data),
    findings: results.flatMap((result) => result.findings),
    unreadable: results.flatMap((result) => result.unreadable),
    sections: results.flatMap((result) => result.sections),
    decisions: results.flatMap((result) => result.decisions ?? []),
  });
}

const usageError = (field, message, next = USAGE) => Object.assign(new Error(message), { field, next });

function parseTypeLabel(value) {
  const split = value.lastIndexOf('=');
  const type = value.slice(split + 1);
  if (split > 0 && ISSUE_TYPES.includes(type)) return [value.slice(0, split), type];
  throw usageError('type-label', 'type-label must be LABEL=Type with a non-empty label and a fixed issue type', `use one of ${ISSUE_TYPES.join(', ')}`);
}

function typeLabelValues(args) {
  const options = { 'type-label': { type: 'string', multiple: true, default: [] } };
  try {
    return parseArgs({ args, strict: true, allowPositionals: false, options }).values['type-label'];
  } catch (error) {
    throw usageError('option', error.message);
  }
}

function labelTypes(values) {
  const pairs = values.map(parseTypeLabel);
  // GitHub label names ignore case.
  const labels = new Set(pairs.map(([label]) => normalizeLabel(label)));
  if (labels.size === pairs.length) return Object.fromEntries(pairs);
  throw usageError('type-label', 'a label is given more than once');
}

function parseCli(argv) {
  if (argv.length === 1 && argv[0] === '--help') return { help: true };
  const [target = '', ...rest] = argv;
  if (!TARGET_PATTERN.test(target) || DOT_SEGMENT.test(target)) throw usageError('target', 'target must be exactly OWNER/REPO');
  return { target, typeLabels: labelTypes(typeLabelValues(rest)) };
}

export async function run(argv, deps) {
  const { client, config, desired, parts, stdout = (text) => process.stdout.write(text), stderr = (text) => process.stderr.write(text) } = deps;
  try {
    const args = parseCli(argv);
    if (args.help) {
      stdout(`${USAGE}\n`);
      return 0;
    }
    stdout(await look({ client: typeof client === 'function' ? client() : client, config, desired, parts, ...args }));
    return 0;
  } catch (error) {
    stderr(failureText(error));
    return 1;
  }
}

if (import.meta.main) {
  try {
    const root = repoRoot(import.meta.url);
    const [config, desired] = await Promise.all([loadConfig({ root }), loadDesiredState({ root })]);
    process.exitCode = await run(process.argv.slice(2), { client: () => createClient({ env: process.env }), config, desired });
  } catch (error) {
    process.stderr.write(failureText(error));
    process.exitCode = 1;
  }
}
