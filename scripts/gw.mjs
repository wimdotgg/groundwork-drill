import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ISSUE_TYPES, IssueTypeError, REQUIRED_HEADINGS, STANDALONE_TYPES, TITLE_TYPES, loadIssueFacts, normalizeIssueBody,
  parseConventionalTitle, resolveIssueType, validateIssueSyntax } from './lib/issue-model.mjs';
import { adoptionStateOf, baselineRefusal, loadAdoption } from './lib/adoption.mjs';
import { parseSections, templatePlaceholders } from './lib/markdown.mjs';
import { GitHubError, apiPath, createClient, currentRepo, repoFromEnv } from './lib/github.mjs';
import { loadConfig, repoRoot } from './lib/config.mjs';
import { unmetReadiness } from './agent/next.mjs';
import { pickUp } from './agent/pick-up.mjs';
import { collectStatus, formatStatus, outageOf, unreachableStatus } from './human/status.mjs';
import './agent/token.mjs';

const PICK_UP_USAGE = 'usage: gw.mjs pick-up --issue N [--type T] [--size S|M] [--sections FILE] [--write --seen FINGERPRINT]';
const USAGE = 'usage: gw.mjs start (--issue N [--type T] | --type T --size S|M --title TITLE --body-file PATH) | status [--json] | pick-up --issue N'
  + ' | install OWNER/REPO --clone DIR --issue N [--label NAME]... [--write] | on OWNER/REPO [--name KIT=NAME]... [--create-labels] | drill OWNER/REPO [--name KIT=NAME]...';
