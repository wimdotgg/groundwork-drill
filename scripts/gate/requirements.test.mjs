import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertVoice } from './assert-voice.mjs';
import { RERUN_STEP } from './guidance.mjs';
import { evaluateIntegrity, evaluateSize } from './limits.mjs';
import { evaluateBase, isReleaseApp, neededApprovals, pullKind, recordedExceptions, requiredEvaluators } from './requirements.mjs';
import { evaluateReview } from './review.mjs';

const read = (path) => readFileSync(new URL(`../../.github/${path}`, import.meta.url), 'utf8');
const config = { protected: [], ...JSON.parse(read('groundwork/config.json')) };
const codeowners = read('CODEOWNERS');
const prUrl = 'https://github.com/wimdotgg/groundwork/pull/7';
const head = 'a'.repeat(40);
const owner = 'wianvdm';
const agent = 'wimdotgg-agent[bot]';
const dependabot = 'dependabot[bot]';
const release = 'wimdotgg-release[bot]';
const common = ['base', 'metadata', 'approvals', 'checks', 'size', 'integrity'];
const file = (filename, previousFilename = null) => ({ filename, previousFilename });

test('the author, head, head repository and base tell the kind of a PR', () => {
  const pull = { author: agent, headRef: 'issue/5', headRepo: 'o/r', baseRef: 'main', repo: 'o/r' };
  const releasePull = { ...pull, author: release, headRef: 'release-please--branches--main' };
  for (const [change, kind] of [
    [releasePull, 'release'], [{ ...releasePull, author: agent }, 'main'], [{ ...releasePull, headRepo: 'fork/r' }, 'unknown'],
    [{ ...releasePull, headRef: 'issue/5' }, 'unknown'], [{ ...releasePull, baseRef: 'epic/3' }, 'unknown'],
    [{ author: dependabot }, 'dependabot'], [{ author: dependabot, baseRef: 'epic/3' }, 'dependabot'],
    [{ baseRef: 'epic/3' }, 'child'], [{}, 'main'], [{ headRepo: 'fork/r' }, 'main'], [{ baseRef: 'Main' }, 'unknown'],
    [{ baseRef: 'epic/x' }, 'unknown'], [{ baseRef: 'epic/3/x' }, 'unknown'], [{ baseRef: undefined }, 'unknown'], [{ author: '' }, 'unknown'],
  ]) assert.equal(pullKind({ ...pull, ...change }, config), kind, JSON.stringify(change));
});

test('only main and Dependabot PRs need a review, and only a landing needs the landing rule', () => {
  for (const [kind, extra] of [['main', ['review']], ['dependabot', ['review']], ['child', []], ['release', []]]) {
    assert.deepEqual(requiredEvaluators({ kind, landing: null }), [...common, ...extra]);
  }
  assert.deepEqual(requiredEvaluators({ kind: 'main', landing: { epic: 3 } }), [...common, 'review', 'landing']);
});

test('no required evaluator answers skip, for any kind of PR', () => {
  const changed = { ...file('src/a.js'), status: 'modified', additions: 1, deletions: 0, patch: '+run();' };
  for (const [author, headRef, baseRef, pairKind] of [
    [agent, 'issue/5', 'main'], [agent, 'issue/5', 'epic/3'], [agent, 'epic/3', 'main', 'landing'],
    [agent, 'sync/3', 'epic/3', 'sync'], [agent, 'plan/3', 'epic/3', 'plan'],
    [release, 'sync/3', 'epic/3', 'sync'], [release, 'release-please--branches--main', 'main'], [dependabot, 'dependabot/npm_and_yarn/x', 'main'],
  ]) {
    const kind = pullKind({ author, headRef, headRepo: 'o/r', baseRef, repo: 'o/r' }, config);
    const required = requiredEvaluators({ kind, landing: pairKind === 'landing' ? { epic: 3 } : null });
    assert.equal(evaluateReview({ prKind: kind, prUrl }).conclusion === 'skip', !required.includes('review'), headRef);
    assert.equal(required.includes('landing'), pairKind === 'landing', headRef);
    const sync = pairKind === 'sync' ? { conflicted: [], changed: [] } : null;
    const pair = pairKind ? { kind: pairKind, contractErrors: [], sync } : null;
    const facts = { eventName: 'pull_request', author, pair, validLabels: [], files: [changed], changedFiles: 1, pr: { number: 7, headSha: head } };
    // A pass, not only "no skip": it shows that the facts were judged rather than refused as unread.
    for (const evaluate of [evaluateSize, evaluateIntegrity]) assert.equal(evaluate(facts, config, { exception: null, prUrl }).conclusion, 'pass', headRef);
  }
});

