import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runValidator } from '../lib/ci.mjs';
import { apiPath } from '../lib/github.mjs';
import { normalizeLabel, resolveActor, sameLogin, validLabels } from '../lib/trust.mjs';
import {
  collect as collectMetadata, dependabotCommitsAreTrusted, evaluate as evaluateMetadata, isReleasePull, loadCommitFacts,
} from './pr-metadata.mjs';

/** @typedef {import('../lib/ci.mjs').ValidatorContext} ValidatorContext */
/** @typedef {import('../lib/ci.mjs').ValidatorResult} ValidatorResult */
/** @typedef {{ filename: string, previousFilename: string|null, status: string, additions: number, deletions: number, patch: string|null }} PrFile */
/** @typedef {{ kind: 'landing'|'sync', epic: number, contractErrors: string[], sync: { conflicted: string[], changed: Array<{ path: string, lines: number }> }|null }|null} PrSizePair */
/** @typedef {{ eventName: string, author: string|null, validLabels: string[], files: PrFile[], pair?: PrSizePair,
 *   commitAuthors?: string[], headRef?: string, headRepo?: string, baseRef?: string, repo?: string }} PrSizeFacts   the last line only for a PR that carries a bot's label */

export const name = 'pr-size';

const PULL_REQUEST_EVENT = 'pull_request';
const MERGE_GROUP_EVENT = 'merge_group';
const SIZE_EXCEPTION_LABEL = 'size-exception';
const DEPENDENCIES_LABEL = 'dependencies';
const AUTOMATED_LABEL = 'automated';
const DEPENDABOT_ACTOR = 'dependabot[bot]';
const FILES_PATH = '/repos/{owner}/{repo}/pulls/{number}/files';
const PULL_PATH = '/repos/{owner}/{repo}/pulls/{number}';
const ISSUE_PATH = '/repos/{owner}/{repo}/issues/{number}';
const TIMELINE_PATH = '/repos/{owner}/{repo}/issues/{number}/timeline';
const PAIR_PATTERN = /^(epic|sync)\/([1-9]\d*)$/;
const MAX_LISTED_SYNC_PATHS = 20;
const SYNC_NEXT_STEP = 'split or reduce the resolution, or move the extra change to its own issue/N PR';

function mapFile(file) {
  return {
    filename: file.filename,
    previousFilename: file.previous_filename ?? null,
    status: file.status,
    additions: file.additions ?? 0,
    deletions: file.deletions ?? 0,
    patch: file.patch ?? null,
  };
}

function pairContractErrors(metadata, config) {
  // Labels can exempt metadata, but only the pair contract controls the Epic size exemption.
  const sync = metadata.pair.sync === null ? null : { ...metadata.pair.sync, conflicted: [], changed: [] };
  const facts = { ...metadata, pr: { ...metadata.pr, labels: [], validLabels: [] }, pair: { ...metadata.pair, sync } };
  return evaluateMetadata(facts, config).errors;
}

async function collectPair(ctx, pullRequest, params) {
  const metadata = await collectMetadata(ctx);
  const kind = metadata.pair.kind, contractErrors = pairContractErrors(metadata, ctx.config);
  const sync = metadata.pair.sync === null ? null
    : { conflicted: metadata.pair.sync.conflicted, changed: metadata.pair.sync.changed };
  const pair = { kind, epic: metadata.pair.epic, contractErrors, sync };
  const facts = { eventName: ctx.eventName, author: pullRequest.user?.login ?? null, validLabels: metadata.pr.validLabels, pair };
  if (kind === 'sync' && contractErrors.length === 0) return { ...facts, files: [] };
  const rawFiles = await ctx.client.paginate(apiPath(FILES_PATH, params));
  if (rawFiles.length < pullRequest.changed_files) {
    if (kind === 'sync') throw new Error(`PR file list is incomplete: ${rawFiles.length} listed, ${pullRequest.changed_files} changed`);
    throw new Error(`GitHub lists at most 3000 files: ${rawFiles.length} listed, ${pullRequest.changed_files} changed; land the Epic in smaller parts by moving part of the work off epic/${pair.epic} to a second Epic`);
  }
  return { ...facts, files: rawFiles.map(mapFile) };
}

