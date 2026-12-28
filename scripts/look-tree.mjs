import { apiPath } from './lib/github.mjs';
import { inOrder, readField, readText } from './look-read.mjs';
import { compare, decisionRow, notRead, quote } from './look-report.mjs';

const EMPTY_STATUS = 409;
const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const RELEASE_CONFIG = /^(?!(?:.*\/)?(?:docs|node_modules)\/)(?:.*\/)?(?:(?:\.releaserc|\.versionrc|\.release-it)(?:\.|$)|release\.config\.)/i;
const ASSET = /^(?:(?:\.github|docs)\/)?codeowners$|^\.github\/dependabot\.ya?ml$|(?:^|\/)(?:issue|pull_request)_template(?:[/.]|$)/i;
// Paths of the control repository that never reach a project under their own name.
const CONTROL_ONLY = [/^(?:admin-ops|scripts\/groundwork|scripts\/owner|\.claude\/skills\/groundwork-setup|docs)\//,
  /^\.github\/workflows\/(?:reusable-[^/]+\.yml|admin-run\.yml)$/];
// What setup writes from a stub, and what it generates (spec 13.1). Mirrors bootstrap-tree.mjs, which does not ship to projects.
const STUB_FOLDER = /^scripts\/groundwork\/stubs\/(?=verify|README\.md$|docs\/|deploy\/)/;
const GENERATED = ['.github/groundwork/kit-version.txt', '.release-please-manifest.json', 'version.txt', 'CHANGELOG.md'];
const DIRECT_TOOL = /semantic-release|standard-version|commit-and-tag-version|(?<![\w-])release-it(?![\w-])/i;
const DEPENDENCY_KEYS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const NPM_DEFAULT = /no test specified/;
// A script that only calls scripts/verify proves nothing beyond that file, which is judged itself.
const VERIFY_CALL = /^\s*(?:(?:sh|bash)\s+)?(?:\.[/\\])?scripts[/\\]verify(?:\.cmd)?\s*$/;
// Comments, and a script of nothing but commands that run no test.
const COMMENT = /(^|\s)#.*$/gm;
const IDLE = /^(?:(?:(?:echo\b|set -)[^&|;\r\n]*|(?:true|:|exit(?:[ \t]+\d+)?)[ \t]*)(?:&&|;|[\r\n]|$)\s*)*$/;
const NPM_VERIFY = /^\s*(?:npm\s+run|(?:pnpm|yarn)(?:\s+run)?)\s+verify\s*$/;
const STUB_MARKER = 'GROUNDWORK_STUB';

const finding = (blocks, what, { why, by = 'owner', next }) => ({ blocks, what, why, by, next });
const releaseFinding = (what) => finding(true, what,
  { why: 'releases must go through a checked pull request flow', next: 'replace the direct-push path with a checked PR flow, then rerun Look' });
const isEntry = (entry) => [entry?.path, entry?.type, entry?.sha].every((value) => typeof value === 'string');
const entriesOf = ({ data }) => data?.truncated === false && Array.isArray(data.tree) && data.tree.every(isEntry) ? data.tree : null;
const missing = (field, answer, next) => answer.denied ? notRead(field, answer, next) : { field, reason: 'truncated or incomplete answer', by: 'owner', next };
// No rows at all (null) means the files could not be compared.
const partResult = ({ findings = [], unreadable = [], rows = null }) =>
  ({ findings, unreadable, sections: [], decisions: { rows: rows ?? [], complete: rows !== null } });

const codeProof = (text) => IDLE.test(text.replace(COMMENT, '$1').trim()) ? 'none' : 'real';
const judgeVerify = (text) => ({ proof: text.includes(STUB_MARKER) ? 'stub' : codeProof(text) });

const provesScript = (script) => typeof script === 'string' && codeProof(script) === 'real'
  && [NPM_DEFAULT, VERIFY_CALL, NPM_VERIFY].every((pattern) => !pattern.test(script));
