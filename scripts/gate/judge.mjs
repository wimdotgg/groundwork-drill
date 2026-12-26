// Gathers the facts of one PR and puts every evaluator's answer together (spec 7.2). It only reads GitHub and prints nothing.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as prMetadata from '../ci/pr-metadata.mjs';
import * as prSize from '../ci/pr-size.mjs';
import * as testIntegrity from '../ci/test-integrity.mjs';
import { resolveActor } from '../lib/trust.mjs';
import { evaluateApprovals } from './approvals.mjs';
import { evaluateChecks } from './checks.mjs';
import { findCleanUpdates } from './clean-update.mjs';
import { combineResults, gateResult } from './evaluate.mjs';
import { isText } from './facts.mjs';
import { RERUN_STEP, createFailure, quote } from './guidance.mjs';
import { evaluateLanding } from './landing.mjs';
import { evaluateIntegrity, evaluateSize } from './limits.mjs';
import { evaluateMetadata } from './metadata.mjs';
import { textHash } from './post.mjs';
import { readDescendants, readEpicFacts } from './read-epic.mjs';
import { readOpenPulls, readPullEvidence } from './read-pr.mjs';
import { evaluateBase, isReleaseApp, neededApprovals, pullKind, recordedExceptions, requiredEvaluators } from './requirements.mjs';
import { evaluateReview } from './review.mjs';

export const UNREAD_WHY = 'Gate never passes on missing evidence.';
// Without a blob ID a file counts as changed, which limits.mjs judges. Refusing too would block a large rename for good.
const WARNING_FACTS = ['contentUnchanged'];
const EVALUATORS = {
  evaluateBase, evaluateMetadata, evaluateApprovals, evaluateChecks, evaluateSize, evaluateIntegrity, evaluateReview, evaluateLanding,
  findCleanUpdates,
};

export const pullUrl = (context, number) => `${context.repoUrl}/pull/${number}`;

async function attempt(read) {
  try {
    return { value: await read() };
  } catch (error) {
    return { error };
  }
}

function valueOf({ value, error }) {
  if (error) throw error;
  return value;
}

// The collectors of the legacy checks, each on its own: one that throws refuses only what depends on it.
async function collectLegacy({ client, repo, config, root, env }, live) {
  const input = { eventName: 'pull_request', payload: { action: null, pull_request: live }, repo, client, config, root, env };
  const [metadata, size, integrity] = await Promise.all([prMetadata, prSize, testIntegrity].map(({ collect }) => attempt(() => collect(input))));
  return { metadata, size, integrity };
}

async function readEpic(context, { facts, openPulls }) {
  const epic = facts?.pair?.epic ?? facts?.issue?.ancestors.find((ancestor) => ancestor.type === 'Epic')?.number;
  if (epic === undefined) return undefined;
  const { client, repo, config } = context;
  // A merge group has not read the open list yet; without it readEpicFacts names openEpicPrs as unread.
  const listed = openPulls ?? (await attempt(() => readOpenPulls(client, repo))).value;
  return readEpicFacts(client, repo, { epic, config, openPulls: listed });
}

async function gatherFacts(context, { live, openPulls }) {
  const { client, repo, root } = context;
  const [codeowners, template] = await Promise.all(['CODEOWNERS', 'pull_request_template.md']
    .map((name) => readFile(path.join(root, '.github', name), 'utf8')));
  // Accepted limit: a head pushed away and forced back between two reads mixes two states. The push back starts a new judgement.
  const evidence = await readPullEvidence(client, repo, live);
  const collected = await collectLegacy(context, live);
  const commits = live.base.ref === 'main'
    ? await attempt(() => prMetadata.loadCommitFacts(client, { ...repo, number: live.number, headRef: live.head.ref })) : {};
  const epic = await readEpic(context, { facts: collected.metadata.value, openPulls });
  return { codeowners, template, evidence, collected, commits, epic };
}

// Gate computed these merges of the base itself, so nobody else's work is in them.
function withoutUpdates(facts, updates) {
  if (!facts?.commitShas) return facts;
  const lists = ['commitShas', 'commitAuthors', 'commitMessages']
    .map((name) => [name, facts[name].filter((_, index) => !updates.includes(facts.commitShas[index]))]);
  return { ...facts, ...Object.fromEntries(lists) };
}