const STATUS_USAGE = 'usage: gw.mjs status [--json]';
const INSTALL_USAGE = 'usage: gw.mjs install OWNER/REPO --clone DIR --issue N [--label NAME]... [--write]';
const ON_USAGE = 'usage: gw.mjs on OWNER/REPO [--name KIT=NAME]... [--create-labels]';
const DRILL_USAGE = 'usage: gw.mjs drill OWNER/REPO [--name KIT=NAME]...';
const GITHUB_API = /^(https:\/\/api\.github\.com\/*)?$/;
const NOT_INSTALLED = /^token: \S+: no installation of this App /;
const PRIVATE_APPS = "\nToday's Apps are private to the organization that owns them, so they can only be installed on that account."
  + ' For another account the owner has to decide first how the Apps get there (#419).';
const CHECK_USAGE = 'usage: gw.mjs check-issue --issue N [--type T]';
const SETUP = 'see docs/setup.md';
const ISSUE_URL = /https:\/\/github\.com\/\S+\/issues\/(\d+)/;
const VAGUE_END = /\b(?:works|functions|behaves|looks|is)\s+(?:correctly|properly|as expected|fine|well|good|right)[.!]*\s*$/i;
const CONCRETE = /`[^`]+`|"[^"]+"|'[^']+'|\d|https?:\/\//;
const CRITERION = /^\s*[-*]\s+\[[ xX]\]\s+(AC\d+)(?!\w)\s*([\s\S]*)$/;
const MAX_VAGUE_WORDS = 8;

export const claimCommand = (number) => 'node scripts/agent/token.mjs exec -- node scripts/agent/claim.mjs '
  + `${number} --session SESSION_ID --agent MODEL/HARNESS`;
const firstLine = (text) => String(text ?? '').split(/\r?\n/).find((line) => line.trim() !== '') ?? '';
const setupHint = (reason) => (reason.startsWith('token: ') ? `; ${SETUP}` : '');

function refuse(context, message) {
  context.writeErr(`${message}\n`);
  return 1;
}

function redact(text, env) {
  let safe = String(text ?? '').replace(/gh[a-z]_[A-Za-z0-9_.-]+/g, '[redacted]').replace(/github_pat_[A-Za-z0-9_]+/g, '[redacted]');
  for (const token of [env.GH_TOKEN, env.GITHUB_TOKEN].filter(Boolean)) safe = safe.split(token).join('[redacted]');
  return safe;
}

function reuseErrors(values) {
  const errors = [];
  if (!/^[1-9]\d*$/.test(values.issue)) errors.push('--issue must be a plain positive integer');
  if (Object.keys(values).some((name) => !['issue', 'type'].includes(name))) errors.push('only --type may accompany --issue');
  if (values.type && !STANDALONE_TYPES.includes(values.type)) errors.push(`type must be one of ${STANDALONE_TYPES.join(', ')}`);
  return errors;
}

function titleError(type, title) {
  if (!title?.trim() || /[\r\n]/.test(title)) return 'title must be non-empty and single-line';
  const parsed = STANDALONE_TYPES.includes(type) ? parseConventionalTitle(title) : null;
  if (!parsed) return null;
  const expected = TITLE_TYPES[type];
  if (expected.types.includes(parsed.type) && (expected.scope === null || parsed.scope === expected.scope)) return null;
  const prefix = type === 'Spike' ? 'docs(spike)' : expected.types.join('|');
  return `title prefix must fit ${type}: expected ${prefix}:`;
}

function observableErrors(type, body) {
  if (!REQUIRED_HEADINGS[type]?.includes('Acceptance criteria')) return [];
  const content = parseSections(normalizeIssueBody(type, body)).byName['Acceptance criteria'] ?? '';
  return content.split(/\n(?=[ \t]*\n|[-*][ \t])/).flatMap((block) => {
    const match = CRITERION.exec(block);
    if (!match) return [];
    const [id, text] = [match[1], match[2].replace(/\s+/g, ' ').trim()];
    const placeholders = templatePlaceholders(text);
    const empty = text === '' || (placeholders.length === 1 && text === placeholders[0]);
    const vague = text.split(/\s+/).length <= MAX_VAGUE_WORDS && VAGUE_END.test(text) && !CONCRETE.test(text);
    if (!empty && !vague) return [];
    return [`${id} is not observable; rewrite it like "- [ ] ${id} The command exits 0 and prints the issue URL"`];
  });
}

function validationErrors(values, body) {
  const errors = [];
  if (!STANDALONE_TYPES.includes(values.type)) errors.push(`type must be one of ${STANDALONE_TYPES.join(', ')}`);
  if (!['S', 'M'].includes(values.size)) errors.push(values.size === 'L' ? 'size:L must be split first' : 'size must be S or M');
  const naming = titleError(values.type, values.title);
  if (naming) errors.push(naming);
  if (values['body-file'] === undefined) errors.push('--body-file is required');
  if (body !== null && STANDALONE_TYPES.includes(values.type)) errors.push(...validateIssueSyntax({ type: values.type, body }).errors, ...observableErrors(values.type, body));
  return errors;
}

export function processOptions({ root, env }) {
  const childEnv = { ...env };
  delete childEnv.GH_REPO;
  return { cwd: root, env: childEnv, shell: false, windowsHide: true };
}

function runProcess(args, context) {
  return new Promise((resolve) => {
    const child = spawn(context.command ?? process.execPath, args, processOptions(context));
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: 1, stdout, stderr: error.message }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function createReason(result, env) {
  if (result.code === 0) return 'no issue URL came back; check the issue list before running again because the issue may exist';
  const detail = firstLine(redact(result.stderr, env));
  return detail || `child exited ${result.code} without an error`;
}

export const checkIssue = (request) => refusalReason(request).catch((error) => {
  if (!(error instanceof IssueTypeError)) throw error;
  return `#${request.number}: ${error.message}`;
});

async function refusalReason({ client, repo, config, number, type, now = new Date() }) {
  const target = { ...repo, number };
  const issue = (await client.request('GET', apiPath('/repos/{owner}/{repo}/issues/{number}', target))).data;
  if (issue.pull_request) return `#${number} is a pull request; choose an issue instead`;
  const suffix = `/repos/${repo.owner}/${repo.repo}`.toLowerCase();
  if (!String(issue.repository_url ?? '').toLowerCase().endsWith(suffix)) return `#${number} is in another repository; choose an issue in ${repo.owner}/${repo.repo}`;
  const adoption = await loadAdoption(client, repo);
  // Ahead of the type, whose repair would edit an issue that has to stay untouched.
  if (adoptionStateOf(adoption, issue) === 'baselined') return baselineRefusal(number);
  const actual = resolveIssueType(issue, config);
  if (type && actual !== type) return `#${number} is ${actual ?? 'untyped'}, not ${type}; omit --type or choose another issue`;
  const facts = await loadIssueFacts(client, target, { config, adoption });
  const unmet = unmetReadiness(facts, { config, now });
  return unmet ? `#${number} is not ready (${unmet.code}): ${unmet.reason.replace(/\.$/, '')}; resolve it or choose another issue` : null;
}

/** Runs this script again with the bot token, which the reads and writes need. */
function runWithToken(argv, context, extraEnv) {
  const command = [process.execPath, path.join(context.root, 'scripts/gw.mjs'), ...argv];
  return context.runWrapped([path.join(context.root, 'scripts/agent/token.mjs'), 'exec', '--', ...command], extraEnv);
}

async function checkMain(values, context) {
  const number = Number(values.issue);
  const client = context.client ?? createClient({ env: context.env });
  const repo = context.repo ?? (context.env.GITHUB_REPOSITORY ? repoFromEnv(context.env) : await currentRepo(context.env));
  const config = context.config ?? await loadConfig({ root: context.root });
  const reason = await checkIssue({ client, repo, config, number, type: values.type, now: context.now });
  if (reason) return refuse(context, reason);
  context.writeOut(`${claimCommand(number)}\n`);
  return 0;
}

async function startReuse(values, context) {
  const result = await runWithToken(['check-issue', '--issue', values.issue, ...(values.type ? ['--type', values.type] : [])], context);
  if (result.code === 0) {
    context.writeOut(result.stdout);
    return 0;
  }
  const reason = firstLine(redact(result.stderr, context.env)) || `check-issue exited ${result.code}`;
  return refuse(context, `${reason}${setupHint(reason)}`);
}

async function startCreate(values, context) {
  let body = null;
  const errors = [];
  try {
    if (values['body-file'] !== undefined) body = await readFile(values['body-file'], 'utf8');
  } catch (error) {
    errors.push(`cannot read body file ${values['body-file']}: ${error.code ?? error.message}`);
  }
  if (body?.startsWith('\uFEFF')) errors.push('body file starts with a byte order mark; save it as UTF-8 without BOM');
  else errors.push(...validationErrors(values, body));
  if (errors.length > 0) return refuse(context, [...new Set(errors)].join('\n'));
  const bodyPath = path.resolve(values['body-file']);
  const args = [path.join(context.root, 'scripts/agent/token.mjs'), 'exec', '--', 'gh', 'issue', 'create',
    '--title', values.title, '--type', values.type, '--label', `size:${values.size}`, '--body-file', bodyPath];
  const result = await context.runWrapped(args);
  const match = ISSUE_URL.exec(result.stdout);
  if (result.code === 0 && match) {
    context.writeOut(`created #${match[1]} ${match[0]}\n${claimCommand(match[1])}\n`);
    return 0;
  }
  const draft = ['validated draft:', `type: ${values.type}`, `size: ${values.size}`, `title: ${values.title}`, `body file: ${bodyPath}`,
    '--- body ---', body, '--- end body ---', ''].join('\n');
  context.writeErr(redact(draft, context.env));
  const reason = createReason(result, context.env);
  const recovery = match ? `; issue #${match[1]} exists; continue with node scripts/gw.mjs start --issue ${match[1]}` : '';
  const warning = result.code !== 0 && !match && !reason.startsWith('token: ') ? '; check the issue list before running again' : '';
  return refuse(context, `create failed: ${reason}${warning}${recovery}${setupHint(reason)}`);
}

async function start(argv, context) {
  let values;
  try {
    const names = ['type', 'size', 'title', 'body-file', 'issue'];
    const options = Object.fromEntries(names.map((name) => [name, { type: 'string' }]));
    values = parseArgs({ args: argv.slice(1), strict: true, allowPositionals: false, options }).values;
  } catch (error) {
    return refuse(context, `${firstLine(error.message)} ${USAGE}`);
  }
  if (values.issue === undefined) {
    if (argv[0] === 'check-issue') return refuse(context, CHECK_USAGE);
    return startCreate(values, context);
  }
  const errors = reuseErrors(values);
  if (errors.length > 0) return refuse(context, errors.join('\n'));
  return argv[0] === 'check-issue' ? checkMain(values, context) : startReuse(values, context);
}

async function localBranches(context) {
  const args = ['for-each-ref', '--format=%(refname:lstrip=2) %(committerdate:iso-strict)', 'refs/heads/issue/'];
  const result = await runProcess(args, { ...context, command: 'git' });
  if (result.code !== 0) throw new Error(`cannot list the local issue branches: ${firstLine(result.stderr)}`);
  return result.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.split(' ')).map(([name, committedAt]) => ({ name, committedAt }));
}

