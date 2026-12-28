import { GitHubError, apiPath } from './lib/github.mjs';
import { IssueTypeError, resolveIssueType } from './lib/issue-model.mjs';
import { isTrustedAuthor, normalizeLabel, normalizeLogin } from './lib/trust.mjs';
import { inOrder, readField } from './look-read.mjs';
import { compare, decisionRow, notRead, quote } from './look-report.mjs';

const DEPENDABOT = 'dependabot[bot]';
const NO_PARENT = 'No parent issue found';
const ISSUE_URL = /\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/;
const REPOSITORY_URL = /\/repos\/([^/]+\/[^/]+)$/;
// SemVer: a number has no leading zero; a prerelease identifier with a letter or hyphen may start with one.
const NUMBER = String.raw`(0|[1-9]\d*)`;
const PRERELEASE = String.raw`(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*)`;
const BUILD = String.raw`[\dA-Za-z-]+`;
const VERSION = new RegExp(String.raw`^v${NUMBER}\.${NUMBER}\.${NUMBER}(?:-(${PRERELEASE}(?:\.${PRERELEASE})*))?(?:\+${BUILD}(?:\.${BUILD})*)?$`);
const STAYS = { ruleset: 'none, it stays; gw on imports ours under another name', label: 'none, it stays as it is' };
// The lists this part reads. The core reads issues and pull requests and reports a denied one, so it is not counted twice.
const PAGES = { labels: 'labels', rulesets: 'rules', workflows: 'actions', tags: 'tags' };

function requireNames(field, items) {
  if (items?.every((item) => typeof item?.name === 'string')) return;
  throw Object.assign(new GitHubError(`${field}: a name is missing`), { field });
}

const parentName = (repository, number, { target }) => normalizeLogin(repository) === normalizeLogin(target) ? `#${number}` : quote(`${repository}#${number}`);

function unknownParent(issue, cause, { web, unreadable }) {
  const field = `issue #${issue.number} parent`;
  const next = `open ${web}/issues/${issue.number} and verify its parent`;
  unreadable.push(typeof cause === 'string' ? { field, reason: cause, by: 'owner', next } : notRead(field, cause, next));
  return 'unreadable';
}

async function parentOf(issue, context) {
  if (issue.parent_issue_url) {
    const link = ISSUE_URL.exec(issue.parent_issue_url);
    return link ? parentName(link[1], link[2], context) : unknownParent(issue, 'parent_issue_url does not name an issue', context);
  }
  const result = await readField(`issue #${issue.number} parent`, context.read.get(`${context.base}/issues/${issue.number}/parent`));
  if (result.denied && result.status === 404 && result.message === NO_PARENT) return 'none';
  if (result.denied) return unknownParent(issue, result, context);
  const repository = REPOSITORY_URL.exec(result.data?.repository_url);
  if (repository && Number.isInteger(result.data.number) && result.data.number > 0) return parentName(repository[1], result.data.number, context);
  return unknownParent(issue, 'the answer does not name the parent issue and its repository', context);
}

function fallbackType(issue, { typeLabels, web, findings }) {
  const mapped = issue.labels.map(({ name }) => name).filter((name) => Object.hasOwn(typeLabels, name)).sort(compare);
  if (mapped.length > 1) findings.push({ blocks: false, what: `issue #${issue.number} has type labels ${mapped.map(quote).join(', ')}`,
    why: 'the scripts want exactly one type label', by: 'owner', next: `open ${web}/issues/${issue.number} and keep one type label` });
  // The scripts' own resolver, so Look can never report a type that they would not see.
  try {
    const type = resolveIssueType(issue, { issueTypeLabels: typeLabels });
    return type === null ? 'none' : quote(type);
  } catch (error) {
    if (error instanceof IssueTypeError) return 'ambiguous';
    throw error;
  }
}