const childPull = { number: 7, headRef: 'issue/5', baseRef: 'epic/3' };
const base = (change) => evaluateBase({ kind: 'child', pair: null, pr: childPull, prUrl, files: [file('src/a.js')], ...change });

test('a Dependabot PR is refused unless its base is main', () => {
  const pr = { number: 7, headRef: 'dependabot/npm/x', baseRef: 'epic/3' };
  const [failure, ...rest] = base({ kind: 'dependabot', pr }).failures;
  assert.deepEqual(rest, []);
  assert.match(failure.what, /`epic\/3`/);
  assert.match(failure.why, /Dependency updates go to main/);
  assert.match(failure.next, /gh pr edit https:\S+\/pull\/7 --base main/);
  assert.equal(base({ kind: 'dependabot', pr: { ...pr, baseRef: 'main' }, files: undefined }).conclusion, 'pass');
  assert.match(base({ kind: 'unknown' }).failures[0].next, /--base main/);
  assert.deepEqual(base({ kind: 'unknown', isRetargeted: true }).failures, []);
  const [stray] = base({ kind: 'unknown', isReleaseApp: true, isRetargeted: true }).failures;
  assertVoice(stray);
  assert.match(stray.what, /release App .*`issue\/5` into `epic\/3`/);
  for (const shape of [/release-please branch .* into main/, /sync\/N .* into epic\/N/]) assert.match(stray.why, shape);
  assert.match(stray.next, /token\.mjs exec -- gh pr close https:\S+\/pull\/7/);
});

test('#601 AC8: only the keeper App itself, from sync/N of this repository into epic/N, gets the rules of a sync PR', () => {
  const judged = (change) => {
    const pull = { author: release, headRef: 'sync/9', headRepo: 'o/r', baseRef: 'epic/9', repo: 'o/r', ...change };
    const kind = pullKind(pull, config);
    const facts = { kind, isReleaseApp: isReleaseApp(pull.author, config), pair: { kind: 'sync' }, pr: { number: 7, ...pull }, files: [] };
    const { failures } = base(facts);
    failures.forEach(assertVoice);
    return [kind, failures.map((failure) => failure.kind)];
  };
  assert.deepEqual(judged({}), ['child', []]);
  for (const change of [{ headRepo: 'fork/r' }, { headRepo: null }, { headRepo: undefined }, { baseRef: 'main' }, { headRef: 'sync/undefined', baseRef: 'x' },
    ...['sync/9x', 'xsync/9', 'issue/9', 'plan/9', 'sync/8', undefined].map((headRef) => ({ headRef }))]) {
    assert.deepEqual(judged(change), ['unknown', ['base-release']], JSON.stringify(change));
  }
  // Anybody else is what they were without this rule: the author of an ordinary child, whichever repository the branch is in.
  for (const author of [owner, agent, 'stranger', 'wimdotgg-release', `${release}x`, `x${release}`]) {
    for (const headRepo of ['o/r', 'fork/r']) assert.deepEqual([isReleaseApp(author, config), ...judged({ author, headRepo })], [false, 'child', []], author);
  }
  // It is a child like any other: no rule falls away, and what it brings besides `main` still counts.
  assert.deepEqual(requiredEvaluators({ kind: judged({})[0], landing: null }), common);
  const pair = { kind: 'sync', contractErrors: [], sync: { conflicted: [], changed: [{ path: 'src/a.js', lines: config.limits.prChangedLines + 1 }] } };
  const facts = { eventName: 'pull_request', author: release, pair, validLabels: [], files: [], changedFiles: 1, pr: { number: 7, headSha: head } };
  assert.deepEqual(evaluateSize(facts, config, { exception: null, prUrl }).failures.map(({ kind }) => kind), ['size']);
});

test('a PR into an epic branch may change a plan file only as plan/E or sync/E of that epic', () => {
  assert.equal(base().conclusion, 'pass');
  for (const changed of [file('docs/plans/3.md'), file('notes.md', 'docs/plans/3.md')]) {
    const [failure] = base({ files: [changed] }).failures;
    assert.match(failure.next, /Restore .* change the plan through `plan\/3`/);
    for (const [headRef, pair, conclusion] of [
      ['plan/3', { kind: 'plan' }, 'pass'], ['sync/3', { kind: 'sync' }, 'pass'], ['plan/4', { kind: 'plan' }, 'fail'],
      ['issue/5', null, 'fail'], ['issue/5', { kind: 'plan' }, 'fail'],
    ]) assert.equal(base({ pair, pr: { number: 7, headRef, baseRef: 'epic/3' }, files: [changed] }).conclusion, conclusion, headRef);
  }
  for (const files of [undefined, [{}]]) assert.partialDeepStrictEqual(base({ files }).failures[0], { kind: 'base-unread', next: RERUN_STEP });
});

