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
import { RERUN_STEP, createFailure, quote, stepAfterError } from './guidance.mjs';
import { evaluateLanding } from './landing.mjs';
import { evaluateIntegrity, evaluateSize } from './limits.mjs';
import { evaluateMetadata } from './metadata.mjs';
import { textHash } from './post.mjs';
import { readDescendants, readEpicFacts } from './read-epic.mjs';
import { readOpenPulls, readPullEvidence } from './read-pr.mjs';
import { MAX_LISTED_COMMITS, evaluateBase, isReleaseApp, neededApprovals, pullKind, recordedExceptions, requiredEvaluators } from './requirements.mjs';
import { evaluateReview } from './review.mjs';

export const UNREAD_WHY = 'Gate never passes on missing evidence.';
const UNWEIGHED_WHY = 'The owner recorded an exception for this, but the branch activity could not be read, so Gate cannot tell which commits the owner had in view.';
// Without a blob ID a file counts as changed, which limits.mjs judges, and an exception can lift only that refusal.
// A review whose edits are unread keeps its approval and records no exception. Without the activity an approval counts for nothing,
// so only a rule that needs one refuses.
const WARNING_FACTS = ['contentUnchanged', 'reviewEdits', 'reviewActivity'];
// Both name the right base; the base rule knows only main.
const RETARGETED = ['base-branch', 'pair-base'];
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
  const [codeowners, { value: template }] = await Promise.all([
    readFile(path.join(root, '.github', 'CODEOWNERS'), 'utf8'),
    // Our copy, since a project may keep its own template at GitHub's path. Without it only the landing rule that needs it refuses.
    attempt(() => readFile(path.join(root, '.github', 'groundwork', 'templates', 'pull-request.md'), 'utf8')),
  ]);
  // Accepted limit: a head pushed away and forced back between two reads mixes two states. The push back starts a new judgement.
  const evidence = await readPullEvidence(client, repo, live);
  const collected = await collectLegacy(context, live);
  const commits = live.base.ref === 'main'
    ? await attempt(() => prMetadata.loadCommitFacts(client, { ...repo, number: live.number, headRef: live.head.ref })) : {};
  const epic = await readEpic(context, { facts: collected.metadata.value, openPulls });
  return { codeowners, template, evidence, collected, commits, epic };
}

/** The clean updates on top of a PR. The last entry of `from` is the commit that ended the chain, which is no update. */
export const cleanUpdates = (headSha, from) => [headSha, ...(from ?? [])].slice(0, -1);

// Gate computed these merges of the base itself, so nobody else's work is in them.
export function withoutUpdates(facts, updates) {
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

// The legacy judgement of a pair asks every Epic for the `accepted` label, so Gate judges the pair again for the size rule.
// As there, no label counts, and what a sync changed is left to the size rule itself.
function withGatePair(size, { metadataFacts, judgeMetadata }) {
  if (!size.pair) return size;
  const metadata = metadataFacts();
  const { pr, pair } = metadata;
  const sync = pair.sync && { ...pair.sync, conflicted: [], changed: [] };
  const { failures } = judgeMetadata({ ...metadata, pr: { ...pr, labels: [], validLabels: [] }, pair: { ...pair, sync } });
  return { ...size, pair: { ...size.pair, contractErrors: failures.map((failure) => failure.what) } };
}

// The legacy collector reads the content of an added file whose patch GitHub leaves out; the evidence compares blob IDs.
function integrityFiles(collected, evidence) {
  const unchanged = new Set(evidence.files?.filter((file) => file.contentUnchanged === true).map((file) => file.filename));
  return collected.files.map((file) => ({ ...file, contentUnchanged: unchanged.has(file.filename) }));
}

const unreadText = ({ fact, message }) => `The fact ${fact} could not be read: ${quote(message)}`;

// What was not read, or no longer is what the rest was read for. Only an unread fact of WARNING_FACTS does not refuse.
function factFindings({ live, queuedBase }, { evidence, collected, commits, epic, search }) {
  const unread = [...evidence.unread, ...(epic?.unread ?? []),
    ...(commits.error ? [{ fact: 'commitAuthors', message: commits.error.message }] : []),
    ...(search.error ? [{ fact: 'clean-update', message: search.error.message }] : [])];
  const warnings = unread.filter(({ fact }) => WARNING_FACTS.includes(fact)).map(unreadText);
  const problems = unread.filter(({ fact }) => !WARNING_FACTS.includes(fact))
    .map((entry) => ({ kind: `${entry.fact}-unread`, what: unreadText(entry), next: stepAfterError(entry.message) }));
  if (queuedBase !== undefined && queuedBase !== live.base.ref) {
    problems.push({ kind: 'merge-group-base', what: `The merge group builds on ${quote(queuedBase)}, but the PR targets ${quote(live.base.ref)}`,
      next: `Take the PR out of the merge queue and enqueue it again, so that the queue builds on ${quote(live.base.ref)}.` });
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
      why: UNREAD_WHY, next: stepAfterError(error.message), item: prUrl };
    return gateResult(name, { failures: [createFailure(failure)] });
  }
}

// The reviews as they would count if the unread activity showed only the head. They lift nothing.
// An approval without a commit names none: no activity can tell what the owner had in view.
function unweighedInput(input, unread) {
  if (!unread.some(({ fact }) => fact === 'reviewActivity')) return null;
  return { ...input, reviews: input.reviews?.map((review) => ({ ...review, givenFor: review.commitId === null ? null : [input.headSha] })) };
}

