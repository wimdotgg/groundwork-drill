import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  fillTemplate, formFieldLabels, hasMarker, parseSections, parseStateSection, templatePlaceholders, templateSection,
} from './markdown.mjs';
import {
  ISSUE_TYPES, REQUIRED_HEADINGS, validateIssueBody, validateIssueSyntax, validateServesAncestry,
} from './issue-model.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const readRepoFile = (path) => readFileSync(`${repoRoot}${path}`, 'utf8');
const SAMPLE_TEXT = 'E1';
const PLACEHOLDER = /<[^<>\s!/][^<>\n]*>/g;
const STATE_FIELDS = ['Done', 'In progress', 'Next', 'Proven', 'Unproven', 'Rejected', 'Gotchas', 'Open'];
const STANDALONE = 'Standalone task from a trusted author, no parent: leave this empty.';
const CHILD = 'Child task: name only E ids that exist in its nearest Epic, e.g. E1 E2; an empty or unknown id fails readiness.';
const HOTFIX = 'Hotfix Bug: may be empty.';
const EXAMPLE_ANCESTORS = [{ number: 1, type: 'Epic', criterionIds: ['E1', 'E2'] }];
const EXAMPLE_CONTENT = {
  Outcome: 'Running the example command prints "done".',
  Scope: 'The example command is in scope; other commands are out.',
  Touches: 'The example command.',
  'Acceptance criteria': '- [ ] AC1 Running the example command prints "done".',
  'Verification plan': 'Run the example command and check that it prints "done".',
  Risk: 'low',
  Context: 'The expected output is "done".',
  Reproduction: 'Run the example command.',
  'Expected vs actual': 'Expected output is "done"; actual output is empty.',
  Question: 'Which example option prints "done"?',
  Timebox: 'One hour.',
  Output: 'Name the option that prints "done" and record its result.',
};

function formServesField(form) {
  const lines = form.split('\n');
  const start = lines.findIndex((line) => line === '    id: serves');
  assert.notEqual(start, -1, 'serves input');
  const end = lines.findIndex((line, index) => index > start && line.startsWith('  - type:'));
  return lines.slice(start, end === -1 ? lines.length : end).join('\n');
}

function exampleBody(type, serves) {
  return REQUIRED_HEADINGS[type].map((heading) => {
    const content = heading === 'Serves' ? serves : EXAMPLE_CONTENT[heading];
    return `## ${heading}\n\n${content}\n`;
  }).join('\n');
}