test('#572 AC3: a child may change a file beside the plans, and no plan', () => {
  // PR #547 changed the README.
  assert.equal(base({ files: [file('docs/plans/README.md'), file('docs/plans/notes/3.md')] }).conclusion, 'pass');
  for (const changed of [file('docs/plans/3.md'), file('docs/plans/README.md', 'docs/plans/3.md')]) {
    assert.deepEqual(base({ files: [file('docs/plans/README.md'), changed] }).failures.map(({ kind }) => kind), ['base-plan']);
  }
});

test('#571 AC7: a task PR into main changes no plan file; a landing carries one, and the README is none', () => {
  const into = (headRef, files) => base({ kind: 'main', pr: { number: 7, headRef, baseRef: 'main' }, files });
  for (const changed of [file('docs/plans/3.md'), file('notes.md', 'docs/plans/3.md')]) {
    const [failure, ...rest] = into('issue/5', [changed]).failures;
    assert.deepEqual([rest, failure.kind], [[], 'base-plan']);
    assert.match(failure.next, /Restore that file as `main` has it .* through `plan\/3`/);
    assert.equal(into('epic/3', [changed]).conclusion, 'pass');
  }
  assert.equal(into('issue/5', [file('docs/plans/README.md')]).conclusion, 'pass');
  // The exact revert of a landing removes its plan file. A child removes none.
  const withStatus = (status, previousFilename = null) => [{ ...file('docs/plans/3.md', previousFilename), status }];
  assert.equal(into('issue/5', withStatus('removed')).conclusion, 'pass');
  for (const changed of [withStatus('added'), withStatus('modified'), withStatus('renamed', 'notes.md'), [{ ...file('notes.md', 'docs/plans/3.md'), status: 'renamed' }]]) {
    assert.deepEqual(into('issue/5', changed).failures.map(({ kind }) => kind), ['base-plan'], JSON.stringify(changed));
  }
  assert.equal(base({ files: withStatus('removed') }).failures[0].kind, 'base-plan');
  assert.equal(into('issue/5', undefined).failures[0].kind, 'base-unread');
});

const needed = (change = {}, settings = config) => neededApprovals({
  kind: 'main', pair: null, landing: null, files: [file('src/a.js')], changedFiles: 1, commitAuthors: [agent], updateType: undefined, codeowners, ...change,
}, settings);
const items = (change, settings) => needed(change, settings).map(({ kind, item }) => `${kind} ${item}`);
const isProtected = (path, change, settings) => items({ files: [file(path)], ...change }, settings).includes(`protected ${path}`);

test('the fixed paths, every CODEOWNERS pattern of this repository and configured paths need the owner', () => {
  assert.deepEqual(needed(), []);
  const fixed = ['.github/workflows/ci.yml', '.groundwork/x', 'docs/plans/3.md', 'AGENTS.md', 'sub/AGENTS.md', 'docs/CODEOWNERS', '.GitHub/x'];
  for (const path of fixed) assert.ok(isProtected(path, { codeowners: '' }), path);
  for (const path of ['scripts/verify.sh', 'scripts/verify-x/a', 'scripts/gate/main.mjs', 'scripts/agent/token.mjs', 'CLAUDE.md', 'version.txt']) {
    assert.ok(isProtected(path), path);
  }
  assert.ok(!isProtected('scripts/agent/next.mjs'));
  assert.ok(isProtected('db/migrations/1.sql', {}, { ...config, protected: ['db/'] }));
  assert.deepEqual(items({ files: [file('src/b.js', 'scripts/ci/a.mjs')] }), ['protected scripts/ci/a.mjs']);
});

test('a CODEOWNERS line without owners still protects, and an unsupported form protects every file', () => {
  assert.ok(isProtected('src/a.js', { codeowners: 'src/' }));
  for (const form of ['/a/**', '!x', 'a?', '[ab]', String.raw`a\ b @o`, '/', './x', 'a//b']) assert.ok(isProtected('src/a.js', { codeowners: form }), form);
  assert.ok(!isProtected('src/a.js', { codeowners: '# src/\n\n/src.js @o\nlib/*.js @o' }));
});

