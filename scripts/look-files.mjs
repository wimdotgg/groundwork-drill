import { existsSync, readFileSync } from 'node:fs';
import { readField, readText } from './look-read.mjs';
import { notRead, quote } from './look-report.mjs';

const EMPTY_STATUS = 409;
const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
// Only words that need no context. A deploy by any other tool needs access, which is reported as unreadable.
const DEPLOY = new RegExp(['deploy|(?<!dotnet\\s)publish(?!-unit-test-result)|wrangler|vercel|netlify|gh-pages|flyctl|build-push',
  '\\b(?:rsync|(?<!\\.)ssh(?!:\\/\\/|-(?:agent|key|private))|scp)\\b'].join('|'), 'i');
const ENVIRONMENT = /(?<![\w-])environment["']?\s*:/;
const DIRECT_RELEASE = new RegExp(['semantic-release|standard-version|goreleaser|release-action|gh-release|create-?release\\b|\\bgh\\s+release\\s+create\\b',
  'twine\\s+upload|github-(?:tag|push)-action|git-auto-commit|automatic-releases|add-and-commit|\\brelease-it\\b|\\blerna\\s+(?:version|publish)\\b',
  '\\bgh\\s+api\\b[^\\n]{0,1000}/releases(?![/\\w])|\\bgit\\b(?:(?!\\bfetch\\b)[^\\n;&|]){0,1000}\\s(?:push|tag(?!\\s+(?:-l|--list)\\b))\\b'].join('|'), 'i');
// What a real deploy needs: a secret, write access or a runner of its own.
const DEPLOY_ACCESS = new RegExp(['\\$\\{\\{[^}]{0,1000}\\bsecrets\\b(?!\\s*\\.\\s*GITHUB_TOKEN\\b)', '\\bsecrets["\']?\\s*:\\s*["\']?inherit\\b',
  '\\b(?:permissions|id-token|packages|pages|deployments)["\']?\\s*:\\s*["\']?write\\b|\\bself-hosted\\b',
  '\\bruns-on["\']?\\s*:[\\s"\'[-]*(?!ubuntu|windows|macos)\\w'].join('|'), 'i');
// Without a top-level permissions key the default token gets what the repository grants, which may include writing.
const DEFAULT_TOKEN = /\b(?:secrets\.GITHUB_TOKEN|github\.token)\b/i;
const NAMED_RUN = /\bgh\s+workflow\s+run\s+["']?([\w.-]+\.ya?ml)(?![\w.-])/gi;
const DISPATCH = /\bgh\b[\s\S]{0,100}?\bworkflow\s+run\b|\/dispatches\b|(?:repository|workflow)-dispatch|create\w*Dispatch/i;
// Events that a push or a merge sets off in turn.
const AFTER_PUSH = /\b(?:workflow_run|page_build|status|check_suite|check_run|deployment(?:_status)?|merge_group)\b/;
const PERMISSIONS = /^["']?permissions["']?\s*:/m;
const DEPLOYMENT_OFF = /(^[ \t]*|[{,][ \t]*)(["']?)deployment\2[ \t]*:[ \t]*(["']?)false\3(?=[ \t]*(?:$|[,}]))/gm;
// An alias, a merge key or an escape can spell anything, so none of them proves that there is no push.
const OPAQUE = /(?:^|[:[{,-])\s*\*[\w-]|<<|\\/;
// Every line that a job of Gate has. Its environment holds the keeper key, no deployment. A job with any other line is judged.
const GATE_RUN = /^\s*(?:- )?run: node scripts\/gate\/(?:(?:main|post|sweep)\.mjs(?: (?:plan|judge|post))?|sweep\.mjs drift|lanes\.mjs (?:choose|act))$/;
const GATE_LINE = new RegExp(`^\\s*(?:- )?(?:${[
  'uses: actions/(?:checkout|setup-node|create-github-app-token)@[\\da-f]{40}', 'ref: \\$\\{\\{ github\\.event\\.repository\\.default_branch \\}\\}',
  'runs-on: ubuntu-latest', 'concurrency:', 'group: gate-sweep-act', 'cancel-in-progress: false', '(?:steps|with|env|permissions|outputs):', '(?:actions|checks|contents|issues|pull-requests): read', '(?:permission-(?:contents|issues)|issues): write', 'permission-(?:actions|contents|issues): read', 'steps: \\$\\{\\{ steps\\.choose\\.outputs\\.steps \\}\\}',
  '(?:name|id|needs|if|timeout-minutes|environment|verdict|persist-credentials|node-version|package-manager-cache|client-id|private-key): .*',
  '(?:permission-checks|permission-pull-requests|GITHUB_TOKEN|GATE_MODE|HEAD_SHA|KEEPER_TOKEN|VERDICT|STEPS|GATE_SWEEP_LANES): .*', '(?:always|contains)\\(.*',
].join('|')})$`);
// Any other key at the top, such as env or defaults, changes what a job does.
const GATE_TOP = /^(?:\s|$|(?:name|on|permissions|concurrency|jobs):)/;
const INSTALLED = '.github/groundwork/config.json';
// The release lane is one long script, so a target's file is ours only when its whole text equals the kit's copy beside this code.
const KIT_LANE = new URL('../.github/workflows/release-sweep.yml', import.meta.url);
const KIT_LANE_TEXT = existsSync(KIT_LANE) ? readFileSync(KIT_LANE, 'utf8').replace(/\r\n?/g, '\n') : undefined;
const TAG_ONLY_LINE = /^\s*(?:-\s|(?:tags|tags-ignore|paths|paths-ignore)\s*:)/;
// Only these end the `on:` block: any other unindented line may continue a quoted or flow value.
const NEXT_TOP_LEVEL_KEY = /^(?:name|run-name|permissions|env|defaults|concurrency|jobs)\s*:/;

const finding = (blocks, what, { why, next }) => ({ blocks, what, why, by: 'owner', next });
const deployFinding = (path, branch) => finding(true, `deploy workflow ${quote(path)} runs on a push to ${quote(branch)}`,
  { why: 'branch code can deploy before the fixed release gate', next: 'start it from a published release instead, then rerun Look' });
const releaseFinding = (what) => finding(true, what,
  { why: 'releases must go through a checked pull request flow', next: 'replace the direct-push or tag-only path with a checked PR flow, then rerun Look' });
const hidden = (field, reason, next) => ({ field, reason, by: 'owner', next });
const indent = (line) => line.length - line.trimStart().length;

// A `#` after a space starts a comment unless a quoted string holds it, so the line is read from its start, string by string.
const withoutComment = (line) => line.replace(/^((?:[^'"#]|'[^']*'|"(?:\\.|[^"\\])*"|(?<=\S)#)*)(?<!\S)#.*/, '$1');

function cannotMatch(pattern, branch) {
  // `!` negates or starts a tag such as `!!str`, and no branch has a space: neither proves anything.
  if (/[!\s]/.test(pattern)) return false;
  const fixed = /^[^*?+[\\]*/.exec(pattern)[0];
  if (fixed === pattern) return pattern !== branch;
  // `?` and `+` make the character before them optional or repeated.
  return !branch.startsWith(/[?+]/.test(pattern[fixed.length]) ? fixed.slice(0, -1) : fixed);
}

// undefined: no branch filter. Empty: one that cannot be read, which proves nothing.
function branchItems(section) {
  const at = section.findIndex((line) => /^\s*branches\s*:/.test(line));
  if (at === -1) return undefined;
  const flow = /:\s*\[([^[\]]*)\]\s*$/.exec(section[at]);
  if (flow) return flow[1].split(',').map((item) => item.trim()).filter(Boolean);
  if (!/:\s*$/.test(section[at])) return [];
  const rest = section.slice(at + 1);
  const end = rest.findIndex((line) => !/^\s*-\s+\S+\s*$/.test(line));
  if (end !== -1 && !/^\s*[\w-]+\s*:/.test(rest[end])) return [];
  return rest.slice(0, end === -1 ? rest.length : end).map((line) => line.replace(/^\s*-\s+/, '').trim());
}

/** True only when a plain block-style push section proves that the branch is filtered out. */
function pushExcluded(block, branch) {
  const at = block.findIndex((line) => /^\s+push\s*:\s*$/.test(line));
  if (at === -1 || indent(block[at]) !== indent(block[1]) || block.join('').includes('{')) return false;
  const rest = block.slice(at + 1);
  const end = rest.findIndex((line) => indent(line) <= indent(block[at]));
  const section = end === -1 ? rest : rest.slice(0, end);
  const branches = branchItems(section);
  if (!branches) return section.some((line) => /^\s*tags\s*:/.test(line)) && section.every((line) => TAG_ONLY_LINE.test(line));
  return branches.length > 0 && branches.every((item) => cannotMatch(item, branch));
}

// The event keys of a plain block mapping. Any other form gives the whole text, free text included.
function eventText(block) {
  const [on, ...body] = block;
  const depth = body.length ? indent(body[0]) : 0;
  const keys = body.filter((line) => indent(line) === depth);
  const plain = /^on\s*:\s*$/.test(on) && depth > 0 && !block.join('').includes('\t')
    && body.every((line) => indent(line) >= depth) && keys.every((line) => /^\s*[\w-]+\s*:(?:\s|$)/.test(line));
  return plain ? keys.map((line) => line.split(':')[0]).join('\n') : block.join('\n');
}

function triggersFor(lines, branch) {
  const plain = lines.map((line) => line.replace(/["'\uFEFF]/g, '')).filter((line) => line.trim());
  const start = plain.findIndex((line) => /^on\s*:/.test(line));
  const end = plain.findIndex((line, at) => at > start && NEXT_TOP_LEVEL_KEY.test(line));
  const block = start === -1 ? [] : plain.slice(start, end === -1 ? undefined : end);
  const text = block.join('\n');
  const word = /\bpush\b/.test(text);
  const opaque = OPAQUE.test(text) || text.replace(/[^[{]/g, '').length !== text.replace(/[^\]}]/g, '').length;
  const push = opaque || !text.replace(/^on\s*:/, '').trim() || (word && !pushExcluded(block, branch));
  const afterPush = AFTER_PUSH.test(eventText(block)) || (/\bpull_request(?:_target)?\b/.test(text) && /\bclosed\b/.test(text));
  return { push, afterPush, dispatchable: /\b(?:workflow|repository)_dispatch\b/.test(text), hasTags: word && /\btags\s*:/.test(text) };
}

const isGateJob = ([header, ...job]) => /^\s*[\w-]+:$/.test(header) && job.some((line) => GATE_RUN.test(line))
  && job.every((line) => !line || GATE_RUN.test(line) || GATE_LINE.test(line));

/** The lines without the jobs that only run Gate; a job is told by its lines, not by the name of the file. */
function withoutGateJobs(raw) {
  const lines = raw.map((line) => line.trimEnd());
  const start = lines.indexOf('jobs:') + 1;
  const depth = indent(lines.slice(start).find((line) => line.trim()) ?? '');
  if (start === 0 || depth === 0 || !lines.every((line) => GATE_TOP.test(line))) return raw;
  const jobs = [];
  for (const line of lines.slice(start)) {
    if (jobs.length === 0 || (line.trim() && indent(line) <= depth)) jobs.push([]);
    jobs.at(-1).push(line);
  }
  return [...lines.slice(0, start), ...jobs.filter((job) => !isGateJob(job)).flat()];
}

function analyze(text, { path, branch, isInstalled }) {
  const lines = text.split(/\r\n?|\n/).map(withoutComment);
  const judged = isInstalled ? withoutGateJobs(lines) : lines;
  const body = isInstalled && text.replace(/\r\n?/g, '\n') === KIT_LANE_TEXT ? '' : judged.join('\n');
  const jobs = body.slice(Math.max(body.search(/^["']?jobs["']?\s*:/m), 0));
  const releasePlease = /uses["']?\s*:[^\n]*release-please/i.test(jobs);
  const writesContents = /\bcontents["']?\s*:\s*["']?write\b/i.test(body);
  // release-please needs to write contents; in any other workflow that right could publish a release.
  const access = DEPLOY_ACCESS.test(body) || (!releasePlease && writesContents)
    || (!PERMISSIONS.test(body) && DEFAULT_TOKEN.test(body));
  // The kit's own files set these: an `on:` block may name a `deploy` workflow, and release-please sits in an environment.
  const hint = `${path}\n${/^["']?name["']?\s*:.*(?:\n[ \t].*)*/m.exec(body)?.[0]}\n${jobs.replace(DEPLOYMENT_OFF, '$1')}`;
  const word = DEPLOY.test(hint);
  const environment = ENVIRONMENT.test(jobs);
  // A word proves neither way where the file limits the token and shows no access to deploy with.
  const unproven = word && !environment && !access && !writesContents && PERMISSIONS.test(body);
  return {
    ...triggersFor(lines, branch),
    runsGate: judged.length < lines.length,
    deploy: (environment && !releasePlease) || (word && !unproven),
    unproven,
    access,
    // Any dispatch that is left once the named runs are taken out may start every workflow.
    named: [...jobs.matchAll(NAMED_RUN)].map((match) => `.github/workflows/${match[1]}`),
    dispatches: DISPATCH.test(jobs.replace(NAMED_RUN, '')),
    releasePlease,
    directRelease: DIRECT_RELEASE.test(body),
    uses: [...body.matchAll(/(?<![\w-])uses["']?\s*:\s*["']?([^\s'",}]+)/g)].map((match) => match[1]),
  };
}

async function readWorkflows({ read, target, branch }, entries, out) {
  const records = new Map();
  // Elsewhere scripts/gate/ would be the project's own code.
  const isInstalled = entries.some((entry) => entry.path === INSTALLED && entry.type === 'blob');
  for (const { path } of entries.filter((entry) => WORKFLOW_PATH.test(entry.path))) {
    const field = `workflow content ${quote(path)}`;
    const content = await readField(field, readText(read, { target, path, branch }));
    const next = `open https://github.com/${target}/actions and verify ${quote(path)}, then rerun Look`;
    if (content.denied) out.unreadable.push(notRead(field, content, next));
    else records.set(path, { path, ...analyze(content.data, { path, branch, isInstalled }) });
  }
  return records;
}

// `path` is the workflow to follow; `unread` marks code of the call that Look never sees.
function resolveCall(value, { target, branch }) {
  const [source, ref = branch] = value.split('@');
  const own = ['./', `${target}/`].find((prefix) => source.toLowerCase().startsWith(prefix.toLowerCase()));
  const path = source.slice(own?.length ?? 0);
  if (own && WORKFLOW_PATH.test(path)) return { path, unread: ref !== branch };
  return { unread: Boolean(own) || /^[.*&>|]|\.github\/workflows\//i.test(value) };
}

function follow(record, { context, records, found, out }) {
  const calls = record.uses.map((value) => resolveCall(value, context));
  for (const path of [...record.named, ...calls.map((call) => call.path)]) if (path) found.add(path);
  // A dispatch whose file name cannot be read may start any workflow that accepts one.
  if (record.dispatches) for (const { path, dispatchable } of records.values()) if (dispatchable) found.add(path);
  if (!calls.some((call) => call.unread)) return;
  const next = `read what ${quote(record.path)} calls, check that it neither deploys nor releases, then rerun Look`;
  out.unreadable.push(hidden(`called code of workflow ${quote(record.path)}`, 'Look does not read local actions or workflows of another ref', next));
}

// Every workflow that a push can start is named by at least one of these.
function startedFindings(record, branch) {
  const { path, deploy } = record;
  const found = deploy ? [deployFinding(path, branch)] : [finding(false, `push workflow ${quote(path)} does not look like a deploy`,
    { why: 'a push to the default branch can start it', next: 'review what it does before the first merge' })];
  if (!deploy && record.releasePlease) found.push(finding(false, `release-please workflow ${quote(path)} is compatible`,
    { why: 'it uses the checked pull request release flow', next: 'leave its release and tag steps as they are' }));
  if (record.directRelease) found.push(releaseFinding(`direct-push release workflow ${quote(path)}`));
  return found;
}

function startedBy(seeds, walk) {
  const found = new Set(seeds.map(({ path }) => path));
  // A set also visits what is added while it is walked, which follows calls of calls.
  for (const path of found) if (walk.records.has(path)) follow(walk.records.get(path), { ...walk, found });
  return found;
}

function judgeWorkflows(context, records, out) {
  const all = [...records.values()];
  const reached = startedBy(all.filter((record) => record.push || record.afterPush), { context, records, out });
  const tagged = startedBy(all.filter((record) => !record.push && record.hasTags), { context, records, out });
  for (const record of all) {
    const { path, deploy, directRelease } = record;
    if (reached.has(path)) out.findings.push(...startedFindings(record, context.branch));
    if (tagged.has(path) && (deploy || directRelease)) out.findings.push(releaseFinding(`tag-only release workflow ${quote(path)}`));
    if (record.runsGate && (reached.has(path) || tagged.has(path))) out.unreadable.push(hidden(`code that workflow ${quote(path)} runs`,
      'it runs scripts/gate/, and Look reads no scripts', 'check once that scripts/gate/ is the folder that groundwork installed; Look keeps this line'));
    if (deploy || !(record.access || record.unproven) || !(reached.has(path) || tagged.has(path))) continue;
    const doubt = record.unproven ? 'a word in it names a deploy, but the file shows no access to make one'
      : 'it has secrets, write access or its own runner';
    const check = record.releasePlease ? 'does not deploy, and releases only through a checked pull request' : 'neither deploys nor releases';
    out.unreadable.push(hidden(`deployment by workflow ${quote(path)}`, `Look cannot tell whether it deploys: ${doubt}`,
      `check by hand that ${quote(path)} ${check}; Look keeps this line`));
  }
  // Both walks may pass the same workflow.
  out.unreadable = [...new Map(out.unreadable.map((entry) => [entry.field, entry])).values()];
}

/** Names every workflow that a push to the default branch can start, and what in it cannot be read. */
export async function inspectFiles({ read, target, repo }) {
  const out = { findings: [], unreadable: [], sections: [] };
  const branch = repo.default_branch;
  const path = `/repos/${target}/git/trees/${encodeURIComponent(branch)}`;
  const tree = await readField('workflow files', read.get(path, { query: { recursive: 1 }, deniedStatuses: [EMPTY_STATUS] }));
  // The rules part reports an empty repository.
  if (tree.status === EMPTY_STATUS) return out;
  const entries = !tree.data?.truncated && Array.isArray(tree.data?.tree) ? tree.data.tree : undefined;
  if (!entries) {
    const next = 'verify the files under .github/workflows on GitHub, then rerun Look';
    out.unreadable.push(tree.denied ? notRead('workflow files', tree, next) : hidden('workflow files', 'the file listing is incomplete', next));
  }
  // `has_pages` does not say whether the site is built from a branch or by a workflow.
  if (repo.has_pages !== false) {
    const next = `open https://github.com/${target}/settings/pages and check the source`;
    out.unreadable.push(hidden('GitHub Pages', 'Look cannot tell whether a push to the default branch publishes the site', next));
  }
  const context = { read, target, branch };
  const records = await readWorkflows(context, entries ?? [], out);
  judgeWorkflows(context, records, out);
  return out;
}
