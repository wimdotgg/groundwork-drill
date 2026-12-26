import { gateResult } from './evaluate.mjs';
import { isList, isNullOr, isSha, isText, isTime, requirePrUrl } from './facts.mjs';
import { RERUN_STEP, configStep, createFailure, quote, thenPushed } from './guidance.mjs';

// Probe-dependent (A9): not observed yet whether a check run may survive a base change, so none does.
const BASE_CHANGE_KEEPS_EVIDENCE = false;
const PULL_REQUEST_EVENT = 'pull_request';

function refuse(name, failure, prUrl) {
  return gateResult(name, { failures: [createFailure({ ...failure, item: prUrl })] });
}

function unread(name, what, prUrl) {
  return refuse(name, { kind: `${name}-unread`, what: `${what} could not be read`, why: 'Gate never passes on missing evidence.', next: RERUN_STEP }, prUrl);
}

const CANCELLED = 'cancelled';
const RUN_NUMBERS = ['workflowId', 'runNumber', 'runId'];

const isPositive = (value) => Number.isSafeInteger(value) && value > 0;
const isRun = (run) => ['name', 'event', 'status'].every((key) => isText(run?.[key])) && isSha(run.headSha)
  && ['conclusion', 'runConclusion'].every((key) => isNullOr(run[key], isText)) && RUN_NUMBERS.every((key) => isPositive(run[key]));

// Only a run that is not completed may lack a start time: it is still queued, so no base change came after it.
const startTime = (run) => (isTime(run.startedAt) ? Date.parse(run.startedAt) : Infinity);
const undated = (run) => run.status === 'completed' && startTime(run) === Infinity;
const wasCancelled = (run) => [run.conclusion, run.runConclusion].includes(CANCELLED);
const passed = (run) => run.status === 'completed' && run.conclusion === 'success' && !wasCancelled(run);

function unpassedCheck(name, run) {
  if (wasCancelled(run)) {
    return {
      kind: 'check-cancelled',
      what: `The run that counts for required check ${quote(name)} was cancelled`,
      why: 'Only a completed successful run passes, and an older one does not stand in for it.',
      next: `Run \`node scripts/agent/token.mjs exec -- gh run rerun ${run.runId}\`.`,
    };
  }
  const link = run.url ? quote(run.url) : `the ${quote(name)} run in the Checks tab of this PR`;
  if (run.status !== 'completed') {
    return { kind: 'check-pending', what: `Required check ${quote(name)} is not completed`, why: 'Only a completed successful run passes.', next: `Wait for this run to complete: ${link}` };
  }
  // No command is named: a step name comes from the workflow of the PR, and an agent could run it.
  return {
    kind: 'check-failed',
    what: `Required check ${quote(name)} ended ${quote(run.conclusion)}`,
    why: 'Only the conclusion success passes; neutral and skipped do not.',
    next: thenPushed(`Open ${link}, fix the failing step and push.`),
  };
}

// GitHub raises the number of a workflow's runs by one each time. Creation times tie: two runs can start in one second.
function newestOfEachWorkflow(runs) {
  const newest = new Map(runs.toSorted((a, b) => a.runNumber - b.runNumber).map(({ workflowId, runNumber }) => [workflowId, runNumber]));
  return runs.filter((run) => run.runNumber === newest.get(run.workflowId));
}

function checkProblem(name, { runs, headSha, staleUpTo }) {
  const eligible = runs.filter((run) => run.name === name && run.event === PULL_REQUEST_EVENT && run.headSha === headSha);
  if (eligible.length === 0) {
    return {
      kind: 'check-missing',
      what: `Required check ${quote(name)} has no run on the current head`,
      why: `Only a pull_request run on head ${quote(headSha)} counts; a merge_group or push run does not.`,
      next: thenPushed(`Close and reopen the PR so that its checks run. If none starts, make the workflow with the ${quote(name)} job run on \`pull_request\` and push.`),
    };
  }
  if (eligible.some(undated)) {
    return { kind: 'check-unread', what: `The start time of a completed ${quote(name)} run could not be read`, why: 'Gate never passes on missing evidence.', next: RERUN_STEP };
  }
  const fresh = eligible.filter((run) => startTime(run) > staleUpTo);
  if (fresh.length === 0) {
    return {
      kind: 'check-stale',
      what: `Required check ${quote(name)} has not run since the base of this PR changed`,
      why: 'A run started at or before the base change tested another base.',
      next: 'Close and reopen the PR so the project checks run again on the new base.',
    };
  }
  // Nothing orders the runs of two workflows, so the newest of each has to pass.
  const unpassed = newestOfEachWorkflow(fresh).find((run) => !passed(run));
  return unpassed ? unpassedCheck(name, unpassed) : null;
}

export function evaluateChecks({ headSha, prUrl, runs, config, baseChangedAt }, baseChangeKeepsEvidence = BASE_CHANGE_KEEPS_EVIDENCE) {
  requirePrUrl(prUrl, 'evaluateChecks');
  const required = config?.checks?.required ?? [];
  if (required.length === 0) {
    return refuse('checks', {
      kind: 'checks-unconfigured',
      what: 'No project check is configured',
      why: 'An empty checks.required list would let any change pass.',
      next: configStep('names the project checks in `checks.required` of `.github/groundwork/config.json`'),
    }, prUrl);
  }
  // A null base change says the base never changed.
  const read = isList(required, isText) && isSha(headSha) && isList(runs, isRun) && isNullOr(baseChangedAt, isTime);
  if (!read) return unread('checks', 'The configured checks, the head, its check runs or the last base change', prUrl);
  const staleUpTo = baseChangeKeepsEvidence === true || baseChangedAt === null ? -Infinity : Date.parse(baseChangedAt);
  const failures = required.map((name) => checkProblem(name, { runs, headSha, staleUpTo }))
    .filter(Boolean).map((problem) => createFailure({ ...problem, item: prUrl }));
  return gateResult('checks', { failures, details: `${required.length} project checks required.` });
}