for (const type of ISSUE_TYPES) {
  const file = type.toLowerCase();
  const form = readRepoFile(`.github/ISSUE_TEMPLATE/${file}.yml`);
  const twin = readRepoFile(`.github/groundwork/templates/${file}.md`);

  test(`${type}: form labels, twin headings and REQUIRED_HEADINGS agree`, () => {
    const twinHeadings = parseSections(twin).sections.map((section) => section.name);
    assert.deepEqual(formFieldLabels(form), REQUIRED_HEADINGS[type]);
    assert.deepEqual(twinHeadings, REQUIRED_HEADINGS[type]);
  });

  test(`${type}: twin with placeholders filled passes validateIssueBody`, () => {
    const body = twin.replace(PLACEHOLDER, SAMPLE_TEXT);
    assert.deepEqual(validateIssueBody({ type, body }), { ok: true, errors: [] });
  });

  if (type === 'Epic') continue;
  const servesField = formServesField(form);

  test(`${type}: Serves guidance is identical in the twin and form`, () => {
    const sentences = [STANDALONE, CHILD, ...(type === 'Bug' ? [HOTFIX] : [])];
    const placeholders = sentences.map((sentence) => `<${sentence}>`).join('\n');
    assert.equal(templateSection(twin, 'Serves'), placeholders);
    assert.ok(servesField.split('\n').includes(`      description: "${sentences.join(' ')}"`));
    if (type !== 'Bug') {
      assert.equal(twin.includes(HOTFIX), false);
      assert.equal(form.includes(HOTFIX), false);
    }
  });

  test(`${type}: the serves form input is optional`, () => {
    assert.match(servesField, /^    validations:\n      required: false$/m);
  });

  test(`${type}: template surfaces omit owner-only label terms`, () => {
    for (const text of [twin, form]) {
      for (const term of ['accepted', 'priority:p0', 'size-exception']) {
        assert.equal(text.includes(term), false, term);
      }
    }
  });

  test(`${type}: standaloneExample and childExample validate their Serves`, () => {
    for (const serves of ['', '_No response_']) {
      const standaloneExample = exampleBody(type, serves);
      const result = validateIssueSyntax({ type, body: standaloneExample });
      assert.deepEqual(result, { ok: true, errors: [] }, `${type} standalone ${serves}`);
    }

    const childExample = exampleBody(type, 'E1 E2');
    assert.deepEqual(validateIssueSyntax({ type, body: childExample }), { ok: true, errors: [] });
    assert.deepEqual(
      validateServesAncestry({ type, body: childExample, ancestors: EXAMPLE_ANCESTORS }),
      { ok: true, errors: [] },
    );

    const emptyChildExample = exampleBody(type, '');
    assert.deepEqual(
      validateServesAncestry({ type, body: emptyChildExample, ancestors: EXAMPLE_ANCESTORS }),
      { ok: false, errors: ['Serves must name at least one criterion of Epic #1 (E<n>)'] },
    );
    const unknownChildExample = exampleBody(type, 'E3');
    assert.deepEqual(
      validateServesAncestry({ type, body: unknownChildExample, ancestors: EXAMPLE_ANCESTORS }),
      { ok: false, errors: ['Serves for Epic #1 has unknown criterion IDs: E3'] },
    );
  });

  test(`${type}: left-in Serves placeholders fail syntax and ancestry`, () => {
    const servesPlaceholders = new Set(templatePlaceholders(templateSection(twin, 'Serves')));
    const body = twin.replace(PLACEHOLDER, (token) => servesPlaceholders.has(token) ? token : SAMPLE_TEXT);
    const syntax = validateIssueSyntax({ type, body });
    assert.equal(syntax.ok, false);
    assert.match(syntax.errors.join(' '), /Serves lists only E<n> IDs/);
    const ancestry = validateServesAncestry({ type, body, ancestors: EXAMPLE_ANCESTORS });
    assert.equal(ancestry.ok, false);
    assert.match(ancestry.errors.join(' '), /Serves for Epic #1 lists only E<n> IDs/);
  });
}

test('state-section.md has placeholders and the eight State fields', () => {
  const state = readRepoFile('.github/groundwork/templates/state-section.md');
  assert.ok(templatePlaceholders(state).length > 0);
  assert.deepEqual(Object.keys(parseStateSection(state).fields), STATE_FIELDS);
});

const readTemplate = (name) => readRepoFile(`.github/groundwork/templates/${name}.md`);
const STATE_VALUES = {
  done: 'none', 'in progress': 'none', next: 'none', proven: 'none', unproven: 'none',
  rejected: 'none', gotchas: 'none', open: 'none',
};
const HEADER_VALUES = { checkpoint: 0, time: '2026-11-20 10:00', agent: 'sonnet/claude-code', session: 'w82-a1' };
const FILL_VALUES = {
  ...STATE_VALUES, ...HEADER_VALUES, issue: 82, pr: 101, 'previous session': 'w82-a0', journal: 'line', 'follow-ups': 'none',
};

test('claim-comment.md holds the pointer, PR claim and takeover comments with their markers', () => {
  const file = readTemplate('claim-comment');
  const expected = { 'Issue pointer': 'claim', 'PR claim': 'claim', 'PR takeover': 'takeover' };
  for (const [name, marker] of Object.entries(expected)) {
    const section = templateSection(file, name);
    assert.ok(section, name);
    assert.equal(hasMarker(section, marker), true, name);
    assert.deepEqual(fillTemplate(section, FILL_VALUES).unfilled, [], name);
  }
  assert.deepEqual(parseSections(file).sections.map((section) => section.name), Object.keys(expected));
});

test('checkpoint and handover templates fill completely and carry their marker', () => {
  for (const [name, marker] of [['checkpoint-comment', 'checkpoint'], ['handover-comment', 'handover']]) {
    const { text, unfilled } = fillTemplate(readTemplate(name), FILL_VALUES);
    assert.deepEqual(unfilled, [], name);
    assert.deepEqual(templatePlaceholders(text), [], name);
    assert.equal(hasMarker(text, marker), true, name);
  }
});

test('the checkpoint comment header and the State header use the same keys and text', () => {
  const comment = fillTemplate(readTemplate('checkpoint-comment'), FILL_VALUES).text.split('\n')[0];
  const state = fillTemplate(readTemplate('state-section'), FILL_VALUES).text.split('\n')[0];
  assert.equal(comment, 'Checkpoint 0 · 2026-11-20 10:00 · sonnet/claude-code · session w82-a1');
  assert.equal(state, '## State  (checkpoint 0 · 2026-11-20 10:00 · sonnet/claude-code · session w82-a1)');
});

test('the PR template embeds state-section.md and leaves only worker-owned placeholders after claim fills it', () => {
  const template = readRepoFile('.github/groundwork/templates/pull-request.md');
  const stateTemplate = readTemplate('state-section');
  assert.ok(template.includes(stateTemplate.trimEnd()));
  const { text, unfilled } = fillTemplate(template, FILL_VALUES);
  assert.ok(text.startsWith('Closes #82\n'));
  assert.ok(text.trimEnd().endsWith('Agent: sonnet/claude-code · session w82-a1'));
  assert.deepEqual(unfilled, ['<command>', '<observed result>', '<why not, and when>', '<finding>', '<sha>', '<reason>']);
});