// One finding per label, not per issue: a single rename repairs every issue that carries it.
function checkLooseLabels(issues, { typeLabels, web, findings }) {
  const configured = new Map(Object.keys(typeLabels).map((name) => [normalizeLabel(name), name]));
  const loose = issues.filter((issue) => !issue.type).flatMap(({ number, labels }) => labels
    .filter(({ name }) => !Object.hasOwn(typeLabels, name) && configured.has(normalizeLabel(name)))
    .map(({ name }) => ({ name, number })));
  for (const [name, found] of [...Map.groupBy(loose, (entry) => entry.name)].sort(([a], [b]) => compare(a, b))) {
    const wanted = quote(configured.get(normalizeLabel(name)));
    findings.push({ blocks: false, what: `label ${quote(name)} differs from ${wanted} only in case, on ${found.map(({ number }) => `#${number}`).join(', ')}`,
      why: 'label names must match exactly, so these issues get no type from it', by: 'owner',
      next: `rename it at ${web}/labels to ${wanted}, or use ${quote(name)} in --type-label and issueTypeLabels` });
  }
}

async function issueRow(issue, context) {
  requireNames(`issue #${issue.number} labels`, issue.labels);
  if (issue.type != null) requireNames(`issue #${issue.number} type`, [issue.type]);
  const labels = issue.labels.map(({ name }) => name).sort(compare);
  const login = issue.user?.login;
  const native = issue.type ? quote(issue.type.name) : 'none';
  const resolved = issue.type ? native : fallbackType(issue, context);
  const trusted = isTrustedAuthor({ login, kind: 'issue' }, context.config) ? 'yes' : 'no';
  return [`#${issue.number}`, `native type: ${native}`, `resolved type: ${resolved}`, `labels: [${labels.map(quote).join(', ')}]`,
    `parent: ${await parentOf(issue, context)}`, `author: ${quote(login)}`, `trusted: ${trusted}`, 'baseline eligible: yes'].join(' | ');
}

const isOutsider = (pull, { target, config }) =>
  // A deleted fork or account leaves null behind, which fails both checks.
  normalizeLogin(pull.head?.repo?.full_name) !== normalizeLogin(target) || !isTrustedAuthor({ login: pull.user?.login, kind: 'pull-request' }, config);

const pullRow = (pull, context) =>
  `#${pull.number} | head: ${quote(pull.head?.ref)} | author: ${quote(pull.user?.login)} | outsider handling: ${isOutsider(pull, context) ? 'yes' : 'no'}`;

