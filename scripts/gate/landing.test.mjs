import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluateLanding } from './landing.mjs';
import { lintClose } from '../agent/plan-lint.mjs';
import { assertVoice } from './assert-voice.mjs';
import { NEW_HEAD_STEP, RERUN_STEP } from './guidance.mjs';

const TEMPLATE = readFileSync(new URL('../../.github/groundwork/templates/pull-request.md', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');
const PR_URL = 'https://github.com/o/r/pull/9';
const HEADING = '## Release notes';
const FILLED = TEMPLATE.replace(`${HEADING}\n`, `${HEADING}\n- Added the lane board.\n`).replace('<issue>', '1');

const url = (number) => `https://github.com/o/r/issues/${number}`;
const task = (number, extra = {}) => ({
  number, title: `Task ${number}`, url: url(number), state: 'closed', stateReason: 'completed', subIssueCount: 0, ...extra,
});
const open = (number, extra = {}) => task(number, { state: 'open', stateReason: null, ...extra });
const notPlanned = (number) => task(number, { stateReason: 'not_planned' });
const decisions = (line) => `## Goal\nx\n\n## Decisions\n${line}\n`;
const evaluate = (facts) => {
  const result = judge(facts);
  result.failures.forEach(assertVoice);
  return result;
};
const judge = (facts = {}) => evaluateLanding({
  landing: { epic: 10, task: null },
  pr: { body: FILLED },
  prUrl: PR_URL,
  epicBody: decisions(''),
  descendants: [task(1)],
  readError: null,
  template: TEMPLATE,
  plannedTasks: null,
  ...facts,
});
const withBody = (body) => evaluate({ pr: { body } });
const items = (result) => result.failures.map((failure) => failure.item);

test('a PR that is not a landing is skipped', () => {
  const result = evaluate({ landing: null });
  assert.equal(result.conclusion, 'skip');
  assert.deepEqual(result.failures, []);
});

test('AC1: each open task is one failure with its URL and next step', () => {
  const result = evaluate({ descendants: [open(1), task(2), open(3)] });
  assert.equal(result.conclusion, 'fail');
  assert.deepEqual(items(result), [url(1), url(3)]);
  assert.match(result.failures[0].what, /#1 `Task 1` is still open/);
  assert.match(result.failures[0].next, /merge it into epic\/10, or close it as not planned .*## Decisions of #10/);
  assert.ok(result.failures[0].next.endsWith(`${NEW_HEAD_STEP} ${RERUN_STEP}`), result.failures[0].next);
});

test('AC1: only an unfinished task blocks a landing', () => {
  const landing = { epic: 10, task: 4 };
  const stage = open(2, { subIssueCount: 2 });
  const cases = [
    [{ descendants: [task(1), task(2)] }, []],
    // A close with no state reason and an unknown state both block.
    [{ descendants: [task(1, { stateReason: null }), task(2, { state: 'OPEN' })] }, [1, 2]],
    // An issue/L landing leaves out only L and judges no stage Feature.
    [{ landing, descendants: [stage, task(3), open(4)] }, []],
    [{ landing, descendants: [stage, open(4), open(6, { subIssueCount: 1 }), open(7)] }, [7]],
  ];
  for (const [facts, blocking] of cases) {
    const result = evaluate(facts);
    assert.equal(result.name, 'landing');
    assert.equal(result.conclusion, blocking.length === 0 ? 'pass' : 'fail');
    assert.deepEqual(items(result), blocking.map(url));
  }
});

const planFailures = (facts) => evaluate(facts).failures.filter(({ kind }) => kind === 'landing-plan-tasks');

test('#571 AC2, AC3: a task on one side only is refused by name, with both ways out', () => {
  const [missing, ...rest] = planFailures({ plannedTasks: [1, 2] });
  assert.deepEqual([rest, missing.item], [[], PR_URL]);
  assert.match(missing.what, /plan .*names #2.* not below Epic #10/);
  assert.match(missing.next, /token\.mjs exec -- gh issue edit 2 --parent 10`.*take #2 out of docs\/plans\/10\.md through a new plan\/10 PR/);
  // Closed or open, a task that the plan does not name is an unapproved part of the landing.
  for (const added of [task(3), open(3)]) {
    const [unplanned, ...others] = planFailures({ plannedTasks: [1], descendants: [task(1), added] });
    assert.deepEqual([others, unplanned.item], [[], url(3)]);
    assert.match(unplanned.what, /#3 `Task 3` is below Epic #10.* does not name it/);
    assert.match(unplanned.next, /gh issue edit 3 --remove-parent`.*add #3 to docs\/plans\/10\.md through a new plan\/10 PR/);
  }
});

test('#571 AC2, AC3: a grouping issue counts by its tasks, whether the plan names it or not', () => {
  const descendants = [task(4, { subIssueCount: 1 }), task(5)];
  for (const plannedTasks of [[5], [4, 5], [10, 5]]) assert.deepEqual(evaluate({ plannedTasks, descendants }).failures, [], String(plannedTasks));
  assert.deepEqual(planFailures({ plannedTasks: [4], descendants }).map(({ item }) => item), [url(5)]);
});

test('#571 AC4: a plan without a readable task list refuses, and a listed Epic has none', () => {
  assert.match(planFailures({ plannedTasks: [] })[0].next, /`- #N`.* docs\/plans\/10\.md through a new plan\/10 PR/);
  for (const plannedTasks of [undefined, '1', ['1'], [null], new Array(1)]) {
    const [failure] = evaluate({ plannedTasks }).failures;
    assert.deepEqual([failure.kind, failure.next], ['landing-unreadable', RERUN_STEP]);
    assert.match(failure.what, /approved plan of #10/);
  }
  assert.deepEqual(evaluate({ plannedTasks: null }).failures, []);
});

const concludeDropped = (epicBody) => evaluate({ epicBody, descendants: [notPlanned(5)] }).conclusion;

test('AC3: a not-planned task without a reason blocks, and NEXT names the accepted words', () => {
  const result = evaluate({ descendants: [notPlanned(5)] });
  assert.deepEqual(items(result), [url(5)]);
  assert.match(result.failures[0].next, /^Add a line in ## Decisions of #10 that names #5/);
  assert.equal(result.failures[0].why, 'The main branch must never hold half of Epic #10.');
  assert.match(result.failures[0].next, /"not planned", "dropped", "won't", "superseded", "duplicate", "obsolete", "no longer" or "cancel"\. Re-run Gate /);
});

test('AC3: a visible Decisions line with the task number and a reason settles it; any other line does not', () => {
  const words = ['not planned', 'Dropped', "won't", 'wont', 'superseded', 'duplicate', 'obsolete', 'no longer', 'cancelled'];
  const settling = [
    '### Goal\nx\n\n### Decisions\n- #5 dropped\n',
    '## Decisions (#7)\n- #5 dropped\n',
    ...words.map((word) => decisions(`- #5: ${word}`)),
    // An unclosed comment below the reason, or one quoted as code, hides nothing.
    ...['- 2026-12-25: #5 dropped, #7 covers it.', '- #5 dropped\n- <!-- x', '- `<!--` x\n- #5 dropped', '[//]: # (#5 dropped)\n- #5 dropped',
      '<?\nx\n?>\n- [#5](https://a.b/5) dropped', '[x]: y\n\n#5 dropped', '- **#5** dropped, see [x](https://a.b)', '- `#5` dropped', '- <https://a.b> #5 dropped', '- x\n    ```\n    y\n    ```\n- #5 dropped'].map(decisions),
  ];
  const blocking = [
    '## Goal\n#5 dropped as obsolete\n',
    // An unclosed comment in a list item hides what follows it, the heading included.
    ...['- <!-- x\n', '<div>'].map((before) => `## Goal\n${before}\n## Decisions\n\n- #5 dropped\n`),
    // Not a plain line, or one that only the reader or only plan-lint sees.
    ...[
      '- #50 dropped as obsolete', '- see #5', '- #5 claimed by another session', '- #5', '- [x] 2026-12-25: #5, #7', '- <!-- x\n- #5 dropped',
      '<!-- #5 dropped as obsolete -->', '```\n#5 dropped as obsolete\n```', '[//]: # (#5 dropped as obsolete)', '- [//]: # (#5 dropped as obsolete)', '<? #5 dropped as obsolete ?>',
      '- <b title="> #5 dropped">x</b>', '- [x](foo\\)-#5) dropped', '- <b>#5</b> dropped',
      '<b title="#5 dropped">x</b>', '[x](y "#5 dropped")', '[#5](y "z") dropped', '![#5 dropped](y)', '[x](y\n"#5 dropped")', '- #5 dropped <b>x</b>',
      '[x](a-#5-dropped)', '- #*5 dropped [x](a-#5-dropped)', '- #*5 dropped\n- <b>#5 dropped</b>', '#5*0* dropped', '#*5 dropped, dropped #5**0**', '[#5](x)0 dropped', '#5**0** dropped', '`#5`0 dropped', '| a |\n|---|\n| b | #5 dropped |', '<details>\n\n- #5 dropped\n\n</details>', '- ~~~\n  #5 dropped\n  ~~~', '- ~~~\n  x\n  ~~~\n#5 dropped', '``` a ` b\n\n#5 dropped',
    ].map(decisions),
  ];
  for (const epicBody of settling) assert.equal(concludeDropped(epicBody), 'pass', epicBody);
  for (const epicBody of blocking) assert.equal(concludeDropped(epicBody), 'fail', epicBody);
});

test('#600 AC3: Gate and plan-lint --close agree on a reason line with a link in angle brackets', () => {
  const planLintAccepts = (line) => !lintClose({ epicCriteria: [], decisions: line, nodes: [{ number: 5, state: 'closed', stateReason: 'not_planned', type: 'Bug' }] }, null)
    .some(({ code }) => code === 'not-planned-without-reason');
  for (const [line, accepted] of [['- #5 not planned, see <https://example.com/a_5_6>', true], ['- **#5** <https://a.b/dropped>', true], ['- #5 dropped <https://a.b/1*2*(3)_4_!@c>', true],
    ['- <https://a.b/#5> dropped', false], ['- #5 see <https://a.b/c>', false]]) {
    assert.deepEqual([planLintAccepts(line), concludeDropped(decisions(line)) === 'pass'], [accepted, accepted], line);
  }
});

test('#575 AC1: a sub-issue of another repository has to go, because a re-run reads it again', () => {
  const [failure] = evaluate({ readError: 'a sub-issue of #10 is malformed or belongs to another repository' }).failures;
  assert.match(failure.next, /^Take .* another repository out .* Re-run Gate /);
});

test('AC3: a reason line the reader does not see is named', () => {
  for (const hidden of ['[//]: # (#5 dropped)', '- <!-- x\n- #5 dropped']) {
    const [failure] = evaluate({ epicBody: decisions(hidden), descendants: [notPlanned(5)] }).failures;
    assert.match(failure.why, /^A reader does not see the reason .*#5.*dropped/);
    assert.match(failure.next, /^Write the reason as a visible line in ## Decisions of #10.* Re-run Gate /);
  }
});

test('AC1, AC3: an unreadable or incomplete fact refuses and names it', () => {
  const cases = [
    ...[undefined, {}, { epic: '10', task: null }].map((landing) => [{ landing }, /which Epic this landing is for/]),
    [{ readError: 'HTTP 502 on sub_issues of #3' }, /sub-issues of #10: `HTTP 502 on sub_issues of #3`/],
    [{ readError: undefined }, /sub-issues of #10/],
    [{ descendants: null }, /sub-issues of #10/],
    [{ descendants: [] }, /sub-issues of #10: the list is missing, empty or incomplete/],
    [{ landing: { epic: 10, task: 4 }, descendants: [task(1)] }, /sub-issues of #10: the list .*incomplete/],
    [{ descendants: [task(1, { subIssueCount: null })] }, /sub-issue count of #1\.$/],
    [{ epicBody: null }, /body of #10/],
    [{ pr: { body: null } }, /the PR body/],
  ];
  for (const [facts, what] of cases) {
    const result = evaluate(facts);
    assert.equal(result.conclusion, 'fail');
    assert.match(result.failures[0].what, what);
    assert.equal(result.failures[0].next, RERUN_STEP);
  }
  const [{ what, next }] = evaluate({ template: null }).failures;
  assert.match(what, /\.github\/groundwork\/templates\/pull-request\.md/);
  assert.ok(next.startsWith('Restore ') && next.endsWith(RERUN_STEP), next);
});

test('a missing or malformed URL falls back to the PR, and without a PR URL the caller is told', () => {
  for (const bad of [undefined, '', 'x', 'https://a\nb']) {
    assert.deepEqual(items(evaluate({ descendants: [open(1, { url: bad }), task(2, { url: bad, subIssueCount: null })] })), [PR_URL, PR_URL]);
    assert.throws(() => evaluate({ prUrl: bad }), { name: 'TypeError', message: 'evaluateLanding requires prUrl' });
  }
});

const above = (text) => FILLED.replace('## Summary', () => `## Summary\n${text}`);
const inside = (text) => FILLED.replace(HEADING, () => `${HEADING}\n${text}`);

function assertRefused(body, line, fix = 'remove the hidden text, or close the comment') {
  const result = withBody(body);
  assert.equal(result.conclusion, 'fail', body);
  assert.equal(result.failures.length, 1);
  const [failure] = result.failures;
  const number = body.split('\n').lastIndexOf(line) + 1;
  assert.ok(failure.what.startsWith(`Line ${number} of the PR body `), failure.what);
  assert.ok(failure.what.includes(line.trim().replace(/\s+/g, ' ').replaceAll('`', "'")), failure.what);
  assert.match(failure.next, new RegExp(`^Edit line ${number} of the PR body: ${fix}`));
  assert.equal(failure.item, PR_URL);
}

// Every variant of these forms stands in visibility.test.mjs.
const HIDING = [
  '[label\n#5 dropped]: https://example.com', '[x]: https://example.com\n"#5 dropped"', '[^n]: x\n\n    #5 dropped',
  '<!--\n#5 dropped\n-->', '- <!-- x\n\n-->\n#5 dropped', '<?\n#5 dropped\n?>', '<![CDATA[\n#5 dropped\n]]>', '<!X\n#5 dropped\n>',
  '<style>\n#5 dropped\n</style>', '<div hidden>\n\n#5 dropped\n\n</div>', '<b title="\n#5 dropped">x</b>',
  '    ~~~\n    <!-- #5 dropped -->\n    ~~~~',
];
test('AC2, AC3: hidden forms hide a reason, and are refused with their line above, inside and around the section', () => {
  for (const form of HIDING) assert.equal(concludeDropped(decisions(form)), 'fail', form);
  const forms = [
    ...HIDING,
    '[//]: # (secret)',
    '- [//]: # (secret)',
    '> 1. [x]: https://example.com "secret"',
    '[^note]: secret',
    '[', '[foo\\\nbar]: https://example.com "secret"',
    '<?secret?>',
    'text <?secret?>',
    '<!DOCTYPE secret>',
    '<![CDATA[secret]]>',
    '<!-- secret -->',
    '- <!-- secret', '<!-- secret',
    '<!-- groundwork:x and secret -->',
    '\\` <!-- secret --> \\`',
  ];
  for (const form of forms) {
    assertRefused(above(form), form.split('\n')[0]);
    assertRefused(inside(form), form.split('\n')[0]);
  }
  assertRefused(`<style>\n${HEADING}\n- Added x.\n</style>`, '<style>');
});

test('AC2: inside the section only plain lines pass, above it a closed construct may stand', () => {
  const lines = ['- Added <secret text> x.', '<img alt="secret">', '- <b>x</b>', 'x </b>', '- x<br>', '<details>', '[x](https://a.b "secret")', '![secret](https://a.b)', '[x][secret]', '| x |', '\\<b>'];
  for (const line of lines) {
    assertRefused(inside(line), line);
    assert.deepEqual(withBody(above(`${line}\n${line === '<details>' ? '</details>\n' : ''}\n`)).failures, [], line);
  }
  assert.deepEqual(withBody(inside('- Added `<secret text>` and <https://example.com>.\n- See [x](https://example.com).')).failures, []);
  // A fold that holds the heading or is not closed before it; parseSections takes the first heading it finds.
  const place = 'start `## Release notes` at the beginning of a line, outside any <details> or HTML block, and close such a block before it';
  for (const body of [`<details>\n\n${HEADING}\n`, `<details>\n\n${HEADING}\n</details>\n\n`, `<div>\n${HEADING}\n- x`]) assertRefused(body, HEADING, place);
  assertRefused(`  ${HEADING}\n- x`, `  ${HEADING}`, place);
  for (const first of ['<details>\n\n## Release notes\nx\n\n</details>\n', '## Release notes\u00a0\nx']) assert.equal(withBody(`${first}\n${HEADING}\n- x`).conclusion, 'fail');
});

test('AC2: a comment or instruction before the heading does not skip the checks', () => {
  const lines = [`<!-- secret -->${HEADING}`, `<!---->${HEADING}`, `<?pi?>${HEADING}`, '##<!-- x --> Release notes'];
  for (const line of lines) {
    assertRefused(`${line}\n- x`, line);
    assertRefused(`[//]: # (hidden)\n${line}\n- x`, '[//]: # (hidden)');
  }
});

const TEMPLATE_NOTE = TEMPLATE.split('\n').find((line) => line.startsWith('<!-- Only plan/E and epic/E PRs use'));
const EDITED = FILLED.replace('other PRs leave it empty. An', 'secret. An');
const REFUSED = [
  ['a fence inside the section', inside('```'), '```'],
  ['a template comment inside the section', inside(TEMPLATE_NOTE), TEMPLATE_NOTE],
  ['an edited template comment', EDITED, EDITED.split('\n').find((line) => line.includes('secret'))],
];
for (const [form, body, line] of REFUSED) test(`AC2: ${form} is refused`, () => assertRefused(body, line));

test('AC2: a section heading that opens no section is refused', () => {
  const hidden = [
    `\`\`\`\n${HEADING}\n- x\n\`\`\``,
    `~~~\n${HEADING}\n- x`,
    `<!--\n${HEADING}\n- x\n-->`,
    `<!-- ${HEADING} -->`,
    `  ${HEADING}\n- x`,
    `\`\`\` a \` b\n${HEADING}\n- x`,
    `${HEADING}\u00a0\n- x`,
  ];
  for (const body of hidden) assert.equal(withBody(body).conclusion, 'fail', body);
  assert.match(withBody(hidden[0]).failures[0].what, /^Line 2 .*opens no section/);
});

test('AC2: the filled template, an empty visible section and no heading all pass', () => {
  const bodies = [
    FILLED,
    FILLED.replaceAll('\n', '\r\n'),
    TEMPLATE,
    'No sections here.\n<!-- unclosed',
    'Describes the `## Release notes` section.',
    `${HEADING}\n\n## State\n<!-- note -->`,
    `${HEADING}\n- Added x.\n\n---\nAgent: a/b · session s1\n\n<!-- groundwork:released -->`,
    `<!-- groundwork:fmt -->\n${HEADING}\n`,
    `Uses \`<!--\`, \`<?php\` and \`[a]: b\`.\n- [ ] box\n[link](https://example.com)\n${HEADING}\n`,
    `\`\`\`\n[//]: # (shown as code)\n\`\`\`\n${HEADING}\n`,
  ];
  for (const body of bodies) assert.deepEqual(withBody(body).failures, [], body);
});

test('a template full of comment openings is read at once', () => {
  const start = performance.now();
  assert.equal(evaluate({ pr: { body: HEADING }, template: '<!--'.repeat(16_000) }).conclusion, 'pass');
  assert.ok(performance.now() - start < 1000);
});

test('a landing reports open tasks and hidden text together', () => {
  const result = evaluate({ descendants: [open(1)], pr: { body: above('<?x?>') } });
  assert.deepEqual(items(result), [url(1), PR_URL]);
});
