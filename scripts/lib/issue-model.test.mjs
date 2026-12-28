import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { GitHubError, createFixtureClient } from './github.mjs';
import * as model from './issue-model.mjs';
import {
  ISSUE_TYPES,
  REQUIRED_HEADINGS,
  TITLE_TYPES,
  claimCommitMessage,
  deriveStatus,
  isValidAgent,
  isValidSessionId,
  isHotfixLane,
  isStandaloneTask,
  leaseState,
  loadIssueFacts,
  parseClaimCommit,
  parseConventionalTitle,
  parseFooter,
  validateIssueBody,
  validateIssueSyntax,
  validateServesAncestry,
  validateTaskBody,
  wrapOriginalBody,
} from './issue-model.mjs';
import { parseSections } from './markdown.mjs';

const config = { limits: { draftLeaseMinutes: 240, claimWithoutPrMinutes: 30 }, legacyEpics: [1, 2, 5] };
const NOW = new Date('2026-01-01T12:00:00Z');
const minutesAgo = (minutes) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

function pr(overrides = {}) {
  return {
    number: 7, state: 'open', merged: false, draft: true, inMergeQueue: false, released: false,
    headRepo: 'acme/app', createdAt: minutesAgo(10), lastAgentCommentAt: null, labels: [], ...overrides,
  };
}

function facts(overrides = {}) {
  return {
    number: 5, title: 't', type: 'Feature', state: 'open', stateReason: null, author: 'owner', body: '',
    labels: [], validLabels: [], subIssueCount: 0,
    ancestors: [{ number: 1, type: 'Epic', validLabels: ['accepted'] }],
    blockedBy: [], branch: { exists: false, sha: null }, claimCommentAt: null, claimCommitAt: null, pr: null,
    ...overrides,
  };
}

const status = (overrides) => deriveStatus(facts(overrides), { config, now: NOW }).status;

const criteria = (prefix) => `- [ ] ${prefix}1 first\n- [x] ${prefix}2 second`;

function bodyFor(type, { level = '##', omit = [], overrides = {} } = {}) {
  const content = {
    Goal: 'g', 'Success criteria': criteria('E'), Constraints: 'c', Plan: 'p', Decisions: 'd', 'Open questions': 'q',
    Outcome: 'o', Serves: 'E1', Scope: 's', Touches: 't', 'Acceptance criteria': criteria('AC'),
    'Verification plan': 'v', Risk: 'low', Context: 'x', Reproduction: 'r', 'Expected vs actual': 'e',
    Question: 'q?', Timebox: '2h', Output: 'o', ...overrides,
  };
  return REQUIRED_HEADINGS[type]
    .filter((heading) => !omit.includes(heading))
    .map((heading) => `${level} ${heading}\n\n${content[heading]}\n`)
    .join('\n');
}

test('exports loadIssueFacts and the issue types', () => {
  assert.equal(typeof model.loadIssueFacts, 'function');
  assert.deepEqual(ISSUE_TYPES, ['Epic', 'Feature', 'Bug', 'Chore', 'Spike']);
});

test('REQUIRED_HEADINGS follow 4.3', () => {
  assert.deepEqual(REQUIRED_HEADINGS.Epic, ['Goal', 'Success criteria', 'Constraints', 'Plan', 'Decisions', 'Open questions']);
  assert.deepEqual(REQUIRED_HEADINGS.Chore, REQUIRED_HEADINGS.Feature);
  assert.deepEqual(REQUIRED_HEADINGS.Bug, [...REQUIRED_HEADINGS.Feature, 'Reproduction', 'Expected vs actual']);
  assert.deepEqual(REQUIRED_HEADINGS.Spike, ['Question', 'Serves', 'Timebox', 'Output']);
});

test('TITLE_TYPES maps issue types to commit types', () => {
  assert.deepEqual(TITLE_TYPES.Spike, { types: ['docs'], scope: 'spike' });
  assert.deepEqual(TITLE_TYPES.Epic.types, []);
  assert.deepEqual(TITLE_TYPES.Feature.types, ['feat']);
  assert.deepEqual(TITLE_TYPES.Bug.types, ['fix']);
  assert.deepEqual(TITLE_TYPES.Chore.types, ['build', 'chore', 'ci', 'docs', 'refactor', 'style', 'test', 'perf', 'revert']);
});

test('parseConventionalTitle accepts valid titles', () => {
  assert.deepEqual(parseConventionalTitle('feat: add thing'), { type: 'feat', scope: null, breaking: false, summary: 'add thing' });
  assert.deepEqual(parseConventionalTitle('fix(api): handle null'), { type: 'fix', scope: 'api', breaking: false, summary: 'handle null' });
  assert.deepEqual(parseConventionalTitle('refactor(core)!: drop old'), { type: 'refactor', scope: 'core', breaking: true, summary: 'drop old' });
  assert.equal(parseConventionalTitle('feat!: x').breaking, true);
  assert.equal(parseConventionalTitle('docs(spike): decide').scope, 'spike');
});

test('parseConventionalTitle rejects invalid titles', () => {
  for (const title of ['add thing', 'feature: x', 'feat:x', 'feat: ', 'feat(): x', 'Feat: x', 'feat(a)(b): x', '', null]) {
    assert.equal(parseConventionalTitle(title), null, String(title));
  }
});

test('validateIssueBody passes for each type', () => {
  for (const type of ISSUE_TYPES) {
    assert.deepEqual(validateIssueBody({ type, body: bodyFor(type) }), { ok: true, errors: [] }, type);
  }
});

test('normalizeIssueBody promotes only required ### headings, and only when no ## required heading exists', () => {
  const form = '### Outcome\n\nDone.\n\n### Notes\n\ntext\n';
  assert.equal(model.normalizeIssueBody('Feature', form), '## Outcome\n\nDone.\n\n### Notes\n\ntext\n');
  const mixed = '## Outcome\n\nDone.\n\n### Scope\n\ntext\n';
  assert.equal(model.normalizeIssueBody('Feature', mixed), mixed);
  assert.equal(model.normalizeIssueBody('Feature', null), '');
});

test('validateIssueBody rejects missing or unknown type', () => {
  assert.equal(validateIssueBody({ type: null, body: bodyFor('Feature') }).ok, false);
  assert.equal(validateIssueBody({ type: 'Story', body: '' }).ok, false);
});

test('validateIssueBody reports missing and duplicated headings', () => {
  const missing = validateIssueBody({ type: 'Bug', body: bodyFor('Bug', { omit: ['Reproduction'] }) });
  assert.deepEqual(missing.errors, ['Missing section ## Reproduction']);
  const duplicated = validateIssueBody({ type: 'Spike', body: `${bodyFor('Spike')}\n## Timebox\n\n1h\n` });
  assert.deepEqual(duplicated.errors, ['Section ## Timebox appears more than once']);
});

test('validateIssueBody explains every required heading hidden by an unclosed comment', () => {
  for (const type of ISSUE_TYPES) {
    for (const heading of REQUIRED_HEADINGS[type]) {
      const body = `${bodyFor(type, { omit: [heading] })}<!-- hidden\n## ${heading}\nhidden`;
      const line = body.split('\n').findIndex((candidate) => candidate === '<!-- hidden') + 1;
      const expected = `Missing section ## ${heading}: the unclosed comment on line ${line} hides it; close the comment with --> before that heading.`;
      const result = validateIssueBody({ type, body });
      assert.ok(result.errors.includes(expected), `${type} ${heading}: ${result.errors.join(' | ')}`);
    }
  }
  const body = `${bodyFor('Spike', { omit: ['Question'] })}<!-- hidden\n## Notes\nhidden`;
  assert.deepEqual(validateIssueBody({ type: 'Spike', body }).errors, ['Missing section ## Question']);
});

test('validateIssueBody checks criterion IDs', () => {
  const noEpicId = validateIssueBody({ type: 'Epic', body: bodyFor('Epic', { overrides: { 'Success criteria': '- [ ] AC1 x' } }) });
  assert.equal(noEpicId.ok, false);
  const noAc = validateIssueBody({ type: 'Chore', body: bodyFor('Chore', { overrides: { 'Acceptance criteria': 'prose only' } }) });
  assert.equal(noAc.ok, false);
  const duplicate = validateIssueBody({ type: 'Feature', body: bodyFor('Feature', { overrides: { 'Acceptance criteria': '- [ ] AC1 a\n- [ ] AC1 b' } }) });
  assert.deepEqual(duplicate.errors, ['Acceptance criteria: duplicate criterion AC1']);
  const epicDuplicate = validateIssueBody({ type: 'Epic', body: bodyFor('Epic', { overrides: { 'Success criteria': '- [ ] E1 a\n- [ ] E1 b' } }) });
  assert.equal(epicDuplicate.ok, false);
});

test('validateIssueBody checks Serves', () => {
  for (const serves of ['E1, E2', 'E1 E2', 'E3']) {
    assert.equal(validateIssueBody({ type: 'Feature', body: bodyFor('Feature', { overrides: { Serves: serves } }) }).ok, true, serves);
  }
  for (const serves of ['AC1', 'E1, foo', '#4', '']) {
    assert.equal(validateIssueBody({ type: 'Feature', body: bodyFor('Feature', { overrides: { Serves: serves } }) }).ok, false, serves);
  }
  assert.equal(validateIssueBody({ type: 'Spike', body: bodyFor('Spike', { overrides: { Serves: '' } }) }).ok, false);
});

