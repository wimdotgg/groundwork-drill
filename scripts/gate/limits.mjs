import { evaluate as evaluatePrSize } from '../ci/pr-size.mjs';
import { evaluate as evaluateTestIntegrity } from '../ci/test-integrity.mjs';
import { normalizeLabel, sameLogin } from '../lib/trust.mjs';
import { gateResult } from './evaluate.mjs';
import { isList, isNullOr, isSha, isText, requirePrUrl } from './facts.mjs';
import { NEW_HEAD_STEP, RERUN_STEP, SPLIT_LIST_STEP, createFailure, quote } from './guidance.mjs';
import { SEEN, viewLines } from './visibility.mjs';

const PULL_REQUEST_EVENT = 'pull_request';
const READ_EVENTS = [PULL_REQUEST_EVENT, 'merge_group'];
const SIZE_COUNTS_PATTERN = /^(\d+) changed lines across (\d+) files/;
const INTEGRITY_LABEL = 'integrity-exception';
const UNREAD_FACTS = 'The PR event, head, changed files, labels, author or branch pair';
// The legacy message goes on to name the owner label, which does not pass Gate.
const OMITTED_HELP_PATTERN = /^(.+?: patch omitted by GitHub, cannot verify \(\+\d+ -\d+\)\.).*/;
// Matched in order: an added suppression line may quote any later problem text.
const INTEGRITY_NEXT_STEPS = [
  [': suppression added: ', 'Remove the added suppression named above and push.'],
  [': patch omitted by GitHub, cannot verify', 'Split the change so that GitHub shows the patch.'],
  [': no diff and no counted lines, ', 'Push the file as text that GitHub can diff (a NUL byte makes it binary).'],
  ['', 'Restore the guarded test, threshold or check named above and push.'],
];

function unread(name, what, { changedFiles, prUrl }) {
  const failure = { kind: `${name}-unread`, what: `${what} could not be read`, why: 'Gate never passes on missing evidence.', next: changedFiles > MAX_LISTED_FILES ? SPLIT_LIST_STEP : RERUN_STEP, item: prUrl };
  return gateResult(name, { failures: [createFailure(failure)] });
}

const MAX_LISTED_FILES = 3000;
const FILE_STATUSES = ['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged'];
// File types that are binary by nature: images, fonts, archives, media and PDF.
const BINARY_FILE = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|woff2?|ttf|otf|eot|zip|gz|tgz|bz2|xz|7z|tar|mp3|mp4|m4a|wav|ogg|webm|mov|pdf)$/i;
const MOVED_STATUSES = ['renamed', 'copied'];
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const hasFittingPreviousName = ({ previousFilename, status }) => (previousFilename === null ? status !== 'renamed' : isText(previousFilename) && MOVED_STATUSES.includes(status));
const isFile = (file) => isText(file?.filename) && FILE_STATUSES.includes(file.status) && isCount(file.additions) && isCount(file.deletions)
  && hasFittingPreviousName(file) && isNullOr(file.patch, (patch) => typeof patch === 'string');
const isSync = (sync) => (isList(sync?.conflicted, isText) && isList(sync.changed, (file) => isText(file?.path) && isCount(file.lines)));
const isPair = (pair) => isList(pair?.contractErrors, isText) && isNullOr(pair.sync, isSync);

// The line has to read back, and Gate reads only what GitHub shows as plain text. It skips quote(), which would cut a long path.
export const isRecordable = (label, item) => !/[`\p{Cc}\p{Cf}\p{Bidi_Control}\u2028\u2029]|^\s|\s$/u.test(item) && viewLines(`${label}: ${item}`).every(({ view }) => view === SEEN);
function ownerStep(label, item) {
  if (!isRecordable(label, item)) return `No ${label} line can be printed for ${quote(item)}: its name holds a character that GitHub may not show as plain text, such as a backtick, $, | or <. Restore the file, or rename it in its own PR first.`;
  return `Or ask the owner to approve the current head in a new review with the line \`${label}: ${item}\`. An edited review does not count.`;
}

