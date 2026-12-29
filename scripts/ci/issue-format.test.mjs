import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFixtureClient } from '../lib/github.mjs';
import { loadConfig, repoRoot } from '../lib/config.mjs';
import { REQUIRED_HEADINGS, wrapOriginalBody } from '../lib/issue-model.mjs';
import { collect, evaluate } from './issue-format.mjs';

const root = repoRoot(import.meta.url);
const configRoot = fileURLToPath(new URL('../lib/fixtures/config-root/', import.meta.url));
const cases = JSON.parse(await readFile(new URL('./fixtures/issue-format.json', import.meta.url), 'utf8'));
const config = await loadConfig({ root: configRoot });
const REPO = { owner: 'wimdotgg', repo: 'groundwork' };
const INLINE_CONTENT = {
  Outcome: 'o', Scope: 's', Touches: 't', 'Acceptance criteria': '- [ ] AC1 done',
  'Verification plan': 'v', Risk: 'low', Context: 'c', Reproduction: 'r', 'Expected vs actual': 'e',
  Question: 'q?', Timebox: '2h', Output: 'o',
};
const MISSING_HEADING = { Feature: 'Outcome', Bug: 'Reproduction', Chore: 'Scope', Spike: 'Timebox' };

function inlineBody(type, serves = '', omit = []) {
  return REQUIRED_HEADINGS[type]
    .filter((heading) => !omit.includes(heading))
    .map((heading) => `## ${heading}\n\n${heading === 'Serves' ? serves : INLINE_CONTENT[heading]}\n`)
    .join('\n');
}

function inlineFacts(type, body) {
  return {
    eventName: 'issues', action: 'opened', markerCommentExists: false,
    issue: { number: 353, author: 'owner', type, body, labels: [] },
  };
}

async function factsFor(testCase) {
  if (testCase.facts) return testCase.facts;
  const client = testCase.routes ? createFixtureClient(testCase.routes) : undefined;
  const { eventName, payload, env } = testCase;
  return collect({ eventName, payload, env, repo: REPO, client, config, root });
}

for (const testCase of cases) {
  test(testCase.description, async () => {
    if (testCase.expected.throws) {
      await assert.rejects(factsFor(testCase), (error) => error.message.includes(testCase.expected.throws));
      return;
    }
    const result = evaluate(await factsFor(testCase), config);
    assert.equal(result.conclusion, testCase.expected.conclusion);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.actions, testCase.expected.actions);
  });
}

for (const type of ['Feature', 'Bug', 'Chore', 'Spike']) {
  test(`issue-format relaxed Serves syntax: ${type}`, () => {
    const valid = evaluate(inlineFacts(type, inlineBody(type)));
    assert.deepEqual(valid.actions, [{ kind: 'remove-label', number: 353, label: 'needs-format' }]);

    const missingHeading = MISSING_HEADING[type];
    const missing = evaluate(inlineFacts(type, inlineBody(type, '', [missingHeading])));
    assert.deepEqual(missing.actions[0], { kind: 'add-label', number: 353, label: 'needs-format' });
    assert.match(missing.actions[1].body, new RegExp(`Missing section ## ${missingHeading}`));

    const invalid = evaluate(inlineFacts(type, inlineBody(type, 'AC1')));
    assert.deepEqual(invalid.actions[0], { kind: 'add-label', number: 353, label: 'needs-format' });
    assert.match(invalid.actions[1].body, /Serves lists only E<n> IDs; found AC1/);
  });
}

const labelConfig = { ...config, issueTypeLabels: Object.fromEntries(['Epic', 'Feature', 'Bug', 'Chore', 'Spike'].map((type) => [`type:${type.toLowerCase()}`, type])) };
const CONFIGURED = `configured labels: ${Object.keys(labelConfig.issueTypeLabels).join(', ')}`;
const CLEARED = [{ kind: 'remove-label', number: 353, label: 'needs-format' }];
const flagged = (error) => [{ kind: 'add-label', number: 353, label: 'needs-format' },
  { kind: 'upsert-comment', number: 353, marker: 'issue-format', body: `Issue format errors:\n\n- \`${error}\`` }];
const TYPED = [
  ['native', { type: 'Feature' }, CLEARED],
  ['label-mapped', { labels: ['type:feature'] }, CLEARED],
  ['typeless', {}, flagged('Issue type is missing')],
  ['unknown unmapped', { type: 'Task', used: config }, flagged('Unknown issue type Task')],
  ['unknown mapped', { type: 'Task' }, flagged(`issue #353 has native type "Task"; ${CONFIGURED}; set one of Epic, Feature, Bug, Chore, Spike, then rerun`)],
  ['ambiguous', { labels: ['type:feature', 'type:bug'] }, flagged(`issue #353 has type labels type:feature, type:bug; ${CONFIGURED}; keep exactly one, then rerun`)],
  ['skipped ambiguous', { labels: ['type:feature', 'type:bug'], action: 'assigned' }, []],
];

