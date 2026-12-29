import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { GitHubError, createFixtureClient } from '../lib/github.mjs';
import { REQUIRED_HEADINGS } from '../lib/issue-model.mjs';
import { fingerprint, pickUp } from './pick-up.mjs';

const MARK = '<!-- groundwork:picked-up -->';
const config = await loadConfig({ root: fileURLToPath(new URL('../lib/fixtures/config-root/', import.meta.url)) });
const repo = { owner: 'o', repo: 'r' };
const BASE = '/repos/o/r';
const ORIGINAL = '## Acceptance criteria\r\n- [ ] the \u0007 login works\r\n';
const TEXTS = { 'Acceptance criteria': '- [ ] AC1 exits 0', 'Success criteria': '- [ ] E1 x', Serves: '' };
const headings = (names) => names.map((name) => `## ${name}\n${TEXTS[name] ?? 'x'}\n`).join('\n');
const SECTIONS = headings(['Outcome', 'Scope', 'Touches', 'Acceptance criteria', 'Verification plan', 'Risk', 'Context']);
const complete = { size: 'S', sectionsText: SECTIONS, sectionsFile: 'f.md' };
const PASSING = `${SECTIONS}\n## Serves\n`;
const oldIssue = (extra = {}) => ({ number: 5, title: 'Login fails', body: ORIGINAL, state: 'open', type: { name: 'Chore' }, labels: [],
  created_at: '2026-01-01T00:00:00Z', user: { login: 'wianvdm' }, ...extra });
const ok = (data) => ({ status: 200, data });
const absent = { status: 404, data: {} };
const epic = { number: 8, type: { name: 'Epic' }, labels: [], body: '## Success criteria\n- [ ] E1 x\n', created_at: '2026-01-01T00:00:00Z' };

// `stored` is what GitHub keeps of a write, `meanwhile` what another writer changes after a read, `listed: null` no baseline.
function world({ issue = oldIssue(), listed = [5], owner = 'Organization', parent, stored = (saved) => saved, meanwhile, failLabels = false } = {}) {
  let current = issue;
  let reads = 0;
  const calls = [];
  const manifest = JSON.stringify({ schemaVersion: 1, adoptedAt: '2026-02-01T00:00:00Z', issues: (listed ?? []).map((number) => ({ number })) });
  const inner = createFixtureClient({
    [`GET ${BASE}`]: ok({ owner: { type: owner } }),
    [`GET ${BASE}/contents/.github%2Fgroundwork%2Fadoption.json`]: listed ? ok({ encoding: 'base64', content: Buffer.from(manifest).toString('base64') }) : absent,
    [`GET ${BASE}/issues/5/parent`]: parent ? ok({ ...parent, repository_url: `https://api.github.com${BASE}` }) : absent,
    [`GET ${BASE}/issues/8/timeline?per_page=100`]: ok([]), [`GET ${BASE}/issues/8/parent`]: absent,
  });
  const request = async (method, path, options) => {
    calls.push({ key: `${method} ${path}`, body: options?.body });
    if (method === 'GET') return path === `${BASE}/issues/5` ? ok(reads++ > 0 ? { ...current, ...meanwhile } : current) : inner.request(method, path, options);
    if (method === 'POST' && failLabels) throw new GitHubError('labels: HTTP 500');
    const { body, type } = options.body;
    if (method === 'PATCH') current = stored({ ...current, body, ...(type && { type: { name: type } }) });
    return ok({});
  };
  return { client: { ...inner, request }, calls };
}

async function run(at, asked = {}, used = config) {
  const context = { client: at.client, repo, config: used, claimCommand: (number) => `claim ${number}`,
    checkBody: (type, body) => (body.includes('works fine') ? ['AC1 is not observable'] : []) };
  const result = await pickUp({ number: 5, ...asked }, context);
  return { ...result, writes: at.calls.filter((call) => !call.key.startsWith('GET ')) };
}

async function write(at, asked, used) {
  const preview = await run(at, asked, used);
  const seen = /--seen ([0-9a-f]{12})/.exec(preview.text)?.[1];
  return { preview, ...await run(at, { ...asked, write: true, seen }, used) };
}