function sizeCounts({ details }) {
  const counts = SIZE_COUNTS_PATTERN.exec(details);
  return counts ? [`${counts[1]}/${counts[2]}`] : [];
}

// A rename is recorded as "old -> new", so the owner sees which guarded file was lost.
const itemFor = (file) => (file.previousFilename ? `${file.previousFilename} -> ${file.filename}` : file.filename);

// The legacy check reads an empty or blank patch as a diff with nothing in it; Gate reads it as omitted.
const withOmittedPatch = (file) => (isText(file.patch) ? file : { ...file, patch: null });

// The collector puts the content of an added file into its patch. Lines there that GitHub does not count are hidden from the owner and the size limit.
const hasUncountedContent = (file) => file.status === 'added' && isText(file.patch) && file.patch.includes('\n+');

// Git calls a text file with one NUL byte binary, so an emptied test or an added suppression shows no patch and no counted line.
// The same old and new blob proves that nothing was lost, whatever the status: a pure rename or copy, or a change of permissions.
// An added file comes with its content as the patch, also when it is empty; without one it could not be read.
function isUnverifiable(file) {
  if (['removed', 'unchanged'].includes(file.status) || file.contentUnchanged === true) return false;
  if (file.additions + file.deletions > 0 || (isText(file.patch) && !hasUncountedContent(file))) return false;
  return ![file.filename, file.previousFilename ?? file.filename].every((name) => BINARY_FILE.test(name));
}

function integrityOf(facts, config) {
  const legacy = evaluateTestIntegrity({ ...facts, files: facts.files.map(withOmittedPatch) }, config);
  const unverifiable = facts.files.filter(isUnverifiable)
    .map((file) => `${itemFor(file)}: no diff and no counted lines, cannot verify`);
  if (legacy.conclusion === 'skip' || unverifiable.length === 0) return legacy;
  const problems = [...legacy.errors, ...legacy.warnings, ...unverifiable];
  // The exception lifts these as it lifts the legacy problems.
  if (facts.validLabels.includes(INTEGRITY_LABEL)) return { ...legacy, conclusion: 'pass', errors: [], warnings: problems };
  return { ...legacy, conclusion: 'fail', errors: problems, warnings: [] };
}

function offendingFiles(_legacy, facts, config) {
  return facts.files
    .filter((file) => integrityOf({ ...facts, files: [file] }, config).conclusion === 'fail')
    .map(itemFor);
}

function sizeFailures(legacy, { found, liftable, facts, config, label }) {
  const { prChangedLines, prFiles } = config.limits;
  const exception = `Only an owner review can record a size exception, for ${found.join(', ')} (lines/files) on head ${quote(facts.pr?.headSha)}.`;
  return [{
    what: `PR is over the size limit: ${legacy.errors.join('; ')}`,
    why: liftable ? exception : 'No exception lifts this size cap.',
    next: [`Split the PR to at most ${prChangedLines} changed lines and ${prFiles} files.`, NEW_HEAD_STEP, liftable && ownerStep(label, found[0])].filter(Boolean).join(' '),
  }];
}

function integrityFailures(legacy, { found, liftable, facts, config, label }) {
  const itemOf = new Map(facts.files.flatMap((file) => integrityOf({ ...facts, files: [file] }, config).errors.map((problem) => [problem, itemFor(file)])));
  const why = `Only an owner review can record an integrity exception, with one line for every refused file: ${found.map(quote).join(', ')}.`;
  return legacy.errors.map((problem) => ({
    what: `Test integrity: ${quote(problem.replace(OMITTED_HELP_PATTERN, '$1'))}`,
    why,
    next: [INTEGRITY_NEXT_STEPS.find(([marker]) => problem.includes(marker))[1], NEW_HEAD_STEP, liftable && ownerStep(label, itemOf.get(problem))].filter(Boolean).join(' '),
  }));
}

// A clean sync pair is judged on its non-main delta, and its collector lists no files.
const countsFiles = ({ pair }) => !(pair?.kind === 'sync' && pair.contractErrors.length === 0 && pair.sync !== null);

