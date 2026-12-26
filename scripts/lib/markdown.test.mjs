import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  stripCommentsAndFences, parseSections, findClosingRefs, criterionIds, parseTable,
  parseStateSection, templatePlaceholders, replaceSection, hasMarker, hasMarkerLine, removeMarkerLine, addMarker,
  removeMarker, formFieldLabels, fillTemplate, templateSection, unclosedComment, firstHiddenLine,
} from './markdown.mjs';
import { validateIssueBody } from './issue-model.mjs';

test('stripCommentsAndFences removes backtick and tilde fences and multi-line comments', () => {
  const text = ['a', '```js', 'x', '```', 'b', '~~~~', 'y', '~~~~', 'c <!-- one', 'two --> d'].join('\n');
  assert.equal(stripCommentsAndFences(text), ['a', 'b', 'c  d'].join('\n'));
});

test('stripCommentsAndFences: a shorter or different fence does not close', () => {
  const text = ['```', '~~~', '``', 'inside', '```', 'out'].join('\n');
  assert.equal(stripCommentsAndFences(text), 'out');
});

test('stripCommentsAndFences: unclosed fence runs to the end', () => {
  assert.equal(stripCommentsAndFences('a\n```\nb\nc'), 'a\n');
});

test('parseSections ends the last section at the PR footer break', () => {
  const body = '## Summary\nx\n\n## State\nDone: x\nOpen: y\n\n---\nAgent: a/b · session s1\n\n<!-- groundwork:released -->\n';
  const { sections } = parseSections(body);
  assert.equal(sections[1].content, 'Done: x\nOpen: y');
});

test('parseSections keeps content after a --- rule that is not the footer break', () => {
  const issue = '## Acceptance criteria\n- [ ] AC1 a\n\n---\n\n- [ ] AC2 b\n';
  assert.match(parseSections(issue).byName['Acceptance criteria'], /AC2/);
  const moreSections = '## State\nDone: x\n---\n## Next\nz\nAgent: a/b · session s1\n';
  assert.equal(parseSections(moreSections).byName.State, 'Done: x\n---');
});

