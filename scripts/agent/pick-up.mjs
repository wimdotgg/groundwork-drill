import { createHash } from 'node:crypto';
import { ADOPTION_FILE, PICKED_UP_MARKER, adoptionStateOf, loadAdoption, pickUpCommand } from '../lib/adoption.mjs';
import { apiPath } from '../lib/github.mjs';
import { ISSUE_TYPES, IssueTypeError, REQUIRED_HEADINGS, loadAncestors, resolveIssueType, validateTaskBody, wrapOriginalBody } from '../lib/issue-model.mjs';
import { parseSections } from '../lib/markdown.mjs';
import { isTrustedAuthor, normalizeLabel } from '../lib/trust.mjs';

const ISSUE_PATH = '/repos/{owner}/{repo}/issues/{number}';
const MAX_BODY = 65_536;
const SIZE_LABELS = ['size:s', 'size:m', 'size:l'];

class Stop extends Error {
  constructor(what, why, next) {
    super(`WHAT: ${what}\nWHY: ${why}\nNEXT: ${next}`);
  }
}

// Issue text reaches the terminal, so nothing in it may steer the terminal.
const printable = (text) => text.replace(/(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu, '');
const labelNames = (issue) => (issue.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name));
const listed = (names) => names.map((name) => `## ${name}`).join(', ');
const editCommand = (number, options) => `node scripts/agent/token.mjs exec -- gh issue edit ${number}${options}`;

export function fingerprint(issue) {
  const seen = [issue.title, issue.body ?? '', issue.type?.name ?? null, labelNames(issue).sort(), issue.state];
  return createHash('sha256').update(JSON.stringify(seen)).digest('hex').slice(0, 12);
}

function command({ number, type, size, sectionsFile }) {
  const options = [type && `--type ${type}`, size && `--size ${size}`, sectionsFile && `--sections "${sectionsFile}"`];
  return [pickUpCommand(number), ...options.filter(Boolean)].join(' ');
}

async function readIssue({ client, repo }, number) {
  return (await client.request('GET', apiPath(ISSUE_PATH, { ...repo, number }))).data;
}

function assertEligible(issue, adoption, { config, claimCommand }) {
  const { number } = issue;
  if (issue.pull_request) throw new Stop(`#${number} is a pull request`, 'only issues are picked up', 'give the number of an issue');
  const state = adoptionStateOf(adoption, issue);
  if (state === null) throw new Stop(`#${number} is not in the adoption baseline`, `${ADOPTION_FILE} does not hold it back`, `use it as it is: node scripts/gw.mjs start --issue ${number}`);
  if (!isTrustedAuthor({ login: issue.user?.login, kind: 'issue' }, config)) {
    throw new Stop(`#${number} was opened by ${issue.user?.login}, not a trusted author`, 'its text must not become a task', 'open a linked task in your own words (AGENTS.md 6.7)');
  }
  if (state === 'picked-up') throw new Stop(`#${number} is already picked up`, 'its first line is the pick-up marker', `edit its headings, or claim it: ${claimCommand(number)}`);
  if (issue.state === 'closed') throw new Stop(`#${number} is closed`, 'a closed issue stays as it is', 'reopen it first, or choose another issue');
}

async function chooseType(issue, request, { client, repo, config }) {
  const resolved = resolveIssueType(issue, config);
  const { type } = request;
  if (ISSUE_TYPES.includes(resolved)) {
    if (type && type !== resolved) throw new Stop(`--type ${type} differs from the ${resolved} that #${issue.number} is`, 'a pick-up never retypes an issue', 'drop --type');
    return { type: resolved, how: 'already set' };
  }
  if (!type) return {};
  const { owner } = (await client.request('GET', apiPath('/repos/{owner}/{repo}', repo))).data;
  if (owner?.type !== 'User') return { type, field: type, how: 'to set as the native type' };
  const label = Object.keys(config.issueTypeLabels ?? {}).find((name) => config.issueTypeLabels[name] === type);
  if (!label) {
    throw new Stop(`no label stands for ${type}`, 'a user-owned repository has no native issue types', `map a label to ${type} in issueTypeLabels of .github/groundwork/config.json`);
  }
  return { type, label, how: `to set as the label ${label}` };
}