// Asking again for what the owner has given leads nowhere, so a refusal that rests on it asks for a new run.
function judgedLimit(evaluate, { exception, unweighed, why = UNWEIGHED_WHY }) {
  const result = evaluate(exception);
  if (result.conclusion !== 'fail' || !unweighed) return result;
  const lasting = evaluate(unweighed).failures.map((failure) => failure.kind);
  return { ...result, failures: result.failures.map((failure) => (lasting.includes(failure.kind) ? failure : createFailure({ ...failure, why: why ?? failure.why, next: RERUN_STEP }))) };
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
  const updates = kind === 'dependabot' ? cleanUpdates(headSha, clean.from) : [];
  const { commitAuthors, commitMessages } = withoutUpdates(commits.value, updates) ?? {};
  const isDependabotWork = kind === 'dependabot' && prMetadata.dependabotCommitsAreTrusted(commitAuthors ?? [], config);
  const given = { reviews: evidence.reviews, headSha, number: live.number, owner, cleanBaseUpdateFrom: clean.from, baseChangedAt: evidence.baseChangedAt };
  const exceptions = recordedExceptions(given);
  const counted = unweighedInput(given, evidence.unread);
  const unweighed = counted && recordedExceptions(counted);
  const metadataFacts = (exception = exceptions) => withGate(context, { prUrl, facts: withoutUpdates(valueOf(collected.metadata), updates), epic, exceptions: exception });
  const judgeMetadata = (judged) => evaluators.evaluateMetadata(judged, config);
  const metadata = safely('metadata', () => judgedLimit((exception) => judgeMetadata(metadataFacts(exception)), { exception: exceptions, unweighed }));
  const landing = metadata?.landing;
  const isRetargeted = metadata?.failures?.some((failure) => RETARGETED.includes(failure.kind)) === true;
  const pair = collected.metadata.value?.pair;
  // A list GitHub cut short is no list: base and approvals would miss the files that are not on it.
  const files = evidence.files?.length === evidence.changedFiles ? evidence.files : undefined;
  const below = landing ? await readDescendants(client, repo, landing.epic) : {};
  const shared = { prUrl, headSha, baseChangedAt: evidence.baseChangedAt };
  const reviews = { ...shared, reviews: evidence.reviews, agent, cleanBaseUpdateFrom: clean.from };
  const counts = { changedFiles: evidence.changedFiles, hasSameTree: evidence.hasSameTree, pr: { number: live.number, headSha } };
  const sizeFacts = () => ({ ...withGatePair(withoutUpdates(valueOf(collected.size), updates), { metadataFacts, judgeMetadata }),
    ...counts, files: evidence.files });
  const integrityFacts = () => {
    const legacy = valueOf(collected.integrity);
    return { ...legacy, ...counts, files: integrityFiles(legacy, evidence) };
  };
  // The trailers of a commit that is not proven to be Dependabot's say nothing.
  const updateType = isDependabotWork ? prMetadata.dependabotUpdateType(live.title, live.body ?? '', commitMessages) : undefined;
  const results = [
    safely('base', () => evaluators.evaluateBase({ kind, isRetargeted, isReleaseApp: isReleaseApp(live.user?.login, config), pair, prUrl, files,
      pr: { number: live.number, headRef: live.head.ref, baseRef: live.base.ref } })),
    metadata,
    safely('approvals', () => judgedLimit((input) => evaluators.evaluateApprovals({ ...reviews, reviews: input.reviews, owner, pr: { author: live.user?.login },
      hasUnlistedCommits: commits.value?.commitAuthors.length >= MAX_LISTED_COMMITS,
      // A PR of no known kind is refused for its base; what it needs is known once that is right.
      needed: kind === 'unknown' ? [] : neededApprovals({ kind, pair, landing, files, changedFiles: evidence.changedFiles,
        codeowners: facts.codeowners, commitAuthors, updateType }, config) }), { exception: given, unweighed: counted, why: null })),
    safely('checks', () => evaluators.evaluateChecks({ ...shared, runs: evidence.runs, config })),
    safely('size', () => judgedLimit((exception) => evaluators.evaluateSize(sizeFacts(), config, { exception, prUrl }),
      { exception: exceptions?.size, unweighed: unweighed?.size })),
    safely('integrity', () => judgedLimit((exception) => evaluators.evaluateIntegrity(integrityFacts(), config, { exception, prUrl }),
      { exception: exceptions?.integrity, unweighed: unweighed?.integrity })),
    ...(kind === 'unknown' ? [] : [safely('review', () => evaluators.evaluateReview({ ...reviews, prKind: kind === 'dependabot' && !isDependabotWork ? 'main' : kind, footer: evidence.footer, session: evidence.session,
      cleanUpdateStop: clean.stop }))]),
    safely('landing', () => evaluators.evaluateLanding({ ...below, landing, prUrl, epicBody: epic?.epicBody,
      plannedTasks: config.legacyEpics.includes(landing?.epic) ? null : epic?.epicPlan?.sequence,
      pr: { body: live.body ?? '' }, template: facts.template })),
  ];
  const { problems, warnings } = factFindings(subject, { ...facts, search });
  const failures = problems.map((problem) => createFailure({ why: UNREAD_WHY, next: RERUN_STEP, item: prUrl, ...problem }));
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