const toolFinding = (uses) => uses.some((use) => DIRECT_TOOL.test(use)) ? releaseFinding('direct-push release tool in "package.json"') : undefined;
// Where a tool is installed, run or configured; a mention in the description is none of these.
const toolUses = (manifest) => [...Object.keys(manifest ?? {}), ...DEPENDENCY_KEYS.flatMap((key) => Object.keys(manifest?.[key] ?? {})),
  ...Object.values(manifest?.scripts ?? {}), JSON.stringify(manifest?.release ?? null)];

function judgePackage(text, target) {
  try {
    const manifest = JSON.parse(text.replace(/^\uFEFF/, ''));
    const { test, verify } = manifest?.scripts ?? {};
    return { releaseTool: toolFinding(toolUses(manifest)), proof: provesScript(NPM_VERIFY.test(test) ? verify : test) ? 'real' : 'none' };
  } catch {
    const next = `repair package.json in ${target}, then rerun Look`;
    // Unparsed, any mention counts.
    return { releaseTool: toolFinding([text]), unreadable: { field: 'content of "package.json"', reason: 'it is not valid JSON', by: 'owner', next } };
  }
}

async function readEvidence({ read, target, repo }, { path, judge }) {
  const field = `content of ${quote(path)}`;
  const answer = await readField(field, readText(read, { target, path, branch: repo.default_branch }));
  if (!answer.denied) return judge(answer.data, target);
  const next = `open https://github.com/${target} and verify ${quote(path)}, then rerun Look`;
  return { unreadable: notRead(field, answer, next) };
}

function readScripts(context, blobs) {
  const scripts = [{ path: 'scripts/verify', judge: judgeVerify }, { path: 'package.json', judge: judgePackage }];
  return inOrder(scripts.filter(({ path }) => blobs.some((blob) => blob.path === path)).map((file) => readEvidence(context, file)));
}

const testOutcome = ({ findings = [], unreadable = [] } = {}) => ({ findings, unreadable });

// Look judges no workflow step, so the project's own workflows leave the question open.
function judgeTestCommand(seen, hasOwnWorkflows) {
  if (seen.some(({ proof }) => proof === 'real')) return testOutcome();
  if (seen.some(({ proof }) => proof === 'stub')) return testOutcome({ findings: [finding(false, 'template placeholder test command "scripts/verify"',
    { why: 'the stub proves only that the check is wired', by: 'agent', next: 'the first issue replaces the placeholder with real tests' })] });
  if (seen.some(({ unreadable }) => unreadable)) return testOutcome();
  if (hasOwnWorkflows) return testOutcome({ unreadable: [{ field: 'test command', reason: 'its workflows may run tests and Look does not judge workflow steps',
    by: 'agent', next: "put the project's real test command into scripts/verify, then rerun Look" }] });
  return testOutcome({ findings: [finding(true, 'no test command found',
    { why: 'the fixed checks need a real test command', by: 'agent', next: 'add scripts/verify or a package test script, then rerun Look' })] });
}

const stubPath = (path) => path.replace(STUB_FOLDER, '').replace(/^(?=verify)/, 'scripts/').replace(/^(?=deploy\/)/, 'scripts/stubs/');

// The files a project gets, by their project path; a later entry replaces the control copy of the same path.
function projectFiles(kit) {
  const blobs = kit.filter(({ type }) => type === 'blob');
  const own = blobs.filter(({ path }) => !CONTROL_ONLY.some((pattern) => pattern.test(path)));
  const stubs = blobs.filter(({ path }) => STUB_FOLDER.test(path)).map((entry) => ({ ...entry, path: stubPath(entry.path) }));
  return new Map([...own, ...stubs, ...GENERATED.map((path) => ({ path }))].map((entry) => [entry.path, entry]));
}

function exactState(wanted, entry) {
  if (entry.type !== 'blob') return 'directory where a file is needed';
  if (entry.mode === '120000') return 'symlink where a file is needed';
  return entry.sha === wanted.sha && entry.mode === wanted.mode ? null : 'differs'; // an identical file needs no decision
}

const variantState = ({ path, type }) => `case-variant ${type === 'tree' ? 'folder' : 'file'} ${quote(path)}`;
const folderState = ({ path, type }) => `${type === 'tree' ? 'case-variant folder' : 'file where a folder is needed:'} ${quote(path)}`;