function chooseSize(issue, type, request) {
  if (type === 'Epic') {
    if (request.size) throw new Stop(`an Epic takes no size`, `#${issue.number} is picked up as an Epic`, 'drop --size');
    return { needed: false, text: 'none, an Epic takes none' };
  }
  const present = labelNames(issue).filter((name) => SIZE_LABELS.includes(normalizeLabel(name)));
  if (present.length > 1 || normalizeLabel(present[0] ?? '') === 'size:l') {
    const removal = editCommand(issue.number, present.map((name) => ` --remove-label "${name}"`).join(''));
    throw new Stop(`#${issue.number} has ${present.join(' and ')}`, 'a task needs exactly one of size:S or size:M', `split off what does not fit, then preview again after ${removal}`);
  }
  const current = present[0]?.slice(-1).toUpperCase();
  if (current && request.size && request.size !== current) throw new Stop(`--size ${request.size} differs from ${present[0]}`, 'a pick-up never resizes an issue', 'drop --size');
  if (current) return { needed: false, text: `${current}, already set` };
  if (!request.size) return { needed: true, text: 'none yet' };
  return { needed: false, label: `size:${request.size}`, text: `${request.size}, to add as size:${request.size}` };
}

/** The raw text under each `## ` heading of the file; parseSections drops fences, so it only finds the headings. */
function readSections(text, type) {
  const required = REQUIRED_HEADINGS[type];
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const count = (end) => parseSections(lines.slice(0, end).join('\n')).sections.length;
  const starts = lines.flatMap((line, index) => (count(index + 1) > count(index) ? [index] : []));
  const refuse = (what, why) => new Stop(what, why, 'fix the --sections file, then preview again');
  if (lines.slice(0, starts[0]).join('').trim() !== '') throw refuse('the file has text before the first ## heading', 'that text would be lost');
  const sections = {};
  for (const [position, start] of starts.entries()) {
    const [{ name }] = parseSections(lines[start]).sections;
    if (!required.includes(name)) throw refuse(`## ${name} is not a required heading of a ${type}`, `it takes ${listed(required)}`);
    if (Object.hasOwn(sections, name)) throw refuse(`the file has ## ${name} twice`, 'one of the two texts would be lost');
    sections[name] = lines.slice(start + 1, starts[position + 1]).join('\n').replace(/^\s*\n|\s+$/g, '');
  }
  return sections;
}

async function findEpic(issue, adoption, { client, repo, config }) {
  const ancestors = await loadAncestors(client, repo, issue, { config, adoption });
  const old = ancestors.find((ancestor) => ancestor.type === 'Epic' && ancestor.baselined);
  if (!old) return ancestors.some((ancestor) => ancestor.type === 'Epic') ? ancestors : [];
  throw new Stop(`#${issue.number} hangs under Epic #${old.number}, which is in the adoption baseline`, 'an old Epic approves no work', `ask the owner to remove the parent, or pick up the Epic first: ${pickUpCommand(old.number)}`);
}

function wrap(issue, { type, chain, request }, context) {
  const original = issue.body ?? '';
  const ancestors = type === 'Epic' ? [] : chain;
  const check = (body) => [...validateTaskBody({ type, body, ancestors }).errors, ...context.checkBody(type, body)];
  const passes = (body) => check(body).length === 0;
  const sections = readSections(request.sectionsText ?? '', type);
  // An original that passes is only marked; any other gets every required heading above it.
  const kept = passes(`${PICKED_UP_MARKER}\n${original}`);
  if (kept && Object.keys(sections).length > 0) throw new Stop('the original already passes the format check', 'the texts of the file would be lost', 'drop --sections');
  // Only a standalone task may leave Serves empty.
  const empty = kept ? [] : REQUIRED_HEADINGS[type].filter((name) => !sections[name] && !(name === 'Serves' && ancestors.length === 0));
  const body = wrapOriginalBody({ type, original, sections, passes });
  if (body.length > MAX_BODY) throw new Stop('the new body is longer than 65,536 characters', 'GitHub would refuse or cut it', 'shorten the texts, or pick the issue up by hand');
  if (!body.endsWith(original)) throw new Stop('the new body does not end with the original text', 'the wrapping would lose text', 'report this as a groundwork bug');
  return { body, missing: empty.length > 0 ? [`the text of ${listed(empty)}`] : check(body) };
}

async function plan(request, context) {
  const issue = await readIssue(context, request.number);
  const adoption = await loadAdoption(context.client, context.repo);
  assertEligible(issue, adoption, context);
  const chosen = await chooseType(issue, request, context);
  const chain = await findEpic(issue, adoption, context);
  if (!chosen.type) return { issue, change: chosen, missing: [`--type ${ISSUE_TYPES.join('|')}`], type: 'none yet', size: { text: 'none yet' } };
  const size = chooseSize(issue, chosen.type, request);
  const wrapped = wrap(issue, { type: chosen.type, chain, request }, context);
  const missing = [...(size.needed ? ['--size S or M'] : []), ...wrapped.missing];
  return { issue, change: chosen, size, body: wrapped.body, missing, type: `${chosen.type}, ${chosen.how}` };
}