async function readStatus(context, local) {
  try {
    const client = context.client ?? createClient({ env: context.env });
    const repoRef = context.repo ?? await currentRepo(context.env);
    const config = context.config ?? await loadConfig({ root: context.root });
    return await collectStatus({ client, repoRef, config, root: context.root, ...local });
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    return unreachableStatus({ reason: error.message, ...local });
  }
}

async function status(argv, context) {
  if (argv.slice(1).some((arg) => arg !== '--json')) return refuse(context, STATUS_USAGE);
  const local = { now: context.now ?? new Date(), listLocalBranches: context.listLocalBranches ?? (() => localBranches(context)) };
  const print = (report) => {
    context.writeOut(`${redact(formatStatus(report, { json: argv.includes('--json') }), context.env)}\n`);
    return outageOf(report) ? 1 : 0;
  };
  if (context.env.GH_TOKEN) return print(await readStatus(context, local));
  const result = await runWithToken(argv, context);
  if (result.stdout.trim() !== '') {
    context.writeOut(redact(result.stdout, context.env));
    return result.code;
  }
  const reason = firstLine(redact(result.stderr, context.env)) || `status exited ${result.code} without output`;
  return print(await unreachableStatus({ reason: `${reason}${setupHint(reason)}`, ...local }));
}

async function pickUpMain(argv, context) {
  let values;
  try {
    const options = Object.fromEntries(['issue', 'type', 'size', 'sections', 'seen'].map((name) => [name, { type: 'string' }]));
    values = parseArgs({ args: argv.slice(1), strict: true, allowPositionals: false, options: { ...options, write: { type: 'boolean' } } }).values;
  } catch (error) {
    return refuse(context, `${firstLine(error.message)} ${PICK_UP_USAGE}`);
  }
  const errors = [
    !/^[1-9]\d*$/.test(values.issue ?? '') && '--issue must be a plain positive integer',
    values.type && !ISSUE_TYPES.includes(values.type) && `type must be one of ${ISSUE_TYPES.join(', ')}`,
    values.size && !['S', 'M'].includes(values.size) && 'size must be S or M',
    values.write && !values.seen && '--write needs --seen with the fingerprint of the preview',
  ].filter(Boolean);
  if (errors.length > 0) return refuse(context, [...errors, PICK_UP_USAGE].join('\n'));
  if (!context.env.GH_TOKEN) {
    // The wrapped run starts in the repository root, so a relative file is resolved here.
    const forwarded = values.sections ? [...argv, '--sections', path.resolve(values.sections)] : argv;
    const result = await runWithToken(forwarded, context);
    context.writeOut(redact(result.stdout, context.env));
    const reason = redact(result.stderr, context.env);
    context.writeErr(setupHint(reason) ? `${firstLine(reason)}${setupHint(reason)}\n` : reason);
    return result.code;
  }
  const sectionsText = values.sections ? await readFile(values.sections, 'utf8') : undefined;
  const request = { ...values, number: Number(values.issue), sectionsFile: values.sections, sectionsText };
  const client = context.client ?? createClient({ env: context.env });
  const repo = context.repo ?? await currentRepo(context.env);
  const config = context.config ?? await loadConfig({ root: context.root });
  const { code, text } = await pickUp(request, { client, repo, config, checkBody: observableErrors, claimCommand });
  (code === 0 ? context.writeOut : context.writeErr)(`${redact(text, context.env)}\n`);
  return code;
}