async function walk(spec, line, before = -1) {
  const [type, size, sectionsFile] = ['type', 'size', 'sections'].map((name) => new RegExp(` --${name} "?([^" ]+)`).exec(line)?.[1]);
  const sectionsText = sectionsFile && headings(REQUIRED_HEADINGS[type ?? 'Chore']);
  const { text, writes } = await run(world(spec), { type, size, sectionsFile, sectionsText });
  const stage = ['--type', '--size', 'the text', 'none'].findIndex((part) => new RegExp(`^missing: .*${part}`, 'm').test(text));
  assert.ok(stage > before && writes.length === 0, text);
  assert.doesNotMatch(text, /^node .*[<>|]/m);
  if (stage === 3) return assert.match(text, /^Next: node .* --write --seen [0-9a-f]{12}$/m);
  for (const next of text.match(/^node .*$/gm)) await walk(spec, next, stage);
}

const shownBody = (text) => text.split('--- new body of #5 ---\n')[1].split('\n--- end of the new body of #5 ---')[0];

test('#566 AC3, AC4: previews only read and lead to --write; a write sends the previewed body, also as a label or for an Epic', async () => {
  const at = world({ issue: oldIssue({ type: null }) });
  const bare = await run(at);
  assert.deepEqual([bare.code, bare.writes], [0, []]);
  assert.match(bare.text, /^missing: --type/m);
  const typed = await run(at, { type: 'Chore' });
  assert.match(typed.text, /^missing: --size S or M; the text of ## Outcome, .*## Context$/m);
  await walk({ issue: oldIssue({ type: null }) }, '');
  await walk({ issue: oldIssue({ type: null }) }, ' --size M');
  await walk({}, '');
  assert.deepEqual(bare.text.match(/(?<=^node .*--type )\w+/gm), ['Epic', 'Feature', 'Bug', 'Chore', 'Spike']);
  assert.deepEqual(typed.text.match(/(?<=^node .*--size )\w/gm), ['S', 'M']);
  assert.doesNotMatch(typed.text, /--seen|## Serves,/);
  const { preview, code, text, writes } = await write(at, { ...complete, type: 'Chore' });
  assert.match(preview.text, /^type: Chore, to set as the native type$/m);
  assert.match(preview.text, /--type Chore --size S --sections "f\.md" --write --seen [0-9a-f]{12}/);
  assert.deepEqual([code, writes.map((call) => call.key)], [0, [`PATCH ${BASE}/issues/5`, `POST ${BASE}/issues/5/labels`]]);
  const [patch, labels] = writes.map((call) => call.body);
  assert.deepEqual([patch.type, labels.labels], ['Chore', ['size:S']]);
  assert.ok(patch.body.startsWith(`${MARK}\r\n`) && patch.body.endsWith(ORIGINAL));
  assert.equal(shownBody(preview.text), patch.body.replace(/[\r\u0007]/g, ''));
  assert.doesNotMatch(preview.text, /[\r\u0007]/);
  assert.match(text, /edit history[\s\S]*claim 5/);
  const served = await run(world({ parent: epic }), { ...complete, sectionsText: `${SECTIONS}\n## Serves\nE1\n` });
  assert.match(served.text, /^missing: none$/m);
  assert.equal(at.calls[at.calls.findIndex((call) => call.key.startsWith('PATCH')) - 1].key, `GET ${BASE}/issues/5`);
  const labelled = await write(world({ issue: oldIssue({ type: null, labels: [{ name: 'size:M' }] }), owner: 'User' }), { sectionsText: SECTIONS, type: 'Chore' }, { ...config, issueTypeLabels: { 'type:chore': 'Chore' } });
  assert.deepEqual([labelled.code, Object.keys(labelled.writes[0].body), labelled.writes[1].body.labels], [0, ['body'], ['type:chore']]);
  const picked = await write(world({ issue: oldIssue({ type: { name: 'Epic' } }) }), { sectionsText: headings(REQUIRED_HEADINGS.Epic) });
  assert.deepEqual([picked.code, picked.writes.length], [0, 1], picked.text);
  assert.match(picked.text, /approved plan/);
  assert.doesNotMatch(picked.text, /claim 5/);
});

const sized = (...names) => ({ issue: oldIssue({ labels: names.map((name) => ({ name })) }) });
const STOPS = [
  [{ listed: null }, {}, /^WHAT: #5 is not in the adoption baseline/],
  [{ listed: [6] }, {}, /not in the adoption baseline/],
  [{ issue: oldIssue({ body: `${MARK}\nx` }) }, {}, /already picked up/],
  [{ issue: oldIssue({ state: 'closed' }) }, {}, /is closed/],
  [{ issue: oldIssue({ pull_request: {} }) }, {}, /is a pull request/],
  [{ issue: oldIssue({ user: { login: 'stranger' } }) }, {}, /not a trusted author/],
  [{ issue: oldIssue({ user: { login: 'stranger' }, body: `${MARK}\nx` }) }, {}, /not a trusted author/],
  [{ parent: epic, listed: [5, 8] }, {}, /under Epic #8[\s\S]*NEXT: .*node scripts\/gw\.mjs pick-up --issue 8$/m],
  [{}, { type: 'Bug' }, /--type Bug differs/],
  [sized('size:L'), {}, /has size:L[\s\S]*^NEXT: .*node scripts\/agent\/token\.mjs exec -- gh issue edit 5 --remove-label "size:L"$/m],
  [sized('size:S', 'size:M'), {}, /has size:S and size:M[\s\S]*node scripts\/agent\/token\.mjs exec -- gh issue edit 5 --remove-label "size:S" --remove-label "size:M"$/m],
  [sized('size:M'), {}, /--size S differs/],
  [{ issue: oldIssue({ type: { name: 'Epic' } }) }, {}, /an Epic takes no size/],
  [{}, { sectionsText: '## Notes\nx' }, /## Notes is not a required heading of a Chore/],
  [{ issue: oldIssue({ body: PASSING }) }, { sectionsText: '## Scope\nnew' }, /already passes the format check/],
  [{}, { sectionsText: '## Scope\na\n## Scope\nb' }, /## Scope twice/],
  [{}, { sectionsText: `hello\n${SECTIONS}` }, /before the first/],
  [{ issue: oldIssue({ body: 'x'.repeat(65_536) }) }, {}, /65,536/],
  [{}, { seen: '000000000000' }, /changed since the preview/],
  [{ meanwhile: { body: 'edited' } }, {}, /changed since the preview/],
  [{ parent: epic }, {}, /still misses the text of ## Serves/],
  [{ parent: epic, issue: oldIssue({ body: PASSING }) }, {}, /still misses .*## Serves/],
  [{}, { sectionsText: undefined }, /still misses the text of ## Outcome/],
  [{}, { sectionsText: SECTIONS.replace('AC1 exits 0', 'AC1 works fine') }, /not observable/],
  [{ issue: oldIssue({ type: null, labels: [{ name: 'size:M' }] }), owner: 'User' }, { type: 'Chore', size: undefined }, /^WHAT: no label stands for Chore/],
  [{ stored: (saved) => ({ ...saved, body: `${saved.body} ` }) }, {}, /reads back different[\s\S]*edit history[\s\S]*no label was set/, 1],
  [{ failLabels: true }, {}, /body of #5 was written[\s\S]*^NEXT: set the labels with node scripts\/agent\/token\.mjs exec -- gh issue edit 5 --add-label "size:S"$/m, 2],
  [{ issue: oldIssue({ type: null }), stored: (saved) => ({ ...saved, type: null }) }, { type: 'Chore' }, /body of #5 was written, but its type was not[\s\S]*^NEXT: .*node scripts\/agent\/token\.mjs exec -- gh issue edit 5 --type Chore --add-label "size:S"$/m, 1],
];

test('#566 AC4, AC5: every stop says what, why and next, and writes no more than it says', async () => {
  const changes = [{ title: 'x' }, { body: 'x' }, { type: null }, { labels: [{ name: 'x' }] }, { state: 'closed' }];
  for (const change of changes) assert.notEqual(fingerprint(oldIssue(change)), fingerprint(oldIssue()), Object.keys(change)[0]);
  for (const [spec, asked, expected, writes = 0] of STOPS) {
    const seen = fingerprint(spec.issue ?? oldIssue());
    const result = await run(world(spec), { ...complete, seen, ...asked, write: true });
    assert.deepEqual([result.code, result.writes.length], [1, writes], String(expected));
    assert.match(result.text, expected);
    assert.match(result.text, /^WHAT: .+\nWHY: .+\nNEXT: .+$/);
  }
});