function preview(planned, request) {
  const { body, missing, type, size } = planned;
  const lines = [`Preview of #${request.number}; nothing was written.`, `type: ${type}`, `size: ${size.text}`, `missing: ${missing.join('; ') || 'none'}`];
  if (body !== undefined) lines.push(`--- new body of #${request.number} ---`, body.replaceAll('\r\n', '\n'), `--- end of the new body of #${request.number} ---`);
  if (missing.length === 0) return [...lines, `Next: ${command(request)} --write --seen ${fingerprint(planned.issue)}`].join('\n');
  const asked = { ...request, sectionsFile: request.sectionsFile ?? (missing.some((part) => part.startsWith('the text of')) ? `pick-up-${request.number}.md` : undefined) };
  let options = [asked];
  if (size.needed) options = [{ ...asked, size: 'S' }, { ...asked, size: 'M' }];
  if (!planned.change.type) options = ISSUE_TYPES.map((name) => ({ ...asked, type: name, size: name === 'Epic' ? undefined : asked.size }));
  const next = options.length > 1 ? 'choose the command that fits the work and run it' : 'preview again';
  return [...lines, `Next: ${next}${asked.sectionsFile ? ', once the --sections file holds every listed text under its ## heading' : ''}:`, ...options.map(command)].join('\n');
}

async function write(planned, request, context) {
  const { client, repo } = context;
  const { number } = request;
  const { body, change, size, missing } = planned;
  if (missing.length > 0) throw new Stop(`#${number} still misses ${missing.join('; ')}`, 'a picked-up issue has to pass the format check', `preview again: ${command(request)}`);
  const labels = [size.label, change.label].filter(Boolean);
  const added = labels.map((label) => ` --add-label "${label}"`).join('');
  // GitHub has no conditional write for an issue, so an edit between this last read and the PATCH is still overwritten.
  const reads = [planned.issue, await readIssue(context, number)];
  if (reads.some((read) => fingerprint(read) !== request.seen)) throw new Stop(`#${number} changed since the preview`, 'the preview no longer shows what would be written', `preview again: ${command(request)}`);
  await client.request('PATCH', apiPath(ISSUE_PATH, { ...repo, number }), { body: { body, ...(change.field ? { type: change.field } : {}) } });
  try {
    const saved = await readIssue(context, number);
    if (saved.body !== body) {
      throw new Stop(`the body of #${number} reads back different from what was sent`, 'GitHub kept another text',
        'compare it with the original in the edit history of the issue on GitHub; no label was set');
    }
    if (change.field && saved.type?.name !== change.field) {
      throw new Stop(`the body of #${number} was written, but its type was not`, 'GitHub dropped the type without an error', `set it with ${editCommand(number, ` --type ${change.field}${added}`)}`);
    }
    if (labels.length > 0) await client.request('POST', apiPath(`${ISSUE_PATH}/labels`, { ...repo, number }), { body: { labels } });
  } catch (error) {
    if (error instanceof Stop) throw error;
    const left = labels.length > 0 ? `set the labels with ${editCommand(number, added)}` : 'read the issue on GitHub';
    throw new Stop(`the body of #${number} was written${change.field ? ' with its type' : ''}, but the rest failed`, error.message.split('\n')[0], left);
  }
  return [`Picked up #${number}: headings written around the original text${change.field ? `, type ${change.field} set` : ''}${labels.map((label) => `, label ${label} set`).join('')}.`,
    'The original text also stays in the edit history of the issue on GitHub.',
    change.type === 'Epic' ? 'An Epic needs an approved plan before its tasks can be claimed.' : `Claim it: ${context.claimCommand(number)}`].join('\n');
}

/** Previews the pick-up of a baselined issue; writes it only with `write` and the fingerprint of the preview. */
export async function pickUp(request, context) {
  try {
    const planned = await plan(request, context);
    const text = request.write ? await write(planned, request, context) : preview(planned, request);
    return { code: 0, text: printable(text) };
  } catch (error) {
    if (error instanceof Stop) return { code: 1, text: printable(error.message) };
    if (!(error instanceof IssueTypeError)) throw error;
    return { code: 1, text: printable(new Stop(error.message, 'a pick-up needs one known type', 'fix the type or its labels, then preview again').message) };
  }
}