// One finding names the whole group, so a busy repository does not bury the blockers.
function namePulls(pulls, finding, findings) {
  if (!pulls.length) return;
  findings.push({ blocks: false, ...finding, what: `${finding.what}: ${pulls.map(({ number }) => `#${number}`).join(', ')}` });
}

function checkPulls(pulls, context) {
  const { web, findings } = context;
  namePulls(pulls.filter((pull) => normalizeLogin(pull.user?.login) === DEPENDABOT), { what: 'open Dependabot pull requests',
    why: 'they stay on their own branches during adoption', by: 'agent',
    next: `leave ${web}/pulls alone until the drill of On has passed, then link each to a trusted issue` }, findings);
  namePulls(pulls.filter((pull) => isOutsider(pull, context)), { what: 'pull requests that need outsider handling',
    why: 'the author or head repository is not trusted', by: 'owner',
    next: `open ${web}/pulls and decide for each: close it or adopt it as an issue` }, findings);
}

function collisionRows(kind, result, { desired, web, findings }) {
  if (result.denied) return [];
  return result.data.flatMap(({ name, source }) => {
    const kit = desired[`${kind}s`].find((candidate) => normalizeLabel(candidate.name) === normalizeLabel(name));
    if (!kit) return [];
    const held = `${kind} ${quote(name)}${source ? ` from ${quote(source)}` : ''}`;
    // A label collision blocks nothing, so its decision row says all there is.
    if (kind === 'ruleset') findings.push({ blocks: true, what: `${held} collides with kit ${kind} ${quote(kit.name)}`,
      why: 'ours cannot have the same name', by: 'owner',
      next: `open ${web}/${PAGES.rulesets} and read its rules and who may bypass it; it stays, and gw on imports ours under another name` });
    return [decisionRow(held, `same name as kit ${kind} ${quote(kit.name)}`, STAYS[kind])];
  });
}

function compareIdentifiers(a, b) {
  const [numericA, numericB] = [a, b].map((identifier) => /^\d+$/.test(identifier));
  if (numericA !== numericB) return numericA ? -1 : 1;
  return numericA ? compare(BigInt(a), BigInt(b)) : compare(a, b);
}

// SemVer precedence: a release outranks its prereleases, build metadata does not count.
function compareVersions(a, b) {
  const [left, right] = [a, b].map((name) => VERSION.exec(name));
  const core = [1, 2, 3].map((part) => compare(BigInt(left[part]), BigInt(right[part]))).find(Boolean);
  if (core) return core;
  const [first, second] = [left, right].map((match) => match[4]?.split('.') ?? []);
  if (!first.length || !second.length) return second.length - first.length;
  const differing = first.slice(0, second.length).map((identifier, index) => compareIdentifiers(identifier, second[index])).find(Boolean);
  return differing ?? first.length - second.length;
}

function tagRows(tags, { web, findings }) {
  const names = tags.map(({ name }) => name).sort(compare);
  if (!names.length) return [];
  const versioned = names.filter((name) => name.startsWith('v'));
  const ranked = versioned.filter((name) => VERSION.test(name)).sort(compareVersions);
  const highest = ranked.length ? quote(ranked.at(-1)) : 'none';
  if (versioned.length) findings.push({ blocks: false, what: `existing v* tags: highest version ${highest}, ${versioned.length - ranked.length} not ranked`,
    why: 'releases must start above every version in use', by: 'agent', next: `check ${web}/tags and start release numbering above them` });
  return [`v* count: ${versioned.length}`, `highest v* version: ${highest}`, ...names.map(quote)];
}

export async function inspectLists({ read, target, config, desired, typeLabels = {}, lists }) {
  const [owner, name] = target.split('/');
  const base = apiPath('/repos/{owner}/{name}', { owner, name });
  const out = { findings: [], unreadable: [] };
  const context = { read, target, config, desired, typeLabels, base, web: `https://github.com/${target}`, ...out };
  const [labels, rulesets, workflows, tags] = await inOrder([
    readField('labels', read.list(`${base}/labels`)), readField('rulesets', read.list(`${base}/rulesets`, { query: { includes_parents: true } })),
    readField('workflows', read.list(`${base}/actions/workflows`, { itemsKey: 'workflows' })), readField('tags', read.list(`${base}/tags`)),
  ]);
  const data = { issues: lists.issues, 'pull requests': lists.pulls, labels, rulesets, workflows, tags };
  for (const [field, page] of Object.entries(PAGES)) {
    if (data[field].denied) out.unreadable.push(notRead(field, data[field], `open ${context.web}/${page} and verify the list`));
    else requireNames(field, data[field].data);
  }
  const byNumber = (result) => result.denied ? [] : [...result.data].sort((a, b) => a.number - b.number);
  const openIssues = byNumber(lists.issues).filter((issue) => !issue.pull_request);
  const issues = await inOrder(openIssues.map((issue) => issueRow(issue, context)));
  checkLooseLabels(openIssues, context);
  const pulls = byNumber(lists.pulls);
  checkPulls(pulls, context);
  // A denied list has no rows at all: null prints `unreadable`, where [] would print `none`.
  const section = (title, rows) => ({ title, rows: data[title].denied ? null : rows(data[title].data) });
  const sections = [
    section('issues', () => issues),
    section('pull requests', () => pulls.map((pull) => pullRow(pull, context))),
    section('labels', (items) => items.map((item) => quote(item.name)).sort(compare)),
    section('rulesets', (items) => items.map((item) =>
      `${quote(item.name)} | target: ${quote(item.target)} | enforcement: ${quote(item.enforcement)} | source: ${quote(item.source)}`).sort(compare)),
    section('workflows', (items) => items.map((item) => `${quote(item.name)} | path: ${quote(item.path)} | state: ${quote(item.state)}`).sort(compare)),
    section('tags', (items) => tagRows(items, context)),
  ];
  // An unread list means names were not compared, so no rows would not mean no collision.
  const rows = [...collisionRows('ruleset', rulesets, context), ...collisionRows('label', labels, context)];
  return { ...out, sections, decisions: { rows, complete: !rulesets.denied && !labels.denied } };
}