test('a landing, a release, outside commits, a major update and a plan PR need the owner', () => {
  assert.deepEqual(items({ landing: { epic: 3 } }), ['protected Epic landing']);
  assert.deepEqual(items({ kind: 'release', commitAuthors: [release] }), ['protected release PR']);
  assert.deepEqual(items({ commitAuthors: [owner, 'eve', 'eve', ''] }), ['adoption eve', 'adoption unknown author']);
  for (const updateType of ['major', 'other', undefined]) {
    assert.equal(needed({ kind: 'dependabot', commitAuthors: [dependabot], updateType })[0].kind, 'major-update');
  }
  for (const updateType of ['minor', 'patch']) assert.deepEqual(needed({ kind: 'dependabot', updateType }), []);
  assert.deepEqual(needed({ kind: 'dependabot' }, { ...config, dependency: { majorApproval: 'off' } }), []);
  assert.deepEqual(items({ kind: 'child', pair: { kind: 'plan' }, files: [file('docs/plans/3.md')] }), ['protected docs/plans/3.md']);
  assert.deepEqual(needed({ kind: 'child', files: undefined }), []);
});

test('an unread fact gives an unread list, never an empty one', () => {
  for (const change of [
    { files: undefined }, { files: [{ filename: 'a' }] }, { changedFiles: 2 }, { changedFiles: undefined }, { commitAuthors: undefined },
    { commitAuthors: [] }, { commitAuthors: Array(250).fill(agent) }, { commitAuthors: [null] }, { codeowners: undefined },
    { kind: 'unknown' }, { pair: undefined }, { landing: undefined }, { kind: 'child', pair: { kind: 'plan' }, files: undefined },
  ]) assert.equal(needed(change), undefined, JSON.stringify(change).slice(0, 80));
});

test('a landing already needs the owner, so unread commit authors do not make its list unread', () => {
  for (const commitAuthors of [undefined, [], [null], Array(250).fill(agent)]) {
    assert.deepEqual(items({ landing: { epic: 3 }, commitAuthors }), ['protected Epic landing'], String(commitAuthors).slice(0, 80));
  }
  assert.deepEqual(items({ landing: { epic: 3 }, commitAuthors: ['eve'] }), ['protected Epic landing', 'adoption eve']);
});

const review = (body, change = {}) => ({ author: owner, state: 'APPROVED', commitId: head, givenFor: [head], submittedAt: '2026-12-26T10:00:00Z', body, isUnedited: true, ...change });
const seen = { headSha: head, number: 7, owner, cleanBaseUpdateFrom: [], baseChangedAt: null };
const record = (...reviews) => recordedExceptions({ reviews, ...seen });
const lines = 'size-exception: 512/21\r\nintegrity-exception: a b.test.js\nintegrity-exception: old.test.js -> new.test.js';

test('an owner approval of the current head records each exception line', () => {
  const granted = { grantedBy: owner, commitId: head, headSha: head, prNumber: 7 };
  const integrity = { ...granted, items: ['a b.test.js', 'old.test.js -> new.test.js'] };
  assert.deepEqual(record(review(`Fine.\n\n${lines}`), review('', { state: 'COMMENTED', submittedAt: '2026-12-26T11:00:00Z' })),
    { size: { ...granted, items: ['512/21'] }, integrity, names: ['size', 'integrity'] });
});

test('#600 AC3: a link that Gate may read otherwise than GitHub still ends the lines that count', () => {
  const { integrity } = record(review('integrity-exception: a.js\n<https://a.b/1*2*>\nintegrity-exception: b.js'));
  assert.deepEqual(integrity.items, ['a.js']);
});

test('a hidden, quoted or misspelt line, another author or another commit records nothing', () => {
  const line = 'size-exception: 512/21';
  const none = { size: null, integrity: null, names: [] };
  for (const body of [
    ` ${line}`, `    ${line}`, `Size-exception: 512/21`, 'size-exception:512/21', 'size-exception:  512/21', `${line} ok`, `- ${line}`,
    `\`${line}\``, `\`\`\`\n${line}\n\`\`\``, `> ${line}`, `> said:\n${line}`, `- > said:\n${line}`, `<!--\n${line}\n-->`,
    `<details>\n\n${line}\n\n</details>`, `<blockquote>\n${line}`, `<blockquote>\n\n${line}\n\n</blockquote>`, `<del><!-- x -->\n\n${line}`,
    `> said\nmore\n${line}`, `text <br>\n${line}`, `| ${line} |`, `![\n${line}\n](x.png)`, null,
  ]) assert.deepEqual(record(review(body)), none, String(body));
  for (const change of [{ author: agent }, { givenFor: ['b'.repeat(40)] }, { givenFor: null }, { state: 'CHANGES_REQUESTED' }, { state: 'PENDING' }]) {
    assert.deepEqual(record(review(line, change)), none, JSON.stringify(change));
  }
});