function collisionStates(wanted, byLowerPath) {
  const at = (path) => byLowerPath.get(path.toLowerCase()) ?? [];
  const parts = wanted.path.split('/');
  const folders = parts.slice(0, -1).map((_, depth) => parts.slice(0, depth + 1).join('/'))
    .flatMap((folder) => at(folder).filter(({ path, type }) => type !== 'tree' || path !== folder));
  const files = at(wanted.path).map((entry) => entry.path === wanted.path ? exactState(wanted, entry) : variantState(entry));
  return [...files.filter(Boolean), ...folders.map(folderState)];
}

// A configuration releases only from the root of the repository or of a package.
function releaseConfigs(paths) {
  const all = new Set(paths);
  return new Set(paths.filter((path) => RELEASE_CONFIG.test(path) && (!path.includes('/') || all.has(path.replace(/[^/]*$/, 'package.json')))));
}

/** The one rule of Look and the installer: kit files that meet something else, once per state, then assets the kit has no version of. */
export function collisionsOf(written, entries) {
  const byLowerPath = Map.groupBy(entries, ({ path }) => path.toLowerCase());
  const shipped = new Set(written.map(({ path }) => path.toLowerCase()));
  const blobs = entries.filter(({ type }) => type === 'blob');
  const releasing = releaseConfigs(blobs.map(({ path }) => path));
  const isAsset = ({ path }) => (ASSET.test(path) || releasing.has(path)) && !shipped.has(path.toLowerCase());
  const clashes = written.flatMap((wanted) => collisionStates(wanted, byLowerPath).map((state) => ({ path: wanted.path, state })));
  return [...clashes, ...blobs.filter(isAsset).map(({ path }) => ({ path, state: 'existing asset' }))];
}

const collisionRows = (written, entries) =>
  collisionsOf([...written.values()], entries).map(({ path, state }) => decisionRow(quote(path), state, 'open (gw install lists the possible words)')).sort(compare);

/** Colliding files, release configuration and the test command, from the default branch tree. */
export async function inspectTree(context) {
  const { read, target, config, repo } = context;
  const path = `/repos/${target}/git/trees/${encodeURIComponent(repo.default_branch)}`;
  const tree = await readField('file listing', read.get(path, { query: { recursive: 1 }, deniedStatuses: [EMPTY_STATUS] }));
  // An empty repository has nothing to compare; the rules part names the blocker.
  if (tree.status === EMPTY_STATUS) return partResult({ rows: [] });
  const entries = entriesOf(tree);
  if (!entries) {
    const next = `verify the file listing at https://github.com/${target}, then rerun Look`;
    return partResult({ unreadable: ['collisions', 'release path', 'test command'].map((field) => missing(field, tree, next)) });
  }
  const kitPath = apiPath('/repos/{org}/{repo}/git/trees/HEAD', { org: config.org, repo: config.controlRepo });
  const control = await readField('collisions', read.get(kitPath, { query: { recursive: 1 } }));
  const kit = entriesOf(control);
  // A control repository without files is a wrong answer, not a kit that collides with nothing.
  const written = kit?.length ? projectFiles(kit) : null;
  const blobs = entries.filter(({ type }) => type === 'blob');
  const seen = await readScripts(context, blobs);
  // An unchanged kit workflow tests the kit, not the project.
  const tests = judgeTestCommand(seen, blobs.some(({ path, sha }) => WORKFLOW_PATH.test(path) && written?.get(path)?.sha !== sha));
  const releasing = releaseConfigs(blobs.map(({ path }) => path));
  const configs = [...releasing].map((path) => releaseFinding(`direct-push release configuration ${quote(path)}`));
  const findings = [...configs, ...seen.flatMap(({ releaseTool }) => releaseTool ?? []), ...tests.findings];
  const unreadable = [...seen.flatMap((evidence) => evidence.unreadable ?? []), ...tests.unreadable];
  if (!written) unreadable.push(missing('collisions', control, 'verify the control repository tree, then rerun Look'));
  return partResult({ findings, unreadable, rows: written && collisionRows(written, entries) });
}