test('validateIssueBody lets a Bug leave Serves empty', () => {
  assert.equal(validateIssueBody({ type: 'Bug', body: bodyFor('Bug', { overrides: { Serves: '' } }) }).ok, true);
  assert.equal(validateIssueBody({ type: 'Bug', body: bodyFor('Bug', { overrides: { Serves: '_No response_' } }) }).ok, true);
  assert.equal(validateIssueBody({ type: 'Bug', body: bodyFor('Bug', { overrides: { Serves: 'nope' } }) }).ok, false);
});

test('validateIssueSyntax accepts empty Serves without relaxing strict validation', () => {
  for (const type of ['Feature', 'Chore', 'Spike']) {
    for (const serves of ['', '_No response_']) {
      const issue = { type, body: bodyFor(type, { overrides: { Serves: serves } }) };
      assert.equal(validateIssueBody(issue).ok, false, `${type} strict ${serves}`);
      assert.deepEqual(validateIssueSyntax(issue), { ok: true, errors: [] }, `${type} syntax ${serves}`);
    }
  }
  for (const type of ['Feature', 'Bug', 'Chore', 'Spike']) {
    const issue = { type, body: bodyFor(type, { overrides: { Serves: 'AC1' } }) };
    assert.equal(validateIssueSyntax(issue).ok, false, type);
  }
});

test('validateIssueBody and validateIssueSyntax both reject duplicate criterion ids', () => {
  const issue = {
    type: 'Feature',
    body: bodyFor('Feature', { overrides: { 'Acceptance criteria': '- [ ] AC1 a\n- [ ] AC1 b' } }),
  };
  for (const validate of [validateIssueBody, validateIssueSyntax]) {
    assert.deepEqual(validate(issue), { ok: false, errors: ['Acceptance criteria: duplicate criterion AC1'] });
  }
});

test('validateTaskBody checks Serves against ancestors only for children', () => {
  const ancestors = [{ number: 2, type: 'Epic', validLabels: [], criterionIds: ['E1'] }];
  for (const type of ['Feature', 'Bug', 'Chore', 'Spike']) {
    for (const serves of ['', ',', 'E9']) {
      const result = validateTaskBody({ type, body: bodyFor(type, { overrides: { Serves: serves } }), ancestors });
      assert.equal(result.ok, false, `${type}: ${serves}`);
    }
    const child = { type, body: bodyFor(type), ancestors };
    assert.deepEqual(validateTaskBody(child), { ok: true, errors: [] }, type);
    assert.deepEqual(validateTaskBody({ ...child, ancestors: [] }), { ok: true, errors: [] }, type);
  }
});

test('validateServesAncestry at depth 3 uses E ids from the nearest Epic', () => {
  const ancestors = [
    { number: 3, type: 'Feature', validLabels: [] },
    { number: 2, type: 'Epic', validLabels: [], criterionIds: ['E1', 'E2'] },
    { number: 1, type: 'Epic', validLabels: [], criterionIds: ['E9'] },
  ];
  const issue = { type: 'Chore', body: bodyFor('Chore', { overrides: { Serves: 'E2' } }), ancestors };
  assert.deepEqual(validateServesAncestry(issue), { ok: true, errors: [] });
});

test('validateServesAncestry nearest Epic rejects an id defined only by a distant Epic', () => {
  const ancestors = [
    { number: 3, type: 'Feature', validLabels: [] },
    { number: 2, type: 'Epic', validLabels: [], criterionIds: ['E1'] },
    { number: 1, type: 'Epic', validLabels: [], criterionIds: ['E9'] },
  ];
  const issue = { type: 'Feature', body: bodyFor('Feature', { overrides: { Serves: 'E9' } }), ancestors };
  const result = validateServesAncestry(issue);
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /Epic #2.*E9/);
});

