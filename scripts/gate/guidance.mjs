const MAX_QUOTED_LENGTH = 200;
const CAP_ELLIPSIS = '...';
const CAP_PREFIX = MAX_QUOTED_LENGTH - CAP_ELLIPSIS.length;
const SINGLE_LINE_BREAK = /[\r\n\u2028\u2029]/;
const INVISIBLE_CONTROLS = /[\p{Cf}\p{Bidi_Control}]/gu;
const UNSAFE_WHITESPACE = /[\s\u0000-\u001f\u007f-\u009f]+/g;
const FAILURE_FIELDS = ['kind', 'what', 'why', 'next', 'item'];
const SENTENCES = ['what', 'why', 'next'];
const MAIN_FAULT_NEXT = 'Report this Gate fault in an issue; the fix belongs in scripts/gate/main.mjs.';
// Nobody listens to the re-run button of a check that an App posts, so every module asks for this instead.
export const RERUN_STEP = 'Re-run Gate with the command it prints under its result, or re-run the gate-signal job from the Checks tab of this PR.';

// Goes with every step that ends in a push or a merge into the head branch: both void what was given for the old head.
export const NEW_HEAD_STEP = 'Where this PR needed them, the new head needs a new second-agent review and a new owner approval with its exception lines.';
export const thenPushed = (step) => `${step} ${NEW_HEAD_STEP}`;
export const thenRerun = (step) => `${step} ${RERUN_STEP}`;
export const retargetStep = (pr, base) => `Run \`node scripts/agent/token.mjs exec -- gh pr edit ${pr} --base ${base}\`. Then close and reopen the PR so that its checks run on the new base. `
  + 'Where this PR needed them, it needs a new second-agent review and a new owner approval with its exception lines.';
/** Gate reads its config from the default branch, so it refuses the PR that repairs it too. Only the owner can get that one in, and not every ruleset has a bypass actor. */
export const configStep = (change) => thenRerun(`Ask the owner to merge a PR that ${change}, with their ruleset bypass: Gate reads that file from the default branch, so it refuses that PR too. If the ruleset has no bypass, ask them to disable it for this one PR, merge it and enable it again.`);

export const SPLIT_LIST_STEP = thenPushed('Split the PR: GitHub lists at most 3000 of its files, so a re-run changes nothing.');

// Read errors that every re-run repeats: [start of the message, step].
const LASTING_ERRORS = [
  [/^issue #\d+ has (?:type labels|native type) /, thenRerun('Give that issue one supported native type, or exactly one of the configured type labels.')],
  [/^issue #\d+ has a parent cycle /, thenRerun('Remove one of the parent links of that cycle.')],
  [/^parent #\d+ is not in /, thenRerun('Take the issue out from below that parent.')],
  [/^a sub-issue of #\d+ is malformed or belongs to another repository/, thenRerun('Take each sub-issue of another repository out from below the Epic.')],
  [/^merge-base \S+ returned /, 'Close this PR and open a new sync PR with one merge of main into the head of the Epic branch.'],
  [/^GitHub lists at most 3000 files/, thenPushed('Move part of the work to a second Epic.')],
  [/^PR file list is incomplete: 3000 listed/, SPLIT_LIST_STEP],
];
const BROKEN_BASELINE = /^\.github\/groundwork\/adoption\.json (?!could not be read|did not come back)/;

export function stepAfterError(message) {
  if (BROKEN_BASELINE.test(message)) return configStep('repairs `.github/groundwork/adoption.json`');
  return LASTING_ERRORS.find(([pattern]) => pattern.test(message))?.[1] ?? RERUN_STEP;
}

/** @typedef {{ kind: string, what: string, why: string, next: string, item: string }} Failure */

export function quote(text) {
  const cleaned = String(text ?? '')
    .replace(INVISIBLE_CONTROLS, '')
    .replace(UNSAFE_WHITESPACE, ' ')
    .trim()
    .replaceAll('`', "'");
  if (cleaned === '') return '`(empty)`';
  if (cleaned.length <= MAX_QUOTED_LENGTH) return `\`${cleaned}\``;
  let end = CAP_PREFIX;
  const lastCode = cleaned.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return `\`${cleaned.slice(0, end)}${CAP_ELLIPSIS}\``;
}

export function createFailure(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new TypeError('Failure must be an object');
  }
  const failure = {};
  for (const field of FAILURE_FIELDS) {
    const value = fields[field];
    if (typeof value !== 'string' || value.trim() === '' || SINGLE_LINE_BREAK.test(value)) {
      throw new TypeError(`Failure ${field} must be a non-empty single-line string`);
    }
    failure[field] = SENTENCES.includes(field) && !/[.!?]$/.test(value) ? `${value}.` : value;
  }
  return Object.freeze(failure);
}

export const FAILURE_KINDS = Object.freeze({
  'empty-required': {
    what: () => 'No required Gate evaluators were configured',
    why: 'Gate fails closed when the required evaluator list is empty.',
    next: () => MAIN_FAULT_NEXT,
  },
  'malformed-required': {
    what: () => 'Required Gate evaluator list has a blank or duplicate name',
    why: 'Gate requires unique non-empty evaluator names so no check is skipped or masked.',
    next: () => MAIN_FAULT_NEXT,
  },
  'missing-result': {
    what: (v) => `Required Gate evaluator ${quote(v.name)} produced no result`,
    why: 'A missing evaluator result fails closed instead of passing by omission.',
    next: () => RERUN_STEP,
  },
  'duplicate-result': {
    what: (v) => `Gate evaluator ${quote(v.name)} reported more than once`,
    why: 'Duplicate evaluator results create an ambiguous Gate verdict.',
    next: () => MAIN_FAULT_NEXT,
  },
  'malformed-result': {
    what: (v) => `Gate evaluator ${quote(v.name)} returned a malformed result: ${quote(v.detail)}`,
    why: 'Gate rejects invalid result shapes and conclusion/failure mismatches.',
    next: () => 'Report this Gate fault in an issue; the fix belongs in the evaluator module under scripts/gate/.',
  },
  'skipped-required': {
    what: (v) => `Required Gate evaluator ${quote(v.name)} returned skip`,
    why: 'A required Gate evaluator cannot bypass checks by returning skip.',
    next: () => MAIN_FAULT_NEXT,
  },
});

export function failureFor(kind, values = {}) {
  if (!Object.hasOwn(FAILURE_KINDS, kind)) throw new Error(`Unknown failure kind: ${kind}`);
  const spec = FAILURE_KINDS[kind];
  const input = values && typeof values === 'object' ? values : {};
  return createFailure({
    kind,
    what: spec.what(input),
    why: spec.why,
    next: spec.next(input),
    item: input.item,
  });
}

export function renderFailure(failure) {
  const valid = createFailure(failure);
  return `WHAT: ${valid.what}\nWHY: ${valid.why}\nNEXT: ${valid.next}\nITEM: ${valid.item}`;
}

const escapeData = (text) => String(text).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

export function renderAnnotation(failure) {
  const valid = createFailure(failure);
  const kind = escapeData(valid.kind).replaceAll(':', '%3A').replaceAll(',', '%2C');
  return `::error title=Gate ${kind}::${escapeData(renderFailure(valid))}`;
}