for (const [name, { type, labels = [], used = labelConfig, action = 'opened' }, expected] of TYPED) {
  test(`#413 AC5: issue-format actions for a ${name} type`, async () => {
    const issue = { number: 353, user: { login: 'owner' }, type: type && { name: type }, body: inlineBody('Feature'), labels: labels.map((label) => ({ name: label })) };
    const client = createFixtureClient({ 'GET /repos/wimdotgg/groundwork/issues/353/comments?per_page=100': { status: 200, data: [] } });
    const facts = await collect({ eventName: 'issues', payload: { action, issue }, repo: REPO, client, config: used, root });
    assert.deepEqual(evaluate(facts).actions, expected);
  });
}

const COMMENTS_ROUTE = 'GET /repos/wimdotgg/groundwork/issues/353/comments?per_page=100';
const issueWith = (labels, type = null) => ({ number: 353, created_at: '2026-01-01T00:00:00Z', user: { login: 'owner' }, type, body: inlineBody('Feature'), labels: labels.map((name) => ({ name })) });

async function runEvent({ issue, action = 'labeled', label, used = labelConfig, at = root }) {
  const calls = [];
  const client = createFixtureClient({ [COMMENTS_ROUTE]: { status: 200, data: [] } }, { onCall: ({ method, path }) => calls.push(`${method} ${path}`) });
  const payload = { action, issue, label: label && { name: label } };
  const facts = await collect({ eventName: 'issues', payload, repo: REPO, client, config: used, root: at });
  return { ...evaluate(facts), calls };
}

const JUDGED = [
  ['a type label added', { issue: issueWith(['type:feature']), label: 'type:feature' }, CLEARED],
  ['a type label removed', { issue: issueWith([]), action: 'unlabeled', label: 'type:feature' }, flagged('Issue type is missing')],
  ['a conflict solved by removing one label', { issue: issueWith(['type:feature']), action: 'unlabeled', label: 'type:bug' }, CLEARED],
  ['size:S added to a typeless issue', { issue: issueWith(['size:S']), label: 'size:S' }, flagged('Issue type is missing')],
  ['size:S removed without a mapping', { issue: issueWith([]), action: 'unlabeled', label: 'size:S', used: config }, flagged('Issue type is missing')],
];

for (const [name, event, expected] of JUDGED) {
  test(`#504 AC2: issue-format checks ${name}`, async () => {
    const { actions, calls } = await runEvent(event);
    assert.deepEqual([actions, calls], [expected, [COMMENTS_ROUTE]]);
  });
}

const SKIPPED = [
  ['AC2: a needs-format event', { issue: issueWith(['needs-format']), label: 'needs-format' }],
  ['AC4: a type label event on a native type', { issue: issueWith(['type:bug'], { name: 'Feature' }), label: 'type:bug' }],
  ['AC4: a size:S removal on a native type', { issue: issueWith([], { name: 'Feature' }), action: 'unlabeled', label: 'size:S' }],
];

for (const [name, event] of SKIPPED) {
  test(`#504 ${name} is skipped with no API call`, async () => {
    const { conclusion, actions, calls } = await runEvent(event);
    assert.deepEqual([conclusion, actions, calls], ['skip', [], []]);
  });
}

test('#504 AC4: a native type makes the same call on opened as before', async () => {
  const { actions, calls } = await runEvent({ issue: issueWith([], { name: 'Feature' }), action: 'opened' });
  assert.deepEqual([actions, calls], [CLEARED, [COMMENTS_ROUTE]]);
});

test('#504 AC2: issue-format.yml runs on label changes, and ignored label events leave the shared group', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/issue-format.yml', import.meta.url), 'utf8');
  assert.match(workflow, /types: \[opened, edited, reopened, typed, untyped, labeled, unlabeled\]/);
  assert.match(workflow, /if: >-\s+!github\.event\.label \|\| \(!github\.event\.issue\.type && github\.event\.label\.name != 'needs-format'\)\r?\n/);
  assert.match(workflow, /group: issue-format-\$\{\{ github\.event\.issue\.number \}\}\$\{\{ github\.event\.label && \(github\.event\.issue\.type \|\| github\.event\.label\.name == 'needs-format'\) && '-ignored' \|\| '' \}\}\r?\n\s+cancel-in-progress: false/);
});

const TEMP = await mkdtemp(path.join(os.tmpdir(), 'issue-format-'));
after(() => rm(TEMP, { recursive: true, force: true }));
const EVENTS = ['opened', 'edited', 'reopened', 'typed', 'untyped', 'labeled', 'unlabeled'];
const manifest = (issues) => JSON.stringify({ schemaVersion: 1, adoptedAt: '2026-02-01T00:00:00Z', issues });
const MARK = '<!-- groundwork:picked-up -->';