/** What proves a bot PR, read only when the PR has the label of one. */
async function loadBotFacts({ client, repo, config }, { user, head }, { params, validLabels }) {
  if (hasLabel({ validLabels }, DEPENDENCIES_LABEL) && sameLogin(user?.login, resolveActor(DEPENDABOT_ACTOR, config))) {
    return loadCommitFacts(client, { ...params, headRef: head?.ref });
  }
  if (!hasLabel({ validLabels }, AUTOMATED_LABEL)) return {};
  // Live read: a PR moved to another base since the event is no release PR any more.
  const { data } = await client.request('GET', apiPath(PULL_PATH, params));
  return { headRef: head?.ref, headRepo: head?.repo?.full_name, baseRef: data.base?.ref, repo: `${repo.owner}/${repo.repo}` };
}

/**
 * @param {ValidatorContext} ctx
 * @returns {Promise<PrSizeFacts>}
 */
export async function collect(ctx) {
  if (ctx.eventName === MERGE_GROUP_EVENT) return { eventName: ctx.eventName, author: null, validLabels: [], files: [] };
  if (ctx.eventName !== PULL_REQUEST_EVENT) throw new Error(`pr-size does not handle the ${ctx.eventName} event`);
  const pullRequest = ctx.payload.pull_request;
  if (!Number.isInteger(pullRequest.changed_files)) throw new Error('pull_request.changed_files is missing from the event payload');
  const params = { ...ctx.repo, number: pullRequest.number };
  if (PAIR_PATTERN.test(pullRequest.head?.ref ?? '')) return collectPair(ctx, pullRequest, params);
  const rawFiles = await ctx.client.paginate(apiPath(FILES_PATH, params));
  // GitHub lists at most 3000 files per PR; a short list would undercount and let an oversized PR pass.
  if (rawFiles.length < pullRequest.changed_files) {
    throw new Error(`PR file list is incomplete: ${rawFiles.length} listed, ${pullRequest.changed_files} changed`);
  }
  const timeline = await ctx.client.paginate(apiPath(TIMELINE_PATH, params));
  // Live read: the event payload's labels are stale on a re-run after a label was removed.
  const issue = await ctx.client.request('GET', apiPath(ISSUE_PATH, params));
  const labels = (issue.data.labels ?? []).map((label) => label.name);
  const valid = validLabels({ labels, timeline }, ctx.config);
  return {
    eventName: ctx.eventName,
    author: pullRequest.user?.login ?? null,
    validLabels: valid,
    files: rawFiles.map(mapFile),
    ...await loadBotFacts(ctx, pullRequest, { params, validLabels: valid }),
  };
}

function hasLabel(facts, label) {
  return facts.validLabels.some((candidate) => normalizeLabel(candidate) === label);
}

function isExempt(facts, config) {
  const dependabot = hasLabel(facts, DEPENDENCIES_LABEL) && sameLogin(facts.author, resolveActor(DEPENDABOT_ACTOR, config))
    && dependabotCommitsAreTrusted(facts.commitAuthors ?? [], config);
  const releaseBot = hasLabel(facts, AUTOMATED_LABEL) && isReleasePull(facts, config);
  return dependabot || releaseBot;
}

function matchesExclusion(filename, config) {
  // Dot-directories do not match ** globs, so such files are counted (fails closed).
  return [...config.sizeExcludeGlobs, ...config.generatedGlobs].some((glob) => path.posix.matchesGlob(filename, glob));
}

// A rename or copy is excluded only when both sides are, so renaming a source file to a lockfile name still counts.
function isExcluded(file, config) {
  if (!matchesExclusion(file.filename, config)) return false;
  return file.previousFilename === null || matchesExclusion(file.previousFilename, config);
}