function installRequest(argv) {
  const options = { clone: { type: 'string' }, issue: { type: 'string' }, label: { type: 'string', multiple: true, default: [] },
    write: { type: 'boolean', default: false } };
  try {
    const { values: { clone, issue, label, write }, positionals } = parseArgs({ args: argv.slice(1), strict: true, allowPositionals: true, options });
    if (positionals.length !== 1 || !clone || !/^[1-9]\d*$/.test(issue)) return null;
    // The wrapped run starts in the checkout, where a relative path would mean another folder.
    return { target: positionals[0], clone: path.resolve(clone), issue: Number(issue), labels: label, write };
  } catch {
    return null;
  }
}

/**
 * Runs a command of the groundwork checkout on another repository: through the wrapper until the token fits, then for real.
 * `tokenFor` names the repository whose own installation has to give the token; without it any token of the agent App will do.
 */
async function runForTarget({ args, tokenFor, load, explain = () => '' }, context) {
  // The token goes wherever this variable points, in this run and in the wrapper's.
  if (tokenFor && !GITHUB_API.test(context.env.GITHUB_API_URL ?? '')) return refuse(context, `${args[0]} refused\nGITHUB_API_URL points elsewhere than GitHub; unset it, then rerun`);
  // The wrapper takes the repository from this variable.
  const hasToken = context.env.GH_TOKEN && (!tokenFor || context.env.GITHUB_REPOSITORY === tokenFor);
  if (!hasToken) {
    const result = await runWithToken(args, context, tokenFor ? { GITHUB_REPOSITORY: tokenFor } : {});
    context.writeOut(redact(result.stdout, context.env));
    // A drill that is not passed yet is an answer; any other command that fails owes a reason.
    if (args[0] === 'drill' && result.code === 1 && result.stdout && !result.stderr) return 1;
    const failure = redact(result.stderr, context.env).trimEnd() || `${args[0]} exited ${result.code} without a reason; run the same command again`;
    return result.code === 0 ? 0 : refuse(context, `${failure}${setupHint(failure)}${explain(failure)}`);
  }
  const { run, refusalText } = await load();
  try {
    const { text, isDone } = await run({ client: context.client ?? createClient({ env: context.env, token: context.env.GH_TOKEN }), root: context.root, now: context.now });
    context.writeOut(redact(text, context.env));
    return isDone === false ? 1 : 0;
  } catch (error) {
    return refuse(context, redact(refusalText(error), context.env));
  }
}