test('validateServesAncestry nearest Epic rejects empty, unknown and invalid Serves and no Epic', () => {
  const ancestors = [{ number: 2, type: 'Epic', validLabels: [], criterionIds: ['E1'] }];
  const cases = [
    { name: 'empty child Serves', type: 'Bug', serves: '', ancestors, error: /Epic #2/ },
    { name: 'separators only', type: 'Feature', serves: ',', ancestors, error: /at least one criterion of Epic #2/ },
    { name: 'unknown id', type: 'Feature', serves: 'E9', ancestors, error: /Epic #2.*E9/ },
    { name: 'invalid id', type: 'Spike', serves: 'AC1', ancestors, error: /Epic #2.*AC1/ },
    { name: 'no Epic ancestor', type: 'Chore', serves: 'E1', ancestors: [{ number: 3, type: 'Feature' }], error: /Epic ancestor/ },
  ];
  for (const { name, type, serves, ancestors: chain, error } of cases) {
    const result = validateServesAncestry({ type, body: bodyFor(type, { overrides: { Serves: serves } }), ancestors: chain });
    assert.equal(result.ok, false, name);
    assert.match(result.errors.join(' '), error, name);
  }
});

test('validateIssueBody accepts form-generated level-3 bodies', () => {
  const body = bodyFor('Bug', { level: '###', overrides: { Serves: '_No response_', Context: '_No response_' } });
  assert.deepEqual(validateIssueBody({ type: 'Bug', body }), { ok: true, errors: [] });
});

test('validateIssueBody treats _No response_ as empty content', () => {
  const body = bodyFor('Feature', { level: '###', overrides: { 'Acceptance criteria': '_No response_' } });
  assert.equal(validateIssueBody({ type: 'Feature', body }).ok, false);
});

test('validateIssueBody keeps level-3 headings inside a level-2 body as content', () => {
  const body = `${bodyFor('Spike')}\n### Question\n\nextra\n`;
  assert.equal(validateIssueBody({ type: 'Spike', body }).ok, true);
});

test('validateIssueBody handles CRLF bodies', () => {
  const body = bodyFor('Feature').replace(/\n/g, '\r\n');
  assert.deepEqual(validateIssueBody({ type: 'Feature', body }), { ok: true, errors: [] });
  const form = bodyFor('Feature', { level: '###' }).replace(/\n/g, '\r\n');
  assert.deepEqual(validateIssueBody({ type: 'Feature', body: form }), { ok: true, errors: [] });
});

test('isHotfixLane needs Bug, no parent, valid priority:p0', () => {
  const hotfix = { type: 'Bug', ancestors: [], validLabels: ['priority:p0'] };
  assert.equal(isHotfixLane(facts(hotfix), config), true);
  assert.equal(isHotfixLane(facts({ ...hotfix, type: 'Feature' }), config), false);
  assert.equal(isHotfixLane(facts({ ...hotfix, ancestors: [{ number: 1, type: 'Epic', validLabels: [] }] }), config), false);
  assert.equal(isHotfixLane(facts({ ...hotfix, validLabels: [], labels: ['priority:p0'] }), config), false);
  assert.equal(isHotfixLane(facts({ ...hotfix, validLabels: ['priority:p1'] }), config), false);
});

test('leaseState: draft PR uses last agent comment, else createdAt', () => {
  const context = { config, now: NOW, claimCommentAt: null, claimCommitAt: null };
  const byComment = leaseState(pr({ createdAt: minutesAgo(500), lastAgentCommentAt: minutesAgo(60) }), context);
  assert.deepEqual(byComment, { expired: false, released: false, since: minutesAgo(60) });
  const byCreated = leaseState(pr({ createdAt: minutesAgo(300) }), context);
  assert.deepEqual(byCreated, { expired: true, released: false, since: minutesAgo(300) });
  assert.equal(leaseState(pr({ createdAt: minutesAgo(240) }), context).expired, false);
  assert.equal(leaseState(pr({ released: true }), context).released, true);
});

test('leaseState: ready PRs never expire', () => {
  const context = { config, now: NOW.toISOString(), claimCommentAt: null, claimCommitAt: null };
  const ready = leaseState(pr({ draft: false, createdAt: minutesAgo(9999) }), context);
  assert.equal(ready.expired, false);
});

test('leaseState: no PR uses claim comment, then claim commit', () => {
  const base = { config, now: NOW };
  const fresh = leaseState(null, { ...base, claimCommentAt: minutesAgo(10), claimCommitAt: minutesAgo(500) });
  assert.deepEqual(fresh, { expired: false, released: false, since: minutesAgo(10) });
  const stale = leaseState(null, { ...base, claimCommentAt: null, claimCommitAt: minutesAgo(31) });
  assert.deepEqual(stale, { expired: true, released: false, since: minutesAgo(31) });
  assert.equal(leaseState(null, { ...base, claimCommentAt: null, claimCommitAt: minutesAgo(30) }).expired, false);
});

test('leaseState: no PR and no claim evidence is expired', () => {
  const result = leaseState(null, { config, now: NOW, claimCommentAt: null, claimCommitAt: null });
  assert.deepEqual(result, { expired: true, released: false, since: null });
});

test('deriveStatus: every 4.4 row', () => {
  assert.equal(status({ state: 'closed' }), 'done');
  assert.equal(status({ validLabels: ['needs-decision'] }), 'needs-decision');
  assert.equal(status({ pr: pr({ inMergeQueue: true, draft: false }), branch: { exists: true, sha: 'a' } }), 'queued');
  assert.equal(status({ pr: pr({ draft: false }), branch: { exists: true, sha: 'a' } }), 'in-review');
  assert.equal(status({ pr: pr(), branch: { exists: true, sha: 'a' } }), 'claimed');
  assert.equal(status({ pr: pr({ state: 'closed' }), branch: { exists: true, sha: 'a' } }), 'orphaned');
  assert.equal(status({ ancestors: [{ number: 1, type: 'Epic', validLabels: [] }] }), 'proposed');
  assert.equal(status({ blockedBy: [{ number: 2, state: 'open' }] }), 'blocked');
  assert.equal(status({}), 'ready');
});

test('deriveStatus: claim without PR depends on the claim window', () => {
  const branch = { exists: true, sha: 'a' };
  assert.equal(status({ branch, claimCommentAt: minutesAgo(5) }), 'claimed');
  assert.equal(status({ branch, claimCommitAt: minutesAgo(5) }), 'claimed');
  assert.equal(status({ branch, claimCommentAt: minutesAgo(45) }), 'orphaned');
  assert.equal(status({ branch }), 'orphaned');
});

test('deriveStatus: precedence conflicts', () => {
  const branch = { exists: true, sha: 'a' };
  assert.equal(status({ state: 'closed', validLabels: ['needs-decision'] }), 'done');
  assert.equal(status({ validLabels: ['needs-decision'], pr: pr({ inMergeQueue: true, draft: false }), branch }), 'needs-decision');
  assert.equal(status({ pr: pr({ inMergeQueue: true, draft: false }), branch }), 'queued');
  assert.equal(status({ pr: pr({ draft: false }), branch, blockedBy: [{ number: 2, state: 'open' }] }), 'in-review');
  assert.equal(status({ pr: pr(), branch, ancestors: [] }), 'claimed');
  assert.equal(status({ pr: pr({ state: 'closed' }), branch, ancestors: [] }), 'orphaned');
  assert.equal(status({ ancestors: [{ number: 1, type: 'Epic', validLabels: [] }], blockedBy: [{ number: 2, state: 'open' }] }), 'proposed');
});

test('deriveStatus: labels come from validLabels only', () => {
  assert.equal(status({ labels: ['needs-decision'] }), 'ready');
  assert.equal(status({ ancestors: [{ number: 1, type: 'Epic', validLabels: [] }], labels: ['accepted'] }), 'proposed');
});

test('deriveStatus: parentless task types without priority:p0 are proposed', () => {
  for (const type of ['Feature', 'Bug', 'Chore', 'Spike']) {
    assert.equal(status({ type, ancestors: [], validLabels: [] }), 'proposed', type);
  }
});

test('standalone tasks need a parentless type, one small size and no sub-issues', () => {
  for (const type of ['Feature', 'Bug', 'Chore', 'Spike']) {
    for (const size of ['size:S', 'size:M']) {
      const standalone = { type, ancestors: [], validLabels: [size], subIssueCount: 0 };
      assert.equal(isStandaloneTask(facts(standalone)), true, `${type} ${size}`);
      assert.deepEqual(deriveStatus(facts(standalone), { config, now: NOW }), { status: 'ready', reason: 'standalone task' });
    }
  }
  for (const validLabels of [[], ['size:L'], ['size:S', 'size:M'], ['size:S', 'size:L']]) {
    assert.equal(isStandaloneTask(facts({ ancestors: [], validLabels })), false);
  }
  assert.equal(isStandaloneTask(facts({ ancestors: [], validLabels: ['size:S'], subIssueCount: null })), false);
  assert.equal(isStandaloneTask(facts({ ancestors: [], validLabels: ['size:S'], subIssueCount: 1 })), false);
  assert.equal(isStandaloneTask(facts({ validLabels: ['size:S'] })), false);
});

test('deriveStatus: proposed covers epics and unaccepted ancestors', () => {
  assert.equal(status({ type: 'Epic', ancestors: [] }), 'proposed');
  const nested = [{ number: 2, type: 'Feature', validLabels: [] }, { number: 1, type: 'Epic', validLabels: ['accepted'] }];
  assert.equal(status({ ancestors: nested }), 'ready');
  const nearestAccepted = [{ number: 2, type: 'Epic', validLabels: ['accepted'] }, { number: 1, type: 'Epic', validLabels: [] }];
  assert.equal(status({ ancestors: nearestAccepted }), 'ready');
});

test('deriveStatus: an accepted epic is not proposed', () => {
  const accepted = { type: 'Epic', ancestors: [], validLabels: ['accepted'] };
  assert.equal(status(accepted), 'ready');
  assert.equal(status({ ...accepted, blockedBy: [{ number: 2, state: 'open' }] }), 'blocked');
  assert.equal(status({ ...accepted, validLabels: [], labels: ['accepted'] }), 'proposed');
});

test('deriveStatus: only an Epic ancestor can supply accepted', () => {
  const ancestors = [{ number: 2, type: 'Feature', validLabels: ['accepted'] }, { number: 1, type: 'Epic', validLabels: [] }];
  assert.equal(status({ ancestors }), 'proposed');
});

test('deriveStatus: expired draft lease stays claimed', () => {
  const stale = pr({ createdAt: minutesAgo(999) });
  assert.equal(status({ pr: stale, branch: { exists: true, sha: 'a' } }), 'claimed');
});

test('deriveStatus: merged or closed PR with the ref present is orphaned', () => {
  const branch = { exists: true, sha: 'a' };
  const merged = deriveStatus(facts({ pr: pr({ state: 'closed', merged: true }), branch }), { config, now: NOW });
  assert.equal(merged.status, 'orphaned');
  assert.match(merged.reason, /#7.*merged.*issue\/5/);
  assert.equal(status({ pr: pr({ state: 'closed', draft: false }), branch }), 'orphaned');
});

test('leaseState: unparseable timestamps count as expired', () => {
  const context = { config, now: NOW, claimCommentAt: null, claimCommitAt: null };
  assert.equal(leaseState(pr({ createdAt: 'garbage' }), context).expired, true);
  assert.equal(leaseState(pr(), { ...context, now: 'garbage' }).expired, true);
  assert.equal(leaseState(null, { ...context, claimCommentAt: 'garbage' }).expired, true);
});

test('leaseState: a ready PR has since null', () => {
  const context = { config, now: NOW, claimCommentAt: null, claimCommitAt: null };
  assert.deepEqual(leaseState(pr({ draft: false }), context), { expired: false, released: false, since: null });
});

test('validateIssueBody: form answers keep their own headings', () => {
  const withNotes = bodyFor('Feature', { level: '###', overrides: { Context: 'see below\n## Notes\nmore' } });
  assert.equal(validateIssueBody({ type: 'Feature', body: withNotes }).ok, true);
  const withBackend = bodyFor('Feature', {
    level: '###',
    overrides: { 'Acceptance criteria': '### Backend\n- [ ] AC1 a\n- [ ] AC2 b' },
  });
  assert.equal(validateIssueBody({ type: 'Feature', body: withBackend }).ok, true);
});

test('parseConventionalTitle accepts a scope with punctuation', () => {
  assert.equal(parseConventionalTitle('feat(api/v2): x').scope, 'api/v2');
  assert.equal(parseConventionalTitle('feat(a b): x'), null);
});

test('deriveStatus: closed blockers do not block', () => {
  assert.equal(status({ blockedBy: [{ number: 2, state: 'closed' }, { number: 3, state: 'closed' }] }), 'ready');
  assert.match(deriveStatus(facts({ blockedBy: [{ number: 2, state: 'open' }] }), { config, now: NOW }).reason, /#2/);
});

test('deriveStatus: hotfix lane counts as accepted', () => {
  const hotfix = { type: 'Bug', ancestors: [], validLabels: ['priority:p0'] };
  const result = deriveStatus(facts(hotfix), { config, now: NOW });
  assert.deepEqual(result, { status: 'ready', reason: 'hotfix lane' });
  assert.equal(status({ ...hotfix, blockedBy: [{ number: 2, state: 'open' }] }), 'blocked');
  assert.equal(status({ ...hotfix, validLabels: [] }), 'proposed');
});

test('deriveStatus accepts now as an ISO string', () => {
  const claimed = facts({ branch: { exists: true, sha: 'a' }, claimCommentAt: minutesAgo(5) });
  assert.equal(deriveStatus(claimed, { config, now: NOW.toISOString() }).status, 'claimed');
});

// loadIssueFacts

const loadConfig = {
  accounts: { owner: 'Owner1', agent: 'Agent-Bot' },
  apps: {},
  trustedAuthors: [],
  labelActors: { accepted: 'owner', 'priority:*': 'owner' },
  legacyEpics: [1],
};
const REPO = '/repos/acme/app';
const found = (data, headers = {}) => ({ status: 200, data, headers });
const missing = { status: 404, data: { message: 'Not Found' }, headers: {} };
const labeledBy = (name, login, createdAt = '2026-01-01T00:00:00Z') => (
  { event: 'labeled', label: { name }, actor: { login }, created_at: createdAt }
);
const issueData = (overrides = {}) => ({
  number: 5, title: 'feat: thing', type: { name: 'Feature' }, state: 'open', state_reason: null,
  user: { login: 'owner1' }, body: 'body', labels: [], repository_url: 'https://api.github.com/repos/Acme/App', created_at: '2026-01-01T00:00:00Z', ...overrides,
});
const mergeQueueReply = (isInMergeQueue) => found({ data: { repository: { pullRequest: { isInMergeQueue } } } });

const baseRepo = { owner: 'acme', repo: 'app' };
test('resolveBase uses an Epic branch, main after its 404, and main without an Epic', async () => {
  assert.equal(model.DEFAULT_BASE, 'main');
  const cases = [[3, 200, { name: 'epic/3', sha: 'epic-sha' }], [3, 404, { name: 'main', sha: 'main-sha' }],
    [null, 200, { name: 'main', sha: 'main-sha' }]];
  for (const [epic, status, expected] of cases) {
    const client = createFixtureClient({
      [`GET ${REPO}/git/ref/heads/epic/3`]: { status, data: { object: { sha: 'epic-sha' } }, headers: {} },
      [`GET ${REPO}/git/ref/heads/main`]: found({ object: { sha: 'main-sha' } }),
    });
    assert.deepEqual(await model.resolveBase(client, baseRepo, epic), expected);
  }
});

test('resolveBase failures retain the original fields and name the branch and next action', async () => {
  const cases = [[3, 403, 'epic/3'], [3, 500, 'epic/3'], [null, 404, 'main'], [null, 500, 'main'], [3, 0, 'epic/3']];
  for (const [epic, status, branch] of cases) {
    const path = `${REPO}/git/ref/heads/${branch}`;
    const original = { status, method: 'GET', path, apiMessage: 'denied' };
    const client = status === 0 ? { request: async () => { throw new GitHubError('offline', original); } }
      : createFixtureClient({ [`GET ${path}`]: { status, data: { message: 'denied' }, headers: {} } });
    await assert.rejects(model.resolveBase(client, baseRepo, epic), (error) => {
      assert.ok(error instanceof GitHubError);
      assert.deepEqual([error.status, error.method, error.path, error.apiMessage], [status, 'GET', path, 'denied']);
      assert.match(error.message, new RegExp(`${branch}.*${status === 0 ? 'offline' : 'denied'}.*then rerun; no base was chosen`));
      return true;
    });
  }
});

test('findNearestEpic rejects a missing parent type and walks through a null type', async () => {
  const issue = { number: 5, parent_issue_url: `https://api.github.com${REPO}/issues/3` };
  const missingType = createFixtureClient({
    [`GET ${REPO}/issues/5/parent`]: found(issueData({ number: 3, type: undefined })),
  });
  await assert.rejects(model.findNearestEpic(missingType, baseRepo, issue, loadConfig), (error) => error instanceof GitHubError
    && /parent #3.*issue type could not be read.*no base was chosen.*rerun/.test(error.message));
  const nullType = createFixtureClient({
    [`GET ${REPO}/issues/5/parent`]: found(issueData({ number: 3, type: null })),
    [`GET ${REPO}/issues/3/parent`]: found(issueData({ number: 1, type: { name: 'Epic' } })),
  });
  assert.equal(await model.findNearestEpic(nullType, baseRepo, issue, loadConfig), 1);
});

test('resolveBase rejects 200 responses without a string object.sha', async () => {
  for (const data of [null, [], { object: {} }]) {
    const client = createFixtureClient({ [`GET ${REPO}/git/ref/heads/epic/3`]: found(data) });
    await assert.rejects(model.resolveBase(client, baseRepo, 3), (error) => error instanceof GitHubError
      && error.status === 200 && /epic\/3.*object\.sha.*check the agent App token.*then rerun/.test(error.message));
  }
});

function issueRoutes(overrides = {}) {
  return {
    [`GET ${REPO}/issues/5`]: found(issueData()),
    [`GET ${REPO}/issues/5/timeline?per_page=100`]: found([]),
    [`GET ${REPO}/issues/5/parent`]: missing,
    [`GET ${REPO}/issues/5/dependencies/blocked_by?per_page=100`]: found([]),
    [`GET ${REPO}/git/ref/heads/issue/5`]: missing,
    [`GET ${REPO}/issues/5/comments?per_page=100`]: found([]),
    [`GET ${REPO}/pulls?head=acme:issue/5&per_page=100&state=all`]: found([]),
    ...overrides,
  };
}

const load = (overrides) => loadIssueFacts(
  createFixtureClient(issueRoutes(overrides)),
  { owner: 'acme', repo: 'app', number: 5 },
  { config: loadConfig },
);

test('loadIssueFacts: bare issue with no branch, parent or PR', async () => {
  assert.deepEqual(await load(), {
    number: 5, title: 'feat: thing', type: 'Feature', state: 'open', stateReason: null, author: 'owner1', body: 'body',
    labels: [], validLabels: [], subIssueCount: null, ancestors: [], blockedBy: [], branch: { exists: false, sha: null },
    claimCommentAt: null, claimCommitAt: null, pr: null,
  });
});

test('loadIssueFacts: two-level parent chain, nearest first, ends on 404', async () => {
  const facts = await load({
    [`GET ${REPO}/issues/5/parent`]: found(issueData({ number: 3, type: { name: 'Feature' }, labels: [{ name: 'size:s' }] })),
    [`GET ${REPO}/issues/3/timeline?per_page=100`]: found([]),
    [`GET ${REPO}/issues/3/parent`]: found(issueData({
      number: 1, type: { name: 'Epic' }, body: bodyFor('Epic'), labels: [{ name: 'accepted' }],
    })),
    [`GET ${REPO}/issues/1/timeline?per_page=100`]: found([labeledBy('accepted', 'OWNER1')]),
    [`GET ${REPO}/issues/1/parent`]: missing,
  });
  assert.deepEqual(facts.ancestors, [
    { number: 3, type: 'Feature', state: 'open', validLabels: ['size:s'] },
    { number: 1, type: 'Epic', state: 'open', validLabels: ['accepted'], criterionIds: ['E1', 'E2'] },
  ]);
});

test('loadIssueFacts: a parent cycle throws GitHubError', async () => {
  await assert.rejects(
    load({
      [`GET ${REPO}/issues/5/parent`]: found(issueData({ number: 3 })),
      [`GET ${REPO}/issues/3/timeline?per_page=100`]: found([]),
      [`GET ${REPO}/issues/3/parent`]: found(issueData({ number: 5 })),
    }),
    (error) => error instanceof GitHubError && /cycle/.test(error.message),
  );
});

test('loadIssueFacts: blocked_by keeps number and state', async () => {
  const facts = await load({
    [`GET ${REPO}/issues/5/dependencies/blocked_by?per_page=100`]: found([
      { number: 8, state: 'open', title: 'x' }, { number: 9, state: 'closed' },
    ]),
  });
  assert.deepEqual(facts.blockedBy, [{ number: 8, state: 'open' }, { number: 9, state: 'closed' }]);
});

test('loadIssueFacts: protected label applied by the wrong actor is not valid', async () => {
  const facts = await load({
    [`GET ${REPO}/issues/5`]: found(issueData({ labels: [{ name: 'accepted' }, { name: 'priority:p0' }, { name: 'size:s' }] })),
    [`GET ${REPO}/issues/5/timeline?per_page=100`]: found([
      labeledBy('accepted', 'someone-else'), labeledBy('priority:p0', 'owner1'), labeledBy('size:s', 'someone-else'),
    ]),
  });
  assert.deepEqual(facts.labels, ['accepted', 'priority:p0', 'size:s']);
  assert.deepEqual(facts.validLabels, ['priority:p0', 'size:s']);
});

test('loadIssueFacts: claim commit head with no PR sets claimCommitAt', async () => {
  const facts = await load({
    [`GET ${REPO}/git/ref/heads/issue/5`]: found({ object: { sha: 'abc123' } }),
    [`GET ${REPO}/git/commits/abc123`]: found({
      message: 'chore(claim): #5 [session s-1]\n\nbody', committer: { date: '2026-01-01T10:00:00Z' },
    }),
  });
  assert.deepEqual(facts.branch, { exists: true, sha: 'abc123' });
  assert.equal(facts.claimCommitAt, '2026-01-01T10:00:00Z');
  assert.equal(facts.pr, null);
});

test('loadIssueFacts: a head commit that is not a claim commit gives null', async () => {
  for (const message of ['feat: work', 'chore(claim): #6 [session s-1]', 'chore(claim): #5 [session ]']) {
    const facts = await load({
      [`GET ${REPO}/git/ref/heads/issue/5`]: found({ object: { sha: 'abc123' } }),
      [`GET ${REPO}/git/commits/abc123`]: found({ message, committer: { date: '2026-01-01T10:00:00Z' } }),
    });
    assert.equal(facts.claimCommitAt, null, message);
  }
});

test('loadIssueFacts: claim comment is the newest agent comment with the claim marker', async () => {
  const facts = await load({
    [`GET ${REPO}/issues/5/comments?per_page=100`]: found([
      { user: { login: 'agent-bot' }, body: 'claim <!-- groundwork:claim -->', created_at: '2026-01-01T08:00:00Z' },
      { user: { login: 'AGENT-BOT' }, body: 'again <!-- groundwork:claim -->', created_at: '2026-01-01T09:00:00Z' },
      { user: { login: 'agent-bot' }, body: 'no marker', created_at: '2026-01-01T11:00:00Z' },
      { user: { login: 'intruder' }, body: '<!-- groundwork:claim -->', created_at: '2026-01-01T12:00:00Z' },
    ]),
  });
  assert.equal(facts.claimCommentAt, '2026-01-01T09:00:00Z');
});

test('loadIssueFacts: draft PR with agent comments and the released marker', async () => {
  const facts = await load({
    [`GET ${REPO}/git/ref/heads/issue/5`]: found({ object: { sha: 'abc123' } }),
    [`GET ${REPO}/git/commits/abc123`]: found({ message: 'feat: work', committer: { date: '2026-01-01T10:00:00Z' } }),
    [`GET ${REPO}/pulls?head=acme:issue/5&per_page=100&state=all`]: found([
      { number: 6, state: 'closed', draft: false, merged_at: null, created_at: '2026-01-01T01:00:00Z', head: { ref: 'issue/5', repo: { full_name: 'acme/app' } }, body: '' },
      {
        number: 7, state: 'open', draft: true, merged_at: null, created_at: '2026-01-01T02:00:00Z',
        head: { ref: 'issue/5', repo: { full_name: 'acme/app' } }, body: 'state\n<!-- groundwork:released -->',
        labels: [{ name: 'needs-decision' }],
      },
    ]),
    [`GET ${REPO}/issues/7/comments?per_page=100`]: found([
      { user: { login: 'agent-bot' }, body: 'one', created_at: '2026-01-01T03:00:00Z' },
      { user: { login: 'Agent-Bot' }, body: 'two', created_at: '2026-01-01T05:00:00Z' },
      { user: { login: 'intruder' }, body: 'noise', created_at: '2026-01-01T06:00:00Z' },
    ]),
    'POST /graphql': mergeQueueReply(false),
  });
  assert.deepEqual(facts.pr, {
    number: 7, state: 'open', merged: false, draft: true, inMergeQueue: false, released: true,
    headRepo: 'acme/app', createdAt: '2026-01-01T02:00:00Z', lastAgentCommentAt: '2026-01-01T05:00:00Z', labels: ['needs-decision'],
  });
  assert.equal(facts.claimCommitAt, null);
  const quoted = await load({
    [`GET ${REPO}/pulls?head=acme:issue/5&per_page=100&state=all`]: found([
      { number: 7, state: 'open', draft: true, created_at: '2026-01-01T02:00:00Z', head: { ref: 'issue/5', repo: { full_name: 'acme/app' } }, body: 'state\n`<!-- groundwork:released -->`' },
    ]),
    [`GET ${REPO}/issues/7/comments?per_page=100`]: found([]), 'POST /graphql': mergeQueueReply(false),
  });
  assert.equal(quoted.pr.released, false);
});

test('loadIssueFacts: merged PR is closed and merged, and skips the merge-queue read', async () => {
  const calls = [];
  const client = createFixtureClient(issueRoutes({
    [`GET ${REPO}/git/ref/heads/issue/5`]: found({ object: { sha: 'abc123' } }),
    [`GET ${REPO}/git/commits/abc123`]: found({ message: 'feat: work', committer: { date: '2026-01-01T10:00:00Z' } }),
    [`GET ${REPO}/pulls?head=acme:issue/5&per_page=100&state=all`]: found([
      { number: 7, state: 'closed', draft: false, merged_at: '2026-01-02T00:00:00Z', created_at: '2026-01-01T02:00:00Z', head: { ref: 'issue/5', repo: { full_name: 'acme/app' } }, body: null },
    ]),
    [`GET ${REPO}/issues/7/comments?per_page=100`]: found([]),
  }), { onCall: (record) => calls.push(record.path) });
  const facts = await loadIssueFacts(client, { owner: 'acme', repo: 'app', number: 5 }, { config: loadConfig });
  assert.deepEqual(facts.pr, {
    number: 7, state: 'closed', merged: true, draft: false, inMergeQueue: false, released: false,
    headRepo: 'acme/app', createdAt: '2026-01-01T02:00:00Z', lastAgentCommentAt: null, labels: [],
  });
  assert.ok(!calls.includes('/graphql'));
});

test('loadIssueFacts: PR with a merge-queue entry is inMergeQueue', async () => {
  const facts = await load({
    [`GET ${REPO}/pulls?head=acme:issue/5&per_page=100&state=all`]: found([
      { number: 7, state: 'open', draft: false, merged_at: null, created_at: '2026-01-01T02:00:00Z', head: { ref: 'issue/5', repo: { full_name: 'acme/app' } }, body: '' },
    ]),
    [`GET ${REPO}/issues/7/comments?per_page=100`]: found([]),
    'POST /graphql': mergeQueueReply(true),
    [`GET ${REPO}/git/ref/heads/issue/5`]: found({ object: { sha: 'abc123' } }),
    [`GET ${REPO}/git/commits/abc123`]: found({ message: 'feat: work', committer: { date: '2026-01-01T10:00:00Z' } }),
  });
  assert.equal(facts.pr.inMergeQueue, true);
});

const pullData = (overrides = {}) => ({
  number: 7, state: 'open', draft: false, merged_at: null, created_at: '2026-01-01T02:00:00Z',
  head: { ref: 'issue/5', repo: { full_name: 'acme/app' } }, body: '', ...overrides,
});
const PULLS_KEY = `GET ${REPO}/pulls?head=acme:issue/5&per_page=100&state=all`;

test('loadIssueFacts: a fork PR cannot hide an expired branch claim', async () => {
  const facts = await load({
    [PULLS_KEY]: found([pullData({ head: { ref: 'issue/5', repo: { full_name: 'fork/app' } } })]),
    [`GET ${REPO}/git/ref/heads/issue/5`]: found({ object: { sha: 'abc123' } }),
    [`GET ${REPO}/git/commits/abc123`]: found({ message: 'chore(claim): #5 [session s-1]', committer: { date: minutesAgo(45) } }),
  });
  assert.equal(facts.pr, null);
  assert.equal(deriveStatus(facts, { config, now: NOW }).status, 'orphaned');
});

test('loadIssueFacts: fork and null head repositories lose to a closed repository PR', async () => {
  const facts = await load({
    [PULLS_KEY]: found([pullData({ number: 8, head: { ref: 'issue/5', repo: { full_name: 'fork/app' } } }),
      pullData({ number: 9, head: { ref: 'issue/5', repo: null } }), pullData({ number: 6, state: 'closed' })]),
    [`GET ${REPO}/issues/6/comments?per_page=100`]: found([]),
  });
  assert.equal(facts.pr.number, 6);
});

test('loadIssueFacts: head repository matching ignores letter case', async () => {
  const facts = await load({
    [PULLS_KEY]: found([pullData({ state: 'closed', head: { ref: 'issue/5', repo: { full_name: 'ACME/APP' } } })]),
    [`GET ${REPO}/issues/7/comments?per_page=100`]: found([]),
  });
  assert.equal(facts.pr.headRepo, 'ACME/APP');
});

test('loadIssueFacts: a parent in another repository throws GitHubError', async () => {
  await assert.rejects(
    load({
      [`GET ${REPO}/issues/5/parent`]: found(issueData({ number: 3, repository_url: 'https://api.github.com/repos/acme/other' })),
    }),
    (error) => error instanceof GitHubError && /not in acme\/app/.test(error.message),
  );
});

test('loadIssueFacts: a 404 parent read with a parent_issue_url throws GitHubError', async () => {
  await assert.rejects(
    load({ [`GET ${REPO}/issues/5`]: found(issueData({ parent_issue_url: `https://api.github.com${REPO}/issues/3` })) }),
    (error) => error instanceof GitHubError && /cannot be read/.test(error.message),
  );
});

test('loadIssueFacts: a custom issue type name passes through', async () => {
  const facts = await load({ [`GET ${REPO}/issues/5`]: found(issueData({ type: { name: 'Initiative' } })) });
  assert.equal(facts.type, 'Initiative');
});

test('loadIssueFacts: a stray PR with another head ref is ignored', async () => {
  const facts = await load({
    [PULLS_KEY]: found([pullData({ number: 9, created_at: '2026-01-05T00:00:00Z', head: { ref: 'issue/50', repo: null } })]),
  });
  assert.equal(facts.pr, null);
});

test('loadIssueFacts: an open older PR beats a newer closed one', async () => {
  const facts = await load({
    [PULLS_KEY]: found([
      pullData({ number: 6, state: 'open', created_at: '2026-01-01T01:00:00Z' }),
      pullData({ number: 8, state: 'closed', created_at: '2026-01-03T00:00:00Z' }),
    ]),
    [`GET ${REPO}/issues/6/comments?per_page=100`]: found([]),
    'POST /graphql': mergeQueueReply(false),
  });
  assert.equal(facts.pr.number, 6);
  assert.equal(facts.pr.state, 'open');
});

test('loadIssueFacts: a missing pull request in the merge-queue read throws GitHubError', async () => {
  await assert.rejects(
    load({
      [PULLS_KEY]: found([pullData()]),
      [`GET ${REPO}/issues/7/comments?per_page=100`]: found([]),
      'POST /graphql': found({ data: { repository: { pullRequest: null } } }),
    }),
    (error) => error instanceof GitHubError && /merge queue/.test(error.message),
  );
});

test('loadIssueFacts: the latest labeled event decides label validity', async () => {
  const facts = await load({
    [`GET ${REPO}/issues/5`]: found(issueData({ labels: [{ name: 'accepted' }] })),
    [`GET ${REPO}/issues/5/timeline?per_page=100`]: found([
      labeledBy('accepted', 'owner1', '2026-01-01T00:00:00Z'), labeledBy('accepted', 'someone-else', '2026-01-02T00:00:00Z'),
    ]),
  });
  assert.deepEqual(facts.validLabels, []);
});

test('loadIssueFacts: the timeline is read across pages', async () => {
  const nextLink = `<https://api.github.com${REPO}/issues/5/timeline?page=2&per_page=100>; rel="next"`;
  const facts = await load({
    [`GET ${REPO}/issues/5`]: found(issueData({ labels: [{ name: 'accepted' }] })),
    [`GET ${REPO}/issues/5/timeline?per_page=100`]: found([{ event: 'commented', created_at: '2026-01-01T00:00:00Z' }], { link: nextLink }),
    [`GET ${REPO}/issues/5/timeline?page=2&per_page=100`]: found([labeledBy('accepted', 'owner1')]),
  });
  assert.deepEqual(facts.validLabels, ['accepted']);
});

test('loadIssueFacts: a claim commit subject with trailing text gives null', async () => {
  const facts = await load({
    [`GET ${REPO}/git/ref/heads/issue/5`]: found({ object: { sha: 'abc123' } }),
    [`GET ${REPO}/git/commits/abc123`]: found({
      message: 'chore(claim): #5 [session s-1] extra', committer: { date: '2026-01-01T10:00:00Z' },
    }),
  });
  assert.equal(facts.claimCommitAt, null);
});

test('loadIssueFacts: a non-404 error propagates as GitHubError', async () => {
  await assert.rejects(
    load({ [`GET ${REPO}/git/ref/heads/issue/5`]: { status: 500, data: { message: 'boom' }, headers: {} } }),
    (error) => error instanceof GitHubError && error.status === 500,
  );
  await assert.rejects(
    load({ [`GET ${REPO}/issues/5/parent`]: { status: 403, data: {}, headers: {} } }),
    (error) => error instanceof GitHubError && error.status === 403,
  );
});

test('claimCommitMessage and parseClaimCommit round-trip both kinds', () => {
  const claim = { number: 82, session: 'w82-a1', kind: 'claim' };
  assert.equal(claimCommitMessage(claim), 'chore(claim): #82 [session w82-a1]');
  assert.deepEqual(parseClaimCommit(claimCommitMessage(claim)), claim);
  const takeover = { ...claim, kind: 'takeover' };
  assert.equal(claimCommitMessage(takeover), 'chore(claim): #82 takeover [session w82-a1]');
  assert.deepEqual(parseClaimCommit(claimCommitMessage(takeover)), takeover);
  assert.equal(claimCommitMessage({ number: 1, session: 's' }), 'chore(claim): #1 [session s]');
});

test('parseClaimCommit reads the subject only and rejects other shapes', () => {
  assert.equal(parseClaimCommit('chore(claim): #5 [session s-1]\r\n\nbody').number, 5);
  for (const message of ['', 'feat: work', 'chore(claim): #5 [session ]', 'chore(claim): #5 [session a b]',
    'chore(claim): #5 [session s-1] extra', 'chore(claim): #5 handover [session s-1]']) {
    assert.equal(parseClaimCommit(message), null, message);
  }
});

test('isValidSessionId accepts letters, digits, dot, underscore and hyphen only', () => {
  for (const id of ['a1b2', 'w82-a1', 'A.b_c']) assert.equal(isValidSessionId(id), true, id);
  for (const id of ['', 'a b', 'a]b', 'a·b', 'a(b)', undefined]) assert.equal(isValidSessionId(id), false, String(id));
});

test('isValidAgent accepts model/harness and rejects header-breaking characters', () => {
  for (const id of ['sonnet/claude-code', 'gpt-5.1/cli']) assert.equal(isValidAgent(id), true, id);
  for (const id of ['', 'codex', '/', 'a/', '/b', 'a/b/c', 'a b/c', 'a(b)/c', 'a·b/c', 'a/b)', undefined]) assert.equal(isValidAgent(id), false, String(id));
});

test('loadIssueFacts: a takeover commit head sets claimCommitAt', async () => {
  const facts = await load({
    [`GET ${REPO}/git/ref/heads/issue/5`]: found({ object: { sha: 'abc123' } }),
    [`GET ${REPO}/git/commits/abc123`]: found({
      message: 'chore(claim): #5 takeover [session s-2]', committer: { date: '2026-01-01T11:00:00Z' },
    }),
  });
  assert.equal(facts.claimCommitAt, '2026-01-01T11:00:00Z');
});

test('parseFooter reads the last line under the last ---, also with the released marker trailing', () => {
  const footer = { agent: 'sonnet/claude-code', session: 'w87-a1' };
  assert.deepEqual(parseFooter('x\n\n---\nAgent: sonnet/claude-code · session w87-a1\n'), footer);
  assert.deepEqual(parseFooter('x\r\n---\r\nAgent: sonnet/claude-code · session w87-a1\r\n'), footer);
  assert.deepEqual(parseFooter('x\n---\nAgent: sonnet/claude-code · session w87-a1\n\n<!-- groundwork:released -->\n'), footer);
});

test('parseFooter rejects a missing break, a trailing line, a bad agent and no body', () => {
  assert.equal(parseFooter('Agent: a/b · session s1'), null);
  assert.equal(parseFooter('x\n---\nAgent: a/b · session s1\nmore text'), null);
  assert.equal(parseFooter('x\n---\nAgent: codex · session s1'), null);
  assert.equal(parseFooter('x\n---\nAgent: a/b · session'), null);
  assert.equal(parseFooter('x\n---\n## More\ntext\nAgent: a/b · session s1\n'), null);
  assert.equal(parseFooter('x\n---\nAgent: a/b · session s1\n---\nmore\n'), null);
  assert.equal(parseFooter(null), null);
});

const VISIBLE_FOOTER = '---\nAgent: sonnet/claude-code · session w87-a1';
const OTHER_FOOTER = '---\nAgent: a/b · session other';
const expectedFooter = { agent: 'sonnet/claude-code', session: 'w87-a1' };

test('parseFooter rejects an only footer hidden by an unclosed comment or fence', () => {
  for (const [kind, opener] of [['comment', '<!-- note'], ['fence', '```']]) {
    const body = `text\n${opener}\n${VISIBLE_FOOTER}`;
    assert.equal(parseFooter(body), null, kind);
    const refusal = model.footerRefusal(body, 7);
    assert.match(refusal, new RegExp(`unclosed ${kind}.*line 2`), kind);
    assert.match(refusal, /close/, kind);
    assert.ok(refusal.includes('node scripts/agent/token.mjs exec -- gh pr edit 7 --body-file <file>'), kind);
    assert.equal(refusal.split('\n').length, 1, kind);
  }
});

test('parseFooter rejects a second footer in the hidden tail and multiple visible footers', () => {
  for (const opener of ['<!-- note', '~~~']) {
    for (const breakLine of ['---', ' ---', '--- ']) {
      const body = `text\n${VISIBLE_FOOTER}\n${opener}\n${breakLine}\nAgent: a/b · session other`;
      assert.equal(parseFooter(body), null, `${opener} ${breakLine}`);
      assert.match(model.footerRefusal(body, 7), /second Agent footer.*keep one/);
    }
  }
  for (const body of [`text\n---\nAgent: a/b · session one\nAgent: a/b · session two`, `text\n${VISIBLE_FOOTER}\n${OTHER_FOOTER}`]) {
    assert.equal(parseFooter(body), null);
    const refusal = model.footerRefusal(body, 7);
    assert.match(refusal, /visible Agent footers.*keep one.*last lines/);
    assert.match(refusal, /newest claim or takeover comment/);
    assert.ok(refusal.includes('gh pr edit 7 --body-file <file>'));
  }
});

test('parseFooter accepts one visible footer followed by a hidden tail without another footer', () => {
  for (const opener of ['<!-- forgotten', '```']) {
    assert.deepEqual(parseFooter(`text\n${VISIBLE_FOOTER}\n${opener}`), expectedFooter, opener);
  }
});

test('parseFooter ignores footers quoted in closed comments and fences on either side', () => {
  const quoted = [`<!--\n${OTHER_FOOTER}\n-->`, `~~~\n${OTHER_FOOTER}\n~~~`];
  for (const quote of quoted) assert.deepEqual(parseFooter(`${quote}\n${VISIBLE_FOOTER}\n${quote}`), expectedFooter, quote);
});

test('parseFooter keeps honest template, marker, prose, table, rule and CRLF bodies', async () => {
  const template = await readFile(new URL('../../.github/groundwork/templates/pull-request.md', import.meta.url), 'utf8');
  const filled = template.replaceAll('<agent>', 'sonnet/claude-code').replaceAll('<session>', 'w87-a1').replace(/<[^>]+>/g, 'filled');
  const controls = [
    filled,
    `<!-- groundwork:released -->\n---\n<!-- groundwork:claim -->\nAgent: sonnet/claude-code · session w87-a1`,
    `Agent: in prose\n| Agent: | value |\n---\nrule\n${VISIBLE_FOOTER}`,
    `    ---\n    Agent: a/b · session other\n${VISIBLE_FOOTER}`,
    `text\r\n${VISIBLE_FOOTER.replaceAll('\n', '\r\n')}\r\n`,
  ];
  for (const body of controls) assert.deepEqual(parseFooter(body), expectedFooter);
});

test('footerSessions names visible then hidden sessions and skips closed quotes', () => {
  const one = '---\nAgent: a/b · session one';
  const two = '---\nAgent: c/d · session two';
  const cases = [
    [`${one}\n${two}`, ['one', 'two']],
    [`${one}\n<!-- open\n${two}`, ['one', 'two']],
    [`\`\`\`\n${two}`, ['two']],
    [`<!--\n${two}\n-->\n${one}`, ['one']],
    [`\`\`\`\n${two}\n\`\`\`\n${one}`, ['one']],
    ['no footer', []],
    [null, []],
  ];
  for (const [body, sessions] of cases) assert.deepEqual(model.footerSessions(body), sessions, String(body));
});

test('footerRefusal explains a missing footer in one line', () => {
  const refusal = model.footerRefusal('text', 7);
  assert.match(refusal, /no Agent footer at its end outside comments and fences.*newest claim or takeover comment.*gh pr edit 7 --body-file <file>/);
  assert.match(refusal, /gh pr edit 7 --body-file <file>`; then rerun the command$/);
  assert.equal(refusal.includes('\n'), false);
});

const TYPE_LABELS = Object.fromEntries(ISSUE_TYPES.map((type) => [`type:${type.toLowerCase()}`, type]));
const labelConfig = { ...loadConfig, issueTypeLabels: TYPE_LABELS };
const typed = (name, labels = []) => ({ number: 5, type: name === null ? null : { name }, labels });
const resolve = (issue, used = labelConfig) => model.resolveIssueType(issue, used);
const refusal = (pattern) => (error) => error instanceof model.IssueTypeError && error instanceof GitHubError
  && pattern.test(error.message) && !error.message.includes('\n');

test('#412 AC1: a native type wins for all five, and a mapped label gives all five without one', () => {
  for (const [label, type] of Object.entries(TYPE_LABELS)) {
    assert.equal(resolve(typed(type, ['type:epic', 'type:bug'])), type);
    for (const labels of [[label], [{ name: label }, { name: 'size:S' }]]) assert.equal(resolve(typed(null, labels)), type);
  }
});

test('#412 AC6: no fuzzy, prefix or inherited-name match, and no fallback without a mapping', () => {
  const misses = [[], ['Type:Epic'], ['type:epic '], ['epic'], ['type:epics'], ['constructor']];
  for (const labels of misses) assert.equal(resolve(typed(null, labels)), null);
  assert.equal(resolve({ number: 5, title: 'type:epic: a title' }), null);
  for (const used of [loadConfig, { ...loadConfig, issueTypeLabels: {} }]) {
    assert.equal(resolve(typed(null, ['type:epic']), used), null);
    assert.equal(resolve(typed('Initiative', ['type:epic']), used), 'Initiative');
  }
});

test('#412 AC1: an unknown native type or two configured labels fail closed, naming the facts', () => {
  assert.throws(() => resolve(typed('Initiative', ['type:epic'])), refusal(/#5 .*"Initiative".*type:epic, .*type:spike.*then rerun/));
  const aliased = { ...labelConfig, issueTypeLabels: { ...TYPE_LABELS, 'kind:bug': 'Bug' } };
  for (const labels of [['type:epic', 'type:bug'], ['type:bug', 'kind:bug']]) {
    assert.throws(() => resolve(typed(null, labels), aliased), refusal(new RegExp(`#5 .*${labels.join(', ')};.*kind:bug.*then rerun`)));
  }
});

test('#412 AC4: loadIssueFacts gives the native facts for label-mapped issue and ancestors, and only reads', async () => {
  const labels = (...names) => names.map((name) => ({ name }));
  const factsFor = async (typeOf, calls) => {
    const client = createFixtureClient(issueRoutes({
      [`GET ${REPO}/issues/5`]: found(issueData({ type: typeOf('Feature'), labels: labels('type:feature', 'size:s') })),
      [`GET ${REPO}/issues/5/parent`]: found(issueData({ number: 3, type: typeOf('Chore'), labels: labels('type:chore') })),
      [`GET ${REPO}/issues/3/timeline?per_page=100`]: found([]),
      [`GET ${REPO}/issues/3/parent`]: found(issueData({ number: 1, type: typeOf('Epic'), body: bodyFor('Epic'), labels: labels('type:epic', 'accepted') })),
      [`GET ${REPO}/issues/1/timeline?per_page=100`]: found([labeledBy('accepted', 'owner1')]),
      [`GET ${REPO}/issues/1/parent`]: missing,
      [PULLS_KEY]: found([pullData()]),
      [`GET ${REPO}/issues/7/comments?per_page=100`]: found([]),
      'POST /graphql': mergeQueueReply(false),
    }), { onCall: (call) => calls.push(call) });
    return loadIssueFacts(client, { ...baseRepo, number: 5 }, { config: labelConfig });
  };
  const calls = [];
  const labelled = await factsFor(() => null, calls);
  assert.deepEqual(labelled, await factsFor((name) => ({ name }), []));
  assert.equal(labelled.type, 'Feature');
  assert.deepEqual(labelled.ancestors.map(({ number, type }) => [number, type]), [[3, 'Chore'], [1, 'Epic']]);
  assert.ok(labelled.ancestors[1].criterionIds.length > 0);
  assert.ok(calls.every(({ method, path }) => method === 'GET' || path === '/graphql'));
});

test('#398 AC1, AC2: facts carry the plan of an unlisted nearest Epic, read once', async () => {
  const calls = [];
  const client = createFixtureClient(issueRoutes({
    [`GET ${REPO}/issues/5/parent`]: found(issueData({ number: 1, type: { name: 'Epic' }, state: 'closed' })),
    [`GET ${REPO}/issues/1/timeline?per_page=100`]: found([]), [`GET ${REPO}/issues/1/parent`]: missing,
    [`GET ${REPO}/pulls?head=acme:plan/1&per_page=100&state=all`]: found([]),
  }), { onCall: ({ path }) => calls.push(path) });
  const plans = new Map();
  const read = (legacyEpics) => loadIssueFacts(client, { ...baseRepo, number: 5 }, { config: { ...loadConfig, legacyEpics }, plans });
  assert.equal('epicPlan' in await read([1]), false);
  assert.ok(calls.every((path) => !path.includes('plan')));
  for (const loaded of [await read([]), await read([])]) {
    const { next, ...plan } = loaded.epicPlan;
    assert.deepEqual([loaded.ancestors[0].state, plan], ['closed', { epic: 1, approved: false, openPlanPr: null, reviewStep: null, sequence: [] }]);
    assert.match(next, /^open a plan\/1 PR/);
  }
  assert.equal(calls.filter((path) => path.includes('head=acme%3Aplan')).length, 1);
});

test('#398 AC2: the nearest Epic decides, by label when listed and by plan when not', () => {
  const epic = (number, extra = {}) => ({ number, type: 'Epic', state: 'open', validLabels: ['accepted'], ...extra });
  const plan = (number, next = null) => ({ epicPlan: { epic: number, next } });
  // A label from the wrong actor is not in validLabels, so it is the missing label here.
  const cases = [
    [[epic(1)], {}, 'accepted ancestor'],
    [[epic(1, { validLabels: [] }), epic(8)], plan(1), 'no accepted ancestor'],
    [[epic(1, { state: 'closed' })], {}, 'Epic #1 is closed'],
    [[epic(8, { state: 'closed' })], plan(8), 'Epic #8 is closed'],
    [[epic(8, { validLabels: [] }), epic(1, { validLabels: [] })], plan(8), 'approved plan'],
    [[epic(8), epic(1)], plan(8, 'merge plan PR #70'), 'Epic #8 has no approved plan: merge plan PR #70'],
    [[epic(8)], {}, 'Epic #8 has no approved plan: its plan was not read; rerun'],
    [[epic(8)], plan(9), 'Epic #8 has no approved plan: its plan was not read; rerun'],
  ];
  for (const [ancestors, extra, reason] of cases) {
    const expected = { status: /^(accepted ancestor|approved plan)$/.test(reason) ? 'ready' : 'proposed', reason };
    assert.deepEqual(deriveStatus(facts({ ancestors, ...extra }), { config, now: NOW }), expected);
  }
  const own = { number: 8, type: 'Epic', ancestors: [epic(1)], validLabels: ['accepted'] };
  assert.deepEqual([status(own), status({ ...own, ...plan(8) })], ['proposed', 'ready']);
});

const adoptionOf = (baselined, adoptedAt = '2026-02-01T00:00:00Z') => ({ adopted: true, adoptedAt: Date.parse(adoptedAt), baselined: new Set(baselined) });
const MARK = '<!-- groundwork:picked-up -->';
const marked = { [`GET ${REPO}/issues/5`]: found(issueData({ body: `${MARK}\nbody` })) };
const parentRoutes = (type, labels = []) => ({
  [`GET ${REPO}/issues/5/parent`]: found(issueData({ number: 1, type: { name: type }, labels: labels.map((name) => ({ name })) })),
  [`GET ${REPO}/issues/1/timeline?per_page=100`]: found(labels.map((name) => labeledBy(name, 'Owner1'))),
  [`GET ${REPO}/issues/1/parent`]: missing,
});
const loadAdopted = (adoption, overrides, config = loadConfig) => loadIssueFacts(
  createFixtureClient(issueRoutes(overrides)), { owner: 'acme', repo: 'app', number: 5 }, { config, adoption },
);

test('#537 AC3, AC4, AC5: loading gives a picked-up issue its standalone chain, and asks no repair of a baselined one', async () => {
  const picked = await loadAdopted(adoptionOf([1, 5]), { ...parentRoutes('Feature'), ...marked });
  assert.deepEqual([picked.adoption, picked.ancestors], ['picked-up', []]);
  assert.deepEqual(picked.retainedAncestors.map((ancestor) => [ancestor.number, ancestor.baselined]), [[1, true]]);
  const plain = await loadAdopted(adoptionOf([]), parentRoutes('Feature'));
  assert.deepEqual([plain.ancestors.length, 'adoption' in plain, 'retainedAncestors' in plain], [1, false, false]);
  const unlisted = await loadAdopted(adoptionOf([1]), { ...parentRoutes('Feature'), ...marked });
  assert.deepEqual(['adoption' in unlisted, unlisted.ancestors.length], [false, 1]);
  const underEpic = await loadAdopted(adoptionOf([5]), { ...parentRoutes('Epic'), ...marked });
  assert.deepEqual([underEpic.ancestors.map((ancestor) => ancestor.number), 'retainedAncestors' in underEpic], [[1], false]);
  assert.deepEqual(deriveStatus(underEpic, { config, now: NOW }), { status: 'proposed', reason: 'no accepted ancestor' });
  const early = '2025-12-01T00:00:00Z';
  for (const overrides of [{}, marked]) {
    const loaded = await loadAdopted(adoptionOf([5, 1], early), { ...parentRoutes('Feature'), ...overrides });
    assert.deepEqual(['adoption' in loaded, loaded.ancestors.map((ancestor) => [ancestor.number, 'baselined' in ancestor])], [false, [[1, false]]]);
  }
  // No plan route is served: a plan read would fail the load.
  const unplanned = await loadAdopted(adoptionOf([1]), parentRoutes('Epic', ['accepted']), { ...loadConfig, legacyEpics: [] });
  assert.equal('epicPlan' in unplanned, false);
  const mapped = { ...loadConfig, issueTypeLabels: { 'type:feature': 'Feature' } };
  const task = { [`GET ${REPO}/issues/5`]: found(issueData({ type: { name: 'Task' } })) };
  const loaded = await loadAdopted(adoptionOf([5]), task, mapped);
  assert.deepEqual([loaded.type, loaded.adoption], [null, 'baselined']);
  await assert.rejects(loadAdopted(adoptionOf([6]), task, mapped), model.IssueTypeError);
});

test('#414 AC2: a baselined issue or Epic is never accepted', async () => {
  const under = await loadAdopted(adoptionOf([1]), parentRoutes('Epic', ['accepted']));
  assert.match(deriveStatus(under, { config, now: NOW }).reason, /^Epic #1 is in the adoption baseline.*pick-up --issue N/);
  const own = deriveStatus(await loadAdopted(adoptionOf([5]), {}), { config, now: NOW });
  assert.equal(own.status, 'proposed');
  assert.match(own.reason, /adoption baseline.*pick-up --issue N/);
});

const FILLED = {
  Outcome: 'o', Serves: 'E1', Scope: 's', Touches: 't', 'Acceptance criteria': '- [ ] AC1 done', 'Verification plan': 'v', Risk: 'low',
  Context: 'c', Reproduction: 'r', 'Expected vs actual': 'e', Goal: 'g', 'Success criteria': '- [ ] E1 x', Constraints: 'c', Plan: 'p',
  Decisions: 'd', 'Open questions': 'q', Question: 'q', Timebox: '2h', Output: 'o',
};
const ORIGINALS = {
  'a checklist': '- [x] shipped\n- [ ] docs\n', 'a fence that holds a heading': 'Example:\n\n```md\n## Scope\n```\n',
  HTML: '<details><summary>log</summary>\n\nboom\n</details>\n', 'an unclosed comment': 'text\n<!-- todo\n## Scope\n',
  'an unclosed fence': '```sh\nnpm test\n', CRLF: 'line one\r\nline two\r\n', 'a Parent line': 'Parent: #3\n\nFix it.\n',
  'its own Context': '## Context\nwhy\n', 'partial form output': '### Scope\n\ns\n', nothing: '',
  'only Serves is missing': `intro\n\n${Object.keys(FILLED).filter((name) => name !== 'Serves').map((name) => `## ${name}\n\n${FILLED[name]}\n`).join('\n')}`,
};

test('#414 AC5: wrapping keeps the original as the end and shows every required heading', () => {
  const pairs = Object.keys(REQUIRED_HEADINGS).flatMap((type) => Object.entries(ORIGINALS).map(([name, original]) => ({ type, name, original })));
  for (const { type, name, original } of pairs) {
    const wrapped = wrapOriginalBody({ type, original, sections: FILLED });
    assert.ok(wrapped.endsWith(original), `${type}: ${name}`);
    const above = wrapped.slice(0, wrapped.length - original.length).trimEnd();
    assert.ok(wrapped.startsWith(MARK) && (above === MARK || above.endsWith('## Original text')), `${type}: ${name}`);
    assert.deepEqual(validateIssueSyntax({ type, body: wrapped }), { ok: true, errors: [] }, `${type}: ${name}`);
    const shown = new Set(parseSections(wrapOriginalBody({ type, original })).sections.map((section) => section.name));
    assert.deepEqual(REQUIRED_HEADINGS[type].filter((heading) => !shown.has(heading)), [], `${type}: ${name}`);
  }
});

test('#414 AC5: complete form output only gets the marker, a marked body nothing, and a CRLF body stays CRLF', () => {
  const form = REQUIRED_HEADINGS.Feature.map((heading) => `### ${heading}\n\n${FILLED[heading]}\n`).join('\n');
  assert.equal(wrapOriginalBody({ type: 'Feature', original: form }), `${MARK}\n${form}`);
  assert.equal(wrapOriginalBody({ type: 'Feature', original: `${MARK}\nx` }), `${MARK}\nx`);
  assert.doesNotMatch(wrapOriginalBody({ type: 'Feature', original: ORIGINALS.CRLF, sections: { Scope: 'a\nb' } }), /(?<!\r)\n/);
});

const OLD_TEXTS = {
  'a required heading': '## Scope\nold\n', 'a heading twice': '## Scope\na\n\n## Scope\nb\n', 'criteria without ids': '## Acceptance criteria\n- [ ] it works\n',
  'an open comment': 'text\n<!-- todo\n', 'an open fence': '```sh\nnpm test\n', 'its own Original text': '## Original text\nearlier\n',
  CRLF: '## Scope\r\nold\r\n\r\n## Original text\r\n', 'headings below its own Original text': `## Original text\n\n${Object.entries(FILLED).map(([name, value]) => `## ${name}\n${value}\n`).join('')}`,
};

test('#573 AC4: whatever the old text holds, the wrapped body is valid for every type and ends with it', () => {
  const pairs = Object.keys(REQUIRED_HEADINGS).flatMap((type) => Object.entries(OLD_TEXTS).map(([name, original]) => ({ type, name, original })));
  for (const { type, name, original } of pairs) {
    const wrapped = wrapOriginalBody({ type, original, sections: FILLED });
    assert.deepEqual(validateIssueSyntax({ type, body: wrapped }), { ok: true, errors: [] }, `${type}: ${name}`);
    assert.ok(wrapped.startsWith(MARK) && wrapped.endsWith(original), `${type}: ${name}`);
  }
});

test('#573 AC4: only the text above ## Original text counts, and only in a marked body', () => {
  const wrapped = wrapOriginalBody({ type: 'Feature', original: '## Touches\nold/path\n', sections: FILLED });
  assert.equal(parseSections(model.normalizeIssueBody('Feature', wrapped)).byName.Touches, 't');
  const unmarked = '## Scope\na\n## Original text\n## Scope\nb\n';
  assert.equal(model.normalizeIssueBody('Feature', unmarked), unmarked);
  const cut = model.normalizeIssueBody('Feature', `${MARK}\r\n## Scope\r\na\r\n## Original text\r\n## Scope\r\nb`);
  assert.equal(cut, `${MARK}\r\n## Scope\r\na\r\n`);
  const stricter = wrapOriginalBody({ type: 'Feature', original: 'x', passes: () => true });
  assert.equal(stricter, `${MARK}\nx`);
});