function withGate(context, { prUrl, facts, epic, exceptions }) {
  const number = facts.issue?.number ?? facts.pair?.epic;
  return { ...facts, gate: {
    prUrl, issueUrl: number ? `${context.repoUrl}/issues/${number}` : null,
    epicState: epic?.epicState ?? null, epicPlan: epic?.epicPlan ?? null, openEpicPrs: epic?.openEpicPrs ?? null,
    epicBranchExists: facts.expectedBase?.startsWith('epic/') ?? null, ownerExceptions: exceptions?.names,
  } };
}

// The legacy collector reads the content of an added file whose patch GitHub leaves out; the evidence compares blob IDs.
function integrityFiles(collected, evidence) {
  const unchanged = new Set(evidence.files?.filter((file) => file.contentUnchanged === true).map((file) => file.filename));
  return collected.files.map((file) => ({ ...file, contentUnchanged: unchanged.has(file.filename) }));
}

// limits.mjs does not look for hidden lines in an added file, so one that could not be read would pass it.
function unreadAdditions(files, { testGlobs, thresholdGlobs }) {
  return files.filter((file) => file.status === 'added' && !isText(file.patch) && file.additions + file.deletions === 0
    && [...testGlobs, ...thresholdGlobs].some((glob) => path.posix.matchesGlob(file.filename, glob)))
    .map((file) => ({ kind: 'integrity-unread', what: `The content of added file ${quote(file.filename)} could not be read` }));
}

const unreadText = ({ fact, message }) => `The fact ${fact} could not be read: ${quote(message)}`;

// What was not read, or no longer is what the rest was read for. Only an unread fact of WARNING_FACTS does not refuse.
function factFindings({ live, queuedBase }, { evidence, collected, commits, epic, search }, config) {
  const unread = [...evidence.unread, ...(epic?.unread ?? []),
    ...(commits.error ? [{ fact: 'commitAuthors', message: commits.error.message }] : []),
    ...(search.error ? [{ fact: 'clean-update', message: search.error.message }] : [])];
  const warnings = unread.filter(({ fact }) => WARNING_FACTS.includes(fact)).map(unreadText);
  const problems = unread.filter(({ fact }) => !WARNING_FACTS.includes(fact))
    .map((entry) => ({ kind: `${entry.fact}-unread`, what: unreadText(entry) }));
  problems.push(...unreadAdditions(collected.integrity.value?.files ?? [], config.testIntegrity));
  if (queuedBase !== undefined && queuedBase !== live.base.ref) {
    problems.push({ kind: 'merge-group-base', what: `The merge group builds on ${quote(queuedBase)}, but the PR targets ${quote(live.base.ref)}` });
  }
  const seen = collected.metadata.value?.pr;
  // The legacy collector reads the PR again; an edit undone before posting would otherwise go unnoticed.
  if (seen && (textHash(seen) !== textHash(live) || seen.baseRef !== live.base.ref || seen.draft !== live.draft)) {
    problems.push({ kind: 'pull-changed', what: 'The PR changed while Gate judged it' });
  }
  return { problems, warnings };
}

function judgedBy(name, prUrl, evaluate) {
  try {
    return evaluate();
  } catch (error) {
    const failure = { kind: `${name}-unread`, what: `The ${name} rule could not be judged: ${quote(error.message)}`,
      why: UNREAD_WHY, next: RERUN_STEP, item: prUrl };
    return gateResult(name, { failures: [createFailure(failure)] });
  }
}