function inlinePath(value) {
  return `\`${String(value).replace(/\s+/g, ' ').replaceAll('`', "'")}\``;
}

function evaluateSync(facts, config) {
  const { sync } = facts.pair;
  const byPath = new Map(sync.conflicted.map((name) => [name, 0]));
  for (const { path: name, lines } of sync.changed) byPath.set(name, (byPath.get(name) ?? 0) + lines);
  const lines = sync.changed.reduce((total, file) => total + file.lines, 0);
  const entries = [...byPath.entries()];
  const listed = entries.slice(0, MAX_LISTED_SYNC_PATHS).map(([name, count]) => `${inlinePath(name)}: ${count} lines`);
  if (entries.length > MAX_LISTED_SYNC_PATHS) listed.push(`${entries.length - MAX_LISTED_SYNC_PATHS} more paths not listed`);
  const details = `${lines} changed lines across ${entries.length} files in the non-main delta.${listed.length > 0 ? ` ${listed.join('; ')}.` : ''}`;
  const errors = [], { prChangedLines, prFiles } = config.limits;
  if (lines > prChangedLines) errors.push(`${lines} changed lines exceed the limit of ${prChangedLines}; ${SYNC_NEXT_STEP}`);
  if (entries.length > prFiles) errors.push(`${entries.length} files exceed the limit of ${prFiles}; ${SYNC_NEXT_STEP}`);
  if (errors.length === 0) return { conclusion: 'pass', errors, warnings: [], details, actions: [] };
  if (hasLabel(facts, SIZE_EXCEPTION_LABEL)) errors.push('size-exception does not lift the sync cap');
  return { conclusion: 'fail', errors, warnings: [], details, actions: [] };
}

/**
 * @param {PrSizeFacts} facts
 * @param {import('../lib/config.mjs').Config} config
 * @returns {ValidatorResult}
 */
export function evaluate(facts, config) {
  if (facts.eventName === MERGE_GROUP_EVENT) return { conclusion: 'skip', errors: [], warnings: [], details: '', actions: [] };
  if (isExempt(facts, config)) {
    return { conclusion: 'pass', errors: [], warnings: [], details: 'Exempt: dependency or release automation PR.', actions: [] };
  }
  const pair = facts.pair;
  if (pair?.contractErrors.length === 0 && pair.kind === 'sync' && pair.sync !== null) return evaluateSync(facts, config);
  const counted = facts.files.filter((file) => !isExcluded(file, config));
  const added = counted.reduce((total, file) => total + file.additions, 0);
  const deleted = counted.reduce((total, file) => total + file.deletions, 0);
  if (pair?.kind === 'landing' && pair.contractErrors.length === 0) {
    const details = `${added} added, ${deleted} deleted, ${added + deleted} total lines across ${counted.length} files; the PR size cap does not apply.`;
    return { conclusion: 'pass', errors: [], warnings: [], details, actions: [] };
  }
  const lines = added + deleted;
  const { prChangedLines, prFiles } = config.limits;
  const errors = [];
  if (lines > prChangedLines) errors.push(`${lines} changed lines exceed the limit of ${prChangedLines}`);
  if (counted.length > prFiles) errors.push(`${counted.length} files exceed the limit of ${prFiles}`);
  let details = `${lines} changed lines across ${counted.length} files (excluding lockfiles, snapshots and generated files).`;
  if (pair?.contractErrors.length > 0) details += ` No ${pair.kind} exemption: ${pair.contractErrors.join('; ')}`;
  if (errors.length === 0) return { conclusion: 'pass', errors, warnings: [], details, actions: [] };
  if (hasLabel(facts, SIZE_EXCEPTION_LABEL)) {
    return { conclusion: 'pass', errors: [], warnings: [`size-exception applied: ${errors.join('; ')}`], details, actions: [] };
  }
  return { conclusion: 'fail', errors, warnings: [], details, actions: [] };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runValidator({ name, collect, evaluate }, { argv: process.argv, env: process.env, scriptUrl: import.meta.url });
}