test('#572 AC5: a review that was edited, or whose edits were not read, records nothing', () => {
  for (const isUnedited of [false, undefined, null, 'true']) {
    assert.deepEqual(record(review(lines, { isUnedited })), { size: null, integrity: null, names: [] }, String(isUnedited));
    assert.deepEqual(record(review(lines), review(lines, { isUnedited })).names, []);
    const renewed = review(lines, { submittedAt: '2026-12-26T11:00:00Z' });
    assert.deepEqual(record(review(lines, { isUnedited }), renewed).names, ['size', 'integrity']);
  }
});

test('a plain line after a comment, or after the blank line that ends a quote, counts', () => {
  const counted = (before) => record(review(`${before}\nsize-exception: 512/21`)).names.includes('size');
  for (const before of ['<!-- note -->', '> said\n', '## Exceptions', '- checked `<del>`\n']) assert.ok(counted(before), before);
});

test('a tag that a comment cuts up, holds or ends early drops every line after it', () => {
  for (const form of ['<!-- --!> <s> -->', '<!-- x --!> <s>', '<<!-- x -->s>', '<!-- <!-- x --> <s>', '<!<!-- x -->-- <s> -->', '<br><!-- <s> -->']) {
    assert.deepEqual(record(review(`${form}\n\nsize-exception: 512/21`)).names, [], form);
  }
});

const limits = JSON.parse(readFileSync(new URL('../ci/fixtures/gate-limits.json', import.meta.url), 'utf8'));

// The review holds only what the refusal tells the owner to write.
function assertPrintedLinesLift(name, evaluate, facts) {
  const judge = (exception) => evaluate(facts, config, { exception, prUrl: limits.prUrl });
  const body = judge(null).failures.map((failure) => /the line `([^`]+)`/.exec(failure.next)[1]).join('\n');
  const { headSha, number } = facts.pr;
  const recorded = recordedExceptions({ ...seen, reviews: [review(body, { givenFor: [headSha] })], headSha, number });
  assert.equal(judge(recorded[name]).conclusion, 'pass', body);
  return body;
}

test('the line a size or integrity refusal prints is read and lifts that refusal', () => {
  assert.equal(assertPrintedLinesLift('size', evaluateSize, limits.sizeFacts), 'size-exception: 450/2');
  const moved = { status: 'renamed', additions: 0, deletions: 0, patch: null };
  const files = [...limits.integrityFacts.files, { filename: 'src/old.mjs', previousFilename: 'scripts/[id].test.mjs', ...moved }];
  const body = assertPrintedLinesLift('integrity', evaluateIntegrity, { ...limits.integrityFacts, files, changedFiles: files.length });
  assert.match(body, /^integrity-exception: scripts\/\[id\]\.test\.mjs -> src\/old\.mjs$/m);
});

test('the newest owner decision replaces earlier ones, and tied ones must all approve and agree', () => {
  const later = { submittedAt: '2026-12-26T11:00:00Z' };
  for (const state of ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']) {
    assert.deepEqual(record(review(lines), review('', { ...later, state })).names, [], state);
  }
  assert.deepEqual(record(review(lines), review(lines, { state: 'DISMISSED' })).names, []);
  assert.deepEqual(record(review(lines), review('size-exception: 512/21')).names, ['size']);
});

test('unread reviews give no record at all', () => {
  const unread = [undefined, [null], [review(lines, { submittedAt: null })], [review(lines, { state: undefined })], [review(5)]];
  for (const reviews of unread) assert.equal(recordedExceptions({ reviews, ...seen }), null);
});

const approvalFixtures = JSON.parse(readFileSync(new URL('../ci/fixtures/gate-approvals.json', import.meta.url), 'utf8'));

test('an exception line counts under exactly the condition of the approval that holds it', () => {
  const sha = (letter) => letter.repeat(40);
  for (const row of approvalFixtures.viewCases) {
    const holder = review(lines, { commitId: sha(row.commitId), givenFor: row.givenFor && row.givenFor.map(sha), submittedAt: '2026-12-26T07:16:23Z' });
    const { size } = recordedExceptions({ ...seen, reviews: [holder], headSha: sha(row.head), baseChangedAt: row.baseChangedAt ?? null,
      cleanBaseUpdateFrom: row.cleanFrom && row.cleanFrom.map(sha) });
    assert.equal(size?.commitId ?? null, row.why ? null : sha(row.head), row.description);
  }
  assert.deepEqual(recordedExceptions({ ...seen, reviews: [review(lines)], baseChangedAt: undefined }).names, []);
});