const SIZE_RULE = { readsFiles: countsFiles, name: 'size', label: 'size-exception', evaluate: evaluatePrSize, found: sizeCounts, failures: sizeFailures };
const INTEGRITY_RULE = { readsFiles: () => true, name: 'integrity', label: INTEGRITY_LABEL, evaluate: integrityOf, found: offendingFiles, failures: integrityFailures };

const sameItems = (items, found) => JSON.stringify([...items].sort()) === JSON.stringify([...found].sort());

function covers(exception, { pr, accounts: { owner, agent } }, found) {
  if (!Number.isInteger(pr.number) || !isText(exception?.grantedBy) || !isList(exception.items, isText)) return false;
  // With one login for both, the agent could grant its own exception.
  if (sameLogin(owner, agent)) return false;
  if (!sameLogin(exception.grantedBy, owner) || exception.prNumber !== pr.number) return false;
  if (exception.commitId !== pr.headSha || exception.headSha !== pr.headSha) return false;
  return sameItems(exception.items, found);
}

function readable(facts) {
  if (!READ_EVENTS.includes(facts?.eventName) || !isList(facts.files, isFile) || !isList(facts.validLabels, isText)) return false;
  // The integrity collector reads neither the branch pair nor the author.
  if (!isNullOr(facts.pair ?? null, isPair) || !isNullOr(facts.author ?? null, isText)) return false;
  return facts.eventName !== PULL_REQUEST_EVENT || isSha(facts.pr?.headSha);
}

// GitHub cuts a long file list off, and an empty one alone is no proof: only equal trees show that a PR changes no file.
function unreadList(rule, facts) {
  if (facts.eventName !== PULL_REQUEST_EVENT || !rule.readsFiles(facts)) return null;
  if (facts.changedFiles !== facts.files.length) return 'The list of changed files is incomplete: the full list';
  if (facts.files.length > 0 || facts.hasSameTree === true) return null;
  if (facts.hasSameTree === false) return 'GitHub lists no changed file, although the tree of the head differs from the tree of its merge base: the changed files';
  return 'GitHub lists no changed file, and whether the head has the same tree as its merge base';
}

function evaluateGuarded(rule, facts, { config, exception, prUrl }) {
  const missing = readable(facts) ? unreadList(rule, facts) : UNREAD_FACTS;
  if (missing) return unread(rule.name, missing, { changedFiles: facts?.changedFiles, prUrl });
  // Labels never pass Gate; only the recorded exception does.
  const validLabels = facts.validLabels.filter((label) => normalizeLabel(label) !== rule.label);
  const guarded = { ...facts, validLabels };
  const legacy = rule.evaluate(guarded, config);
  const { details } = legacy;
  if (legacy.conclusion === 'skip') return { name: rule.name, conclusion: 'skip', failures: [], warnings: [], details };
  if (legacy.conclusion === 'pass') return gateResult(rule.name, { warnings: legacy.warnings, details });
  const found = rule.found(legacy, guarded, config);
  // The recorded exception stands where the label stood, so it lifts nothing the label never lifted (the sync cap).
  const liftable = rule.evaluate({ ...guarded, validLabels: [...validLabels, rule.label] }, config).conclusion === 'pass';
  if (liftable && covers(exception, { pr: facts.pr, accounts: config.accounts }, found)) {
    const warnings = legacy.errors.map((error) => `Owner ${rule.name} exception applied: ${quote(error)}`);
    return gateResult(rule.name, { warnings, details });
  }
  const failures = rule.failures(legacy, { found, liftable, facts: guarded, config, label: rule.label })
    .map((failure) => createFailure({ ...failure, kind: rule.name, item: prUrl }));
  return gateResult(rule.name, { failures, details });
}

// facts: what the legacy collector returns, plus pr: { number, headSha }.
export function evaluateSize(facts, config, { exception, prUrl }) {
  requirePrUrl(prUrl, 'evaluateSize');
  return evaluateGuarded(SIZE_RULE, facts, { config, exception, prUrl });
}

export function evaluateIntegrity(facts, config, { exception, prUrl }) {
  requirePrUrl(prUrl, 'evaluateIntegrity');
  return evaluateGuarded(INTEGRITY_RULE, facts, { config, exception, prUrl });
}