async function install(argv, context) {
  // The installer does not ship to projects, so it cannot be a static import.
  const installer = path.join(context.root, 'scripts/groundwork/install-preview.mjs');
  if (!existsSync(installer)) return refuse(context, 'install runs from a groundwork checkout at a release tag, not from a project; run it there');
  const request = installRequest(argv);
  if (!request) return refuse(context, INSTALL_USAGE);
  const { write, ...options } = request;
  const { target, clone, issue, labels } = options;
  const args = ['install', target, '--clone', clone, '--issue', String(issue), ...labels.map((label) => `--label=${label}`), ...(write ? ['--write'] : [])];
  const load = async () => {
    const { previewInstall, refusalText } = await import(pathToFileURL(installer).href);
    const start = write ? (await import(new URL('install-write.mjs', pathToFileURL(installer)).href)).writeInstall : previewInstall;
    return { run: (deps) => start(options, deps), refusalText };
  };
  return runForTarget({ args, tokenFor: write ? target : null, load }, context);
}

function onRequest(argv) {
  const options = { name: { type: 'string', multiple: true, default: [] }, 'create-labels': { type: 'boolean', default: false } };
  try {
    const { values, positionals } = parseArgs({ args: argv.slice(1), strict: true, allowPositionals: true, options });
    return positionals.length === 1 ? { target: positionals[0], names: values.name, createLabels: values['create-labels'] } : null;
  } catch {
    return null;
  }
}

/** Runs `start` of a module that does not ship to projects, on the project that `request` names. */
async function runFromCheckout({ command, file, start, usage, request, flags = [] }, context) {
  const module = path.join(context.root, 'scripts/groundwork', file);
  if (!existsSync(module)) return refuse(context, `${command} runs from a groundwork checkout, not from a project; run it there`);
  if (!request) return refuse(context, usage);
  const args = [command, request.target, ...flags];
  const load = async () => {
    const { [start]: run, refusalText } = await import(pathToFileURL(module).href);
    return { run: (deps) => run(request, deps), refusalText };
  };
  return runForTarget({ args, tokenFor: request.target, load, explain: (failure) => (NOT_INSTALLED.test(failure) ? PRIVATE_APPS : '') }, context);
}

function turnOn(argv, context) {
  const request = onRequest(argv);
  const flags = [...(request?.names ?? []).map((name) => `--name=${name}`), ...(request?.createLabels ? ['--create-labels'] : [])];
  return runFromCheckout({ command: 'on', file: 'on.mjs', start: 'planOn', usage: ON_USAGE, request, flags }, context);
}

function drill(argv, context) {
  // The drill has to resolve the names that `on` got; it creates no labels.
  const request = onRequest(argv);
  const flags = (request?.names ?? []).map((name) => `--name=${name}`);
  return runFromCheckout({ command: 'drill', file: 'drill-merges.mjs', start: 'drill', usage: DRILL_USAGE, request: request?.createLabels ? null : request, flags }, context);
}

export async function main(options) {
  const { argv, env = process.env, root = repoRoot(import.meta.url) } = options;
  const context = { ...options, env, root, runWrapped: options.runWrapped ?? ((args, extraEnv) => runProcess(args, { env: { ...env, ...extraEnv }, root })),
    writeOut: options.stdout ?? ((text) => process.stdout.write(text)), writeErr: options.stderr ?? ((text) => process.stderr.write(text)) };
  if (['start', 'check-issue'].includes(argv[0])) return start(argv, context);
  if (argv[0] === 'status') return status(argv, context);
  if (argv[0] === 'pick-up') return pickUpMain(argv, context);
  if (argv[0] === 'install') return install(argv, context);
  if (argv[0] === 'on') return turnOn(argv, context);
  if (argv[0] === 'drill') return drill(argv, context);
  return refuse(context, USAGE);
}

if (import.meta.main) {
  try {
    process.exitCode = await main({ argv: process.argv.slice(2) });
  } catch (error) {
    console.error(firstLine(error instanceof Error ? error.message : error));
    process.exitCode = 1;
  }
}