async function adoptedRoot(text) {
  const at = await mkdtemp(path.join(TEMP, 'root-'));
  await mkdir(path.join(at, '.github', 'groundwork'), { recursive: true });
  await writeFile(path.join(at, '.github', 'groundwork', 'adoption.json'), text);
  return at;
}

test('#414 AC3, AC6: no event touches a baselined issue, typed, label-mapped, typeless or conflicted', async () => {
  const at = await adoptedRoot(manifest([{ number: 353 }]));
  const shapes = [issueWith([]), issueWith(['type:feature']), issueWith([], { name: 'Feature' }), issueWith(['type:feature', 'type:bug'])];
  const events = EVENTS.flatMap((action) => shapes.map((shape) => ({ issue: { ...shape, body: 'old text' }, action, label: 'type:feature', at })));
  for (const event of events) {
    const { conclusion, actions, calls } = await runEvent(event);
    assert.deepEqual([conclusion, actions, calls], ['skip', [], []], event.action);
  }
});

test('#414 AC3: a picked-up issue gets the ordinary check, and a broken manifest fails the run', async () => {
  const at = await adoptedRoot(manifest([{ number: 353 }]));
  const run = (body, action) => runEvent({ issue: { ...issueWith(['type:feature']), body }, action, at });
  const check = (body, action = 'edited') => run(`${MARK}\n${body}`, action);
  assert.equal((await run(inlineBody('Feature'), 'edited')).conclusion, 'skip');
  assert.deepEqual((await check('Please add this.')).actions[0], { kind: 'add-label', number: 353, label: 'needs-format' });
  assert.deepEqual((await check(`${inlineBody('Feature')}\nPlease add this.`)).actions, CLEARED);
  for (const action of ['reopened', 'labeled']) assert.equal((await check('Please add this.', action)).actions[0].kind, 'add-label', action);
  const broken = await adoptedRoot('{');
  const calls = [];
  const client = createFixtureClient({}, { onCall: (call) => calls.push(call) });
  const payload = { action: 'edited', issue: issueWith(['type:feature']) };
  await assert.rejects(collect({ eventName: 'issues', payload, repo: REPO, client, config: labelConfig, root: broken }), /adoption\.json is not valid JSON/);
  assert.deepEqual(calls, []);
});

test('#414 AC3: an issue opened after adoption is judged normally although the baseline lists its number', async () => {
  const late = { ...issueWith(['type:feature']), created_at: '2026-03-01T00:00:00Z' };
  const at = await adoptedRoot(manifest([{ number: 353 }]));
  for (const body of [late.body, `${MARK}\n${late.body}`]) {
    const { actions, calls } = await runEvent({ issue: { ...late, body }, action: 'edited', at });
    assert.deepEqual([actions, calls], [CLEARED, [COMMENTS_ROUTE]]);
  }
});

test('#414 AC5: an export differs only in the picked-up issue, and its siblings get no action on any event', async () => {
  const at = await adoptedRoot(manifest([{ number: 1 }, { number: 353 }, { number: 3 }]));
  const before = [1, 353, 3].map((number) => ({ ...issueWith(['type:feature']), number, body: `body ${number}\r\n` }));
  const sections = { ...INLINE_CONTENT, Serves: '' };
  const pickUp = (issue) => ({ ...issue, body: wrapOriginalBody({ type: 'Feature', original: issue.body, sections }) });
  const after = before.map((issue) => (issue.number === 353 ? pickUp(issue) : issue));
  const exported = JSON.stringify([after[0], after[2]]);
  const events = EVENTS.flatMap((action) => [after[0], after[2]].map((issue) => ({ issue, action, label: 'type:feature', at })));
  for (const event of events) {
    const { actions, calls } = await runEvent(event);
    assert.deepEqual([actions, calls], [[], []], event.action);
  }
  assert.equal(JSON.stringify([after[0], after[2]]), exported);
  assert.deepEqual(after.filter((issue, index) => issue.body !== before[index].body).map((issue) => issue.number), [353]);
  assert.ok(after[1].body.endsWith(before[1].body));
  assert.deepEqual((await runEvent({ issue: after[1], action: 'edited', at })).actions, CLEARED);
});

test('#414 AC3: an alert the project opens itself after adoption is skipped on opened and labeled, with no call', async () => {
  const at = await adoptedRoot(manifest([{ number: 1 }]));
  const alert = { number: 353, created_at: '2026-03-01T00:00:00Z', user: { login: 'github-actions[bot]' }, type: null,
    body: 'The deploy failed.', labels: [{ name: 'type:bug' }] };
  for (const action of ['opened', 'labeled']) {
    const { conclusion, actions, calls } = await runEvent({ issue: alert, action, label: 'type:bug', at });
    assert.deepEqual([conclusion, actions, calls], ['skip', [], []], action);
  }
});