async function evaluateAll(context, { subject, facts, evaluators }) {
  const { client, repo, config, env } = context;
  const { live } = subject;
  const { evidence, collected, commits, epic } = facts;
  const [prUrl, headSha] = [pullUrl(context, live.number), live.head.sha];
  const safely = (name, evaluate) => judgedBy(name, prUrl, evaluate);
  const kind = pullKind({ author: live.user?.login, headRef: live.head.ref, headRepo: live.head.repo?.full_name,
    baseRef: live.base.ref, repo: `${repo.owner}/${repo.repo}` }, config);
  const [owner, agent] = [resolveActor('owner', config), resolveActor('agent', config)];
  const reviewed = requiredEvaluators({ kind, landing: null }).includes('review');
  const approved = evidence.reviews?.some((review) => review.state === 'APPROVED');
  const search = reviewed || approved ? await attempt(() => evaluators.findCleanUpdates({ remoteUrl: `${context.repoUrl}.git`, headSha,
    baseRef: live.base.ref, token: env.GITHUB_TOKEN })) : {};
  const clean = search.error ? { from: null, stop: { commit: headSha, reason: search.error.message } } : search.value ?? {};
  // The last entry is the commit that ended the chain, which is no update.
  const updates = kind === 'dependabot' && clean.from ? [headSha, ...clean.from].slice(0, -1) : [];
  const { commitAuthors, commitMessages } = withoutUpdates(commits.value, updates) ?? {};
  const isDependabotWork = kind === 'dependabot' && prMetadata.dependabotCommitsAreTrusted(commitAuthors ?? [], config);
  const exceptions = recordedExceptions({ reviews: evidence.reviews, headSha, number: live.number, owner,
    cleanBaseUpdateFrom: clean.from, baseChangedAt: evidence.baseChangedAt });
  const metadata = safely('metadata', () => evaluators.evaluateMetadata(
    withGate(context, { prUrl, facts: withoutUpdates(valueOf(collected.metadata), updates), epic, exceptions }), config));
  const landing = metadata?.landing;
  const pair = collected.metadata.value?.pair;
  // A list GitHub cut short is no list: base and approvals would miss the files that are not on it.
  const files = evidence.files?.length === evidence.changedFiles ? evidence.files : undefined;
  const below = landing ? await readDescendants(client, repo, landing.epic) : {};
  const shared = { prUrl, headSha, baseChangedAt: evidence.baseChangedAt };
  const reviews = { ...shared, reviews: evidence.reviews, agent, cleanBaseUpdateFrom: clean.from };
  const counts = { changedFiles: evidence.changedFiles, pr: { number: live.number, headSha } };
  const sizeFacts = () => ({ ...withoutUpdates(valueOf(collected.size), updates), ...counts, files: evidence.files });
  const integrityFacts = () => {
    const legacy = valueOf(collected.integrity);
    return { ...legacy, ...counts, files: integrityFiles(legacy, evidence) };
  };
  // The trailers of a commit that is not proven to be Dependabot's say nothing.
  const updateType = isDependabotWork ? prMetadata.dependabotUpdateType(live.title, live.body ?? '', commitMessages) : undefined;
  const results = [
    safely('base', () => evaluators.evaluateBase({ kind, isReleaseApp: isReleaseApp(live.user?.login, config), pair, prUrl, files,
      pr: { number: live.number, headRef: live.head.ref, baseRef: live.base.ref } })),
    metadata,
    safely('approvals', () => evaluators.evaluateApprovals({ ...reviews, owner, pr: { author: live.user?.login },
      needed: neededApprovals({ kind, pair, landing, files, changedFiles: evidence.changedFiles,
        codeowners: facts.codeowners, commitAuthors, updateType }, config) })),
    safely('checks', () => evaluators.evaluateChecks({ ...shared, runs: evidence.runs, config })),
    safely('size', () => evaluators.evaluateSize(sizeFacts(), config, { exception: exceptions?.size, prUrl })),
    safely('integrity', () => evaluators.evaluateIntegrity(integrityFacts(), config,
      { exception: exceptions?.integrity, prUrl })),
    safely('review', () => evaluators.evaluateReview({ ...reviews, prKind: kind === 'dependabot' && !isDependabotWork ? 'main' : kind, footer: evidence.footer, session: evidence.session,
      cleanUpdateStop: clean.stop })),
    safely('landing', () => evaluators.evaluateLanding({ ...below, landing, prUrl, epicBody: epic?.epicBody,
      pr: { body: live.body ?? '' }, template: facts.template })),
  ];
  const { problems, warnings } = factFindings(subject, { ...facts, search }, config);
  const failures = problems.map((problem) => createFailure({ ...problem, why: UNREAD_WHY, next: RERUN_STEP, item: prUrl }));
  results.push(gateResult('facts', { failures, warnings }));
  return combineResults({ required: requiredEvaluators({ kind, landing }), results, item: prUrl });
}

function resultOf(failures) {
  if (failures.length === 0) return 'pass';
  return failures.every((failure) => failure.kind === 'check-pending') ? 'pending' : 'fail';
}

export async function judgePull(context, subject, evaluators) {
  const { live } = subject;
  const facts = await gatherFacts(context, subject);
  const { failures, warnings, details } = await evaluateAll(context, { subject, facts, evaluators: { ...EVALUATORS, ...evaluators } });
  const pull = { number: live.number, url: pullUrl(context, live.number), headSha: live.head.sha, baseRef: live.base.ref,
    draft: live.draft, textHash: textHash(live) };
  return { pull, commentOn: [live.number], result: resultOf(failures), failures, warnings, details };
}