test('parseSections strips the trailing group, reports duplicates, ignores fenced headings', () => {
  const body = [
    '## Goal', 'one', '',
    '## State  (checkpoint 3 · 2026-11-16 14:20 · m/h · session a1b2)', 'Done: AC1', '',
    '```', '## Hidden', '```',
    '<!--', '## Commented', '-->',
    '### Sub', 'stays in State',
    '## Goal', 'again',
  ].join('\n');
  const result = parseSections(body);
  assert.deepEqual(result.sections.map((s) => s.name), ['Goal', 'State', 'Goal']);
  assert.equal(result.sections[1].line, '## State  (checkpoint 3 · 2026-11-16 14:20 · m/h · session a1b2)');
  assert.deepEqual(result.duplicates, ['Goal']);
  assert.equal(result.byName.Goal, 'one');
  assert.match(result.byName.State, /^Done: AC1/);
  assert.match(result.byName.State, /### Sub/);
  assert.equal('Hidden' in result.byName, false);
  assert.equal('Commented' in result.byName, false);
});

test('findClosingRefs handles all nine keywords in mixed case', () => {
  const words = ['close', 'closes', 'closed', 'fix', 'fixes', 'fixed', 'resolve', 'resolves', 'resolved'];
  const body = words.map((w, i) => `${i % 2 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)} #${i + 1}`).join('\n');
  const refs = findClosingRefs(body);
  assert.deepEqual(refs.map((r) => r.keyword), words);
  assert.deepEqual(refs.map((r) => r.number), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.ok(refs.every((r) => r.owner === null && r.repo === null));
});

test('findClosingRefs reads cross-repo refs and skips comments, fences and non-keywords', () => {
  const body = [
    'Fixes wimdotgg/groundwork#12',
    '<!-- Closes #5 -->',
    '```', 'Resolves #6', '```',
    'prefixes #7 and unfixed #8 and see #9',
    'Closes: #10',
  ].join('\n');
  assert.deepEqual(findClosingRefs(body), [
    { keyword: 'fixes', owner: 'wimdotgg', repo: 'groundwork', number: 12 },
    { keyword: 'closes', owner: null, repo: null, number: 10 },
  ]);
});

test('criterionIds keeps order and duplicates for [ ] and [x]', () => {
  const content = ['- [ ] E1 first', '- [x] E2 second', '- [ ] E1 again', '- [ ] AC3 other prefix', 'E4 not a checklist', '- [ ] E10 ten'].join('\n');
  assert.deepEqual(criterionIds(content, 'E'), ['E1', 'E2', 'E1', 'E10']);
  assert.deepEqual(criterionIds(content, 'AC'), ['AC3']);
});

test('parseTable returns the first table with trimmed cells', () => {
  const content = ['intro', '| Name | Value |', '|:--|--:|', '|  a  |  1 |', '| b | 2 |', '', '| X |', '|---|', '| z |'].join('\n');
  assert.deepEqual(parseTable(content), [{ Name: 'a', Value: '1' }, { Name: 'b', Value: '2' }]);
  assert.deepEqual(parseTable('no table'), []);
});

const STATE = [
  '## State  (checkpoint 3 · 2026-11-16 14:20 · <model>/<harness> · session a1b2)',
  'Done:        AC1, AC2 (tests: handler.test.ts › rejects empty input)',
  'In progress: AC3, validation error mapping in src/api/errors.ts',
  'Next:        wire error codes into the form; then AC4',
  'Proven:      AC1, AC2 (CI run #482)',
  'Unproven:    AC3, AC4',
  'Rejected:    zod .refine for cross-field check, error path lost in nested arrays',
  'Gotchas:     test DB needs `npm run db:reset` after pulling main',
  'Open:        none',
].join('\n');

test('parseStateSection parses the 6.5 example', () => {
  const { header, fields } = parseStateSection(STATE);
  assert.deepEqual(header, { checkpoint: '3', at: '2026-11-16 14:20', agent: '<model>/<harness>', session: 'a1b2' });
  assert.equal(fields.Done, 'AC1, AC2 (tests: handler.test.ts › rejects empty input)');
  assert.equal(fields['In progress'], 'AC3, validation error mapping in src/api/errors.ts');
  assert.equal(fields.Open, 'none');
  assert.equal(Object.keys(fields).length, 8);
});

test('parseStateSection gives null for missing header parts', () => {
  const partial = parseStateSection('## State  (checkpoint 2 · 2026-11-16 09:00)\nOpen: none');
  assert.deepEqual(partial.header, { checkpoint: '2', at: '2026-11-16 09:00', agent: null, session: null });
  const bare = parseStateSection('## State\nOpen: none');
  assert.deepEqual(bare.header, { checkpoint: null, at: null, agent: null, session: null });
  assert.equal(bare.fields.Open, 'none');
});

test('templatePlaceholders lists unique tokens and ignores comments and fences', () => {
  const template = ['## State  (checkpoint <n> · <date> · <model>/<harness> · session <id>)', '<!-- <hidden> -->', '```', '<fenced>', '```', 'Done: <ids>', 'Next: <model>'].join('\n');
  assert.deepEqual(templatePlaceholders(template), ['<n>', '<date>', '<model>', '<harness>', '<id>', '<ids>']);
  assert.deepEqual(templatePlaceholders('all filled'), []);
});

test('replaceSection replaces content and keeps the heading and neighbours', () => {
  const body = '## A\nold\n\n## B  (x)\nkeep\n';
  assert.equal(replaceSection(body, 'A', 'new'), '## A\nnew\n\n## B  (x)\nkeep\n');
  assert.equal(replaceSection(body, 'B', 'fresh\n'), '## A\nold\n\n## B  (x)\nfresh\n');
});

test('replaceSection appends a missing section and replaces the heading when content has one', () => {
  assert.equal(replaceSection('## A\nx\n', 'State', 'Open: none'), '## A\nx\n\n## State\nOpen: none\n');
  assert.equal(replaceSection('', 'State', 'Open: none'), '## State\nOpen: none\n');
  assert.equal(replaceSection('## State  (checkpoint 1)\nold\n\n## Z\nz', 'State', '## State  (checkpoint 2)\nnew'), '## State  (checkpoint 2)\nnew\n\n## Z\nz\n');
});

test('replaceSection ignores headings in fences and comments', () => {
  const body = '```\n## A\n```\n<!--\n## A\n-->\n## A\nreal\n';
  assert.equal(replaceSection(body, 'A', 'x'), '```\n## A\n```\n<!--\n## A\n-->\n## A\nx\n');
});

test('markers: has, add (idempotent), remove', () => {
  assert.equal(hasMarker('x', 'claim'), false);
  const added = addMarker('body text\n', 'claim');
  assert.equal(added, 'body text\n\n<!-- groundwork:claim -->\n');
  assert.equal(hasMarker(added, 'claim'), true);
  assert.equal(addMarker(added, 'claim'), added);
  assert.equal(removeMarker(added, 'claim'), 'body text\n');
  assert.equal(removeMarker('a\n<!-- groundwork:x -->\nb\n', 'x'), 'a\nb\n');
  assert.equal(removeMarker('a', 'x'), 'a');
  assert.equal(hasMarker('<!-- groundwork:alert:.github/workflows/ci.yml -->', 'alert:.github/workflows/ci.yml'), true);
  assert.equal(hasMarker('<!-- groundwork:released -->', 'claim'), false);
});

test('hasMarkerLine accepts only a standalone live marker line', () => {
  const marker = '<!-- groundwork:released -->';
  const cases = [
    [marker, true], [`   ${marker} \t`, true], [`    ${marker}`, false],
    [`\`${marker}\``, false], [`${marker} text`, false],
    [`<!--\n${marker}\n-->`, false], [`\`\`\`\n${marker}\n\`\`\``, false],
    [`<!-- open\n${marker}`, false], [`<!-- other -->\n${marker}`, true],
    [`<!-- open\n${marker}\n\ntext\n${marker}`, true],
  ];
  for (const [body, expected] of cases) assert.equal(hasMarkerLine(body, 'released'), expected, body);
  assert.equal(hasMarkerLine(marker, 'claim'), false);
  const mixed = `<!-- open\n${marker}\ntext\n${marker}\n\`${marker}\``;
  assert.equal(removeMarkerLine(mixed, 'released'), `<!-- open\n${marker}\ntext\n\`${marker}\``);
});

test('formFieldLabels reads label values by regex', () => {
  const yaml = [
    'name: Feature', 'body:', '  - type: textarea', '    attributes:', '      label: Outcome',
    '      description: "label: not this"', '  - type: textarea', '    attributes:',
    '      label: "Acceptance criteria"', '  - type: dropdown', '    attributes:', "      label: 'Risk'",
  ].join('\n');
  assert.deepEqual(formFieldLabels(yaml), ['Outcome', 'Acceptance criteria', 'Risk']);
});

const crlf = (text) => text.replace(/\n/g, '\r\n');

test('CRLF input: sections, fences, State fields, labels, tables, ids, markers', () => {
  const body = crlf('## Goal\none\n```\n## Hidden\n```\n## State  (checkpoint 1 · 2026-11-16 09:00 · m/h · session s1)\nDone: AC1\nOpen: none\n');
  const parsed = parseSections(body);
  assert.deepEqual(parsed.sections.map((s) => s.name), ['Goal', 'State']);
  assert.equal(parsed.byName.Goal, 'one');
  const state = parseStateSection(parsed.sections[1]);
  assert.deepEqual(state.fields, { Done: 'AC1', Open: 'none' });
  assert.equal(state.header.session, 's1');
  assert.equal(stripCommentsAndFences(crlf('a\n```\nx\n```\nb')), 'a\nb');
  assert.deepEqual(formFieldLabels(crlf('label: One\nlabel: "Two"')), ['One', 'Two']);
  assert.deepEqual(parseTable(crlf('| A |\n|---|\n| 1 |')), [{ A: '1' }]);
  assert.deepEqual(criterionIds(crlf('- [ ] E1 x\n- [x] E2 y'), 'E'), ['E1', 'E2']);
  assert.deepEqual(findClosingRefs(crlf('<!--\nCloses #1\n-->\nCloses #2')).map((r) => r.number), [2]);
  assert.equal(addMarker(crlf('x\n'), 'claim'), 'x\n\n<!-- groundwork:claim -->\n');
  assert.equal(replaceSection(crlf('## A\nold\n'), 'A', 'new'), '## A\nnew\n');
});

test('findClosingRefs matches full URLs after a keyword', () => {
  const refs = findClosingRefs('Closes #5\nFixes https://github.com/wimdotgg/groundwork/issues/6\nResolves https://github.com/o/r/pull/7');
  assert.deepEqual(refs, [
    { keyword: 'closes', owner: null, repo: null, number: 5 },
    { keyword: 'fixes', owner: 'wimdotgg', repo: 'groundwork', number: 6 },
    { keyword: 'resolves', owner: 'o', repo: 'r', number: 7 },
  ]);
});

test('parseStateSection accepts a parseSections entry', () => {
  const { sections } = parseSections(STATE);
  const fromEntry = parseStateSection(sections[0]);
  assert.deepEqual(fromEntry, parseStateSection(STATE));
  assert.equal(fromEntry.header.checkpoint, '3');
});

test('a fence marker inside a comment does not hide a later closing ref', () => {
  const body = '<!--\n```\n-->\nCloses #6\n';
  assert.deepEqual(findClosingRefs(body).map((r) => r.number), [6]);
  assert.equal(stripCommentsAndFences('```\n<!--\n```\nlive\n-->'), 'live\n-->');
});

test('parseStateSection header without the agent part', () => {
  const { header } = parseStateSection('## State  (checkpoint 4 · 2026-11-16 10:00 · session zz9)\nOpen: none');
  assert.deepEqual(header, { checkpoint: '4', at: '2026-11-16 10:00', agent: null, session: 'zz9' });
});

test('formFieldLabels skips checkbox option labels', () => {
  const yaml = '      label: Confirm\n      options:\n        - label: I agree\n        - label: "Me too"\n';
  assert.deepEqual(formFieldLabels(yaml), ['Confirm']);
});

test('parseSections handles a "constructor" heading', () => {
  const result = parseSections('## constructor\nx\n## Other\ny');
  assert.equal(result.byName.constructor, 'x');
  assert.deepEqual(result.duplicates, []);
});

test('unclosed line-start comments hide the tail from every Markdown scan', () => {
  assert.deepEqual(findClosingRefs('<!-- hidden\nCloses #7'), []);
  assert.deepEqual(findClosingRefs('before <!-- literal\nCloses #7').map((ref) => ref.number), [7]);
  for (const indent of ['', ' ', '  ', '   ']) {
    assert.deepEqual(findClosingRefs(`${indent}<!-- hidden\nCloses #7`), []);
  }
  for (const indent of ['    ', '\t']) {
    assert.deepEqual(findClosingRefs(`${indent}<!-- literal\nCloses #7`).map((ref) => ref.number), [7]);
  }
  const body = '## Visible\nyes\n   <!-- hidden\n## Hidden\nCloses #7';
  assert.deepEqual(parseSections(body).sections.map((section) => section.name), ['Visible']);
  assert.deepEqual(findClosingRefs(body), []);
  assert.equal(replaceSection(body, 'Visible', 'new'), '## Visible\nnew\n\n   <!-- hidden\n## Hidden\nCloses #7\n');
});

test('unclosed comment masking handles literal openers, short comments and CRLF', () => {
  const mixed = 'before <!-- literal\nCloses #7\n<!-- hidden\nCloses #8';
  assert.deepEqual(findClosingRefs(mixed).map((ref) => ref.number), [7]);
  const closedFirst = '<!-- Closes #6 -->\nCloses #7\n<!-- hidden\nCloses #8';
  assert.deepEqual(findClosingRefs(closedFirst).map((ref) => ref.number), [7]);
  for (const opener of ['<!-->', '<!--->']) {
    assert.deepEqual(findClosingRefs(`${opener}\nCloses #7`).map((ref) => ref.number), [7]);
    const followedByComment = `Closes #5\n${opener}\nCloses #999\n<!-- closed -->`;
    assert.deepEqual(findClosingRefs(followedByComment).map((ref) => ref.number), [5, 999]);
  }
  assert.deepEqual(findClosingRefs(crlf('Closes #6\n<!-- hidden\nCloses #7')).map((ref) => ref.number), [6]);
  assert.deepEqual(findClosingRefs('Closes #6\n<!--').map((ref) => ref.number), [6]);
  assert.equal(stripCommentsAndFences('Closes #6\n<!--'), 'Closes #6\n');
  assert.deepEqual(findClosingRefs('```\n<!-- hidden\n```\nCloses #7').map((ref) => ref.number), [7]);
});

test('replaceSection inserts before a hidden tail and replaces it on a second run', () => {
  const tail = '  <!-- hidden\n## State\nold\nkeep these bytes !\n';
  const once = replaceSection(`## A\nx\n${tail}`, 'State', 'new');
  assert.equal(once, `## A\nx\n\n## State\nnew\n\n${tail}`);
  assert.ok(once.endsWith(tail));
  assert.equal(replaceSection(once, 'State', 'next'), `## A\nx\n\n## State\nnext\n\n${tail}`);
});

test('replaceSection ends a visible last section at the hidden tail', () => {
  const body = '## A\nold\n<!-- hidden\nkeep\n';
  assert.equal(replaceSection(body, 'A', 'new'), '## A\nnew\n\n<!-- hidden\nkeep\n');
  assert.equal(replaceSection(crlf(body), 'A', 'new'), '## A\nnew\n\n<!-- hidden\nkeep\n');
});

test('templateSection stops at the hidden tail and round-trips through replaceSection', () => {
  const body = '## Decisions\nold\n<!-- hidden\nkeep\n';
  const section = templateSection(body, 'Decisions');
  assert.equal(section, 'old');
  const updated = replaceSection(body, 'Decisions', `${section}\n- new line`);
  assert.equal(updated, '## Decisions\nold\n- new line\n\n<!-- hidden\nkeep\n');
  assert.equal(updated.match(/<!-- hidden/g).length, 1);
  assert.ok(updated.indexOf('- new line') < updated.indexOf('<!-- hidden'));
});

test('replaceSection inserts before the first of two hidden-tail openers', () => {
  const body = '## A\nx\n<!-- first\nhidden\n<!-- second\nmore\n';
  assert.equal(
    replaceSection(body, 'Decisions', 'new'),
    '## A\nx\n\n## Decisions\nnew\n\n<!-- first\nhidden\n<!-- second\nmore\n',
  );
});

test('validateIssueBody rejects Spike sections hidden by an unclosed comment', () => {
  const sections = '## Question\nQ\n## Serves\nE1\n## Timebox\n1h\n## Output\nO';
  assert.deepEqual(validateIssueBody({ type: 'Spike', body: sections }), { ok: true, errors: [] });
  const result = validateIssueBody({ type: 'Spike', body: `<!-- hidden\n${sections}` });
  assert.equal(result.ok, false);
  const suffix = ': the unclosed comment on line 1 hides it; close the comment with --> before that heading.';
  assert.deepEqual(result.errors, [
    `Missing section ## Question${suffix}`, `Missing section ## Serves${suffix}`,
    `Missing section ## Timebox${suffix}`, `Missing section ## Output${suffix}`,
  ]);
});

test('parseStateSection appends continuation lines to the previous field', () => {
  const { fields } = parseStateSection('## State\nNext: first step\n  then the second\nOpen: none');
  assert.equal(fields.Next, 'first step\nthen the second');
  assert.equal(fields.Open, 'none');
});

test('replaceSection ends with exactly one newline', () => {
  assert.equal(replaceSection('## A\nx\n\n\n', 'A', 'y\n\n'), '## A\ny\n');
  assert.equal(replaceSection('## A\nx', 'B', 'y'), '## A\nx\n\n## B\ny\n');
});

test('findClosingRefs ignores inline code spans', () => {
  const body = 'Use `Closes #1` here, also ``Fixes #2``\nCloses #3';
  assert.deepEqual(findClosingRefs(body).map((r) => r.number), [3]);
});

test('replaceSection stops at a --- footer line', () => {
  const body = '## State\nold\n---\nfooter text\n';
  assert.equal(replaceSection(body, 'State', 'new'), '## State\nnew\n\n---\nfooter text\n');
  assert.equal(replaceSection('```\n---\n```\n## S\nold', 'S', 'n'), '```\n---\n```\n## S\nn\n');
});

test('fillTemplate fills every occurrence and leaves comments and fences alone', () => {
  const template = ['<a> and <a>, <b c>', '<!-- <a> -->', '```', '<a>', '```'].join('\n');
  const result = fillTemplate(template, { a: 'X', 'b c': 2 });
  assert.equal(result.text, ['X and X, 2', '<!-- <a> -->', '```', '<a>', '```'].join('\n'));
  assert.deepEqual(result.unfilled, []);
});

test('fillTemplate reports unfilled placeholders once and keeps them in the text', () => {
  const result = fillTemplate('<a> <b> <b>', { a: 'X', unused: 'Y' });
  assert.equal(result.text, 'X <b> <b>');
  assert.deepEqual(result.unfilled, ['<b>']);
});

test('fillTemplate does not fill a placeholder that a value introduces', () => {
  const result = fillTemplate('<a> <b>', { a: '<b>', b: 'Z' });
  assert.equal(result.text, '<b> Z');
  assert.deepEqual(result.unfilled, []);
});

test('fillTemplate counts null and undefined values as unfilled and accepts null values', () => {
  const result = fillTemplate('#<a> <b> <c>', { a: undefined, b: null, c: 0 });
  assert.equal(result.text, '#<a> <b> 0');
  assert.deepEqual(result.unfilled, ['<a>', '<b>']);
  assert.deepEqual(fillTemplate('<a>', null), { text: '<a>', unfilled: ['<a>'] });
  assert.deepEqual(fillTemplate('<a>', undefined), { text: '<a>', unfilled: ['<a>'] });
});

test('templateSection handles CRLF and ignores a heading inside a fence', () => {
  const file = '## One\r\nfirst\r\n```\r\n## Two\r\n```\r\n<!-- groundwork:claim -->\r\n\r\n## Three\r\nthird\r\n';
  assert.equal(templateSection(file, 'One'), 'first\n```\n## Two\n```\n<!-- groundwork:claim -->');
  assert.equal(templateSection(file, 'Two'), null);
  assert.equal(templateSection(file, 'Three'), 'third');
});

test('templateSection returns the raw section with markers, or null', () => {
  const file = '## One\nfirst <n>\n<!-- groundwork:claim -->\n\n## Two\n<!-- ## Three -->\nsecond\n';
  assert.equal(templateSection(file, 'One'), 'first <n>\n<!-- groundwork:claim -->');
  assert.equal(templateSection(file, 'Two'), '<!-- ## Three -->\nsecond');
  assert.equal(templateSection(file, 'Three'), null);
});

test('unclosedComment names the hidden tail headings and source line', () => {
  const body = crlf('## Visible\nyes\n<!-- hidden\n## Goal (draft)\ng\n## State  (checkpoint 1)\n');
  assert.deepEqual(unclosedComment(body), { line: 3, sections: ['Goal', 'State'] });
  assert.equal(unclosedComment('<!-- closed -->\n## Goal'), null);
  assert.equal(unclosedComment('before <!-- literal\n## Goal'), null);
});

test('firstHiddenLine returns the first full hidden source line in one section', () => {
  const cases = [
    ['## Release notes\n<!-- note -->', '<!-- note -->'],
    ['## Release notes\n- ok <!-- note -->', '- ok <!-- note -->'],
    ['## Release notes\n```js\n- x\n```', '```js'],
    ['## Release notes\n- ok\n<!-- hidden', '<!-- hidden'],
    ['<!-- outside -->\n## Release notes\n- `ok`', null],
    ['## Release notes\n- ok\n## State\n<!-- hidden -->', null],
    ['## Release notes\n- ok\n---\nAgent: a/b · session s1\n<!-- groundwork:released -->', null],
  ];
  for (const [body, expected] of cases) assert.equal(firstHiddenLine(body, 'Release notes'), expected, body);
});

test('a comment opener inside an inline code span stays text; the first opener wins', () => {
  const cases = [
    ['span before a second reference', 'Closes #1\nuse `<!--` here\nCloses #2\n<!-- note -->', [1, 2]],
    ['double backtick span', 'a ``<!-- ` x`` b\nCloses #2\n<!-- note -->', [2]],
    ['escaped backtick', 'a \\`<!-- b\nCloses #9\n-->\nCloses #2', [2]],
    ['unmatched backtick before a comment', 'a ` b <!-- Closes #9 --> c\nCloses #2', [2]],
    ['comment holding backticks', 'x <!-- a ` b --> Closes #2 ` y', [2]],
    ['HTML block line inside an open run', 'a ` b\n<!-- Closes #9 -->\nCloses #2 `', [2]],
    ['block quote continuation', '>> see `foo\n>> bar` Closes #2 and `x`\n\n> ```\n> Closes #8\n> ```', [2]],
    ['raw HTML block', '<section>\n`<!-- x` Closes #9 -->\n</section>\n\nCloses #2', [2]],
    ['fence in a list item', '1. a\n\n    ```\n    b\n\n    Closes #8\n    ```\n\nCloses #2', [2]],
    ['table cell', '| a | b |\n|---|---|\n| x ` | <!-- q ` Closes #9 --> |\n\nCloses #2', [2]],
    ['span cut by a blank line', 'a ` b\n\nc <!-- Closes #9 --> d ` e\nCloses #2', [2]],
    ...[['1. a', '2.'], ['9) a', '10)'], ['- a', '    -'], ['| a', '|'], ['a', '===\n']].map(([first, next]) => [next, `${first} \` b\n${next} c <!-- Closes #9 --> d \` e\nCloses #2`, [2]]),
    ['heading', '## a ` b\nc <!-- Closes #9 --> d ` e\nCloses #2', [2]],
    ['closing reference in a span', 'Use `Closes #1 <!--` and ``Fixes #2``\nCloses #3\n<!-- note -->', [3]],
  ];
  for (const [name, body, numbers] of cases) assert.deepEqual(findClosingRefs(body).map((ref) => ref.number), numbers, name);
  for (const [name, body] of cases) assert.doesNotMatch(stripCommentsAndFences(body), /#9/, name);
  assert.equal(stripCommentsAndFences('a `<!-- b` c\n<!-- d -->'), 'a `<!-- b` c\n');
  const criteria = '## Acceptance criteria\n- [ ] AC1 quote `<!--` here\n- [ ] AC2 two\n\n<!-- note -->\n';
  assert.deepEqual(criterionIds(parseSections(criteria).byName['Acceptance criteria'], 'AC'), ['AC1', 'AC2']);
  assert.deepEqual(criterionIds(stripCommentsAndFences('<details>\n<summary>`<!--` old</summary>\n\n- [ ] AC9 hidden\n-->\n</details>\n\n- [ ] AC1 x'), 'AC'), ['AC1']);
});

test('the scan stays linear on many unmatched backtick runs', () => {
  const lengths = Array.from({ length: 400 }, (_, index) => '`'.repeat(index + 1)).join(' ');
  for (const text of [lengths, `a ${'`'.repeat(100000)}`, '` '.repeat(50001), 'a `b\n'.repeat(50000)]) {
    assert.equal(stripCommentsAndFences(`${text}\n<!-- x -->`), `${text}\n`);
  }
});
