import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOrderOnlyChange, planSequence } from './plan-text.mjs';

const PLAN = '# Epic 9\n\nCriteria: E1\n\n- #1 a\n  - x\n  - y\n- #2 b\n- [l](u) c\n\n## Risks\n\n- late\n';
const FENCED = '```\n- a\n- b\n\n```\n';

const SAME_ITEMS = {
  'identical text': [PLAN, PLAN],
  'reordered bullets, with nested lines': [PLAN, PLAN.replace('- #1 a\n  - x\n  - y\n- #2 b', '- #2 b\n- #1 a\n  - x\n  - y')],
  'a renumbered ordered list': ['Order:\n1. a\n2. b\n3. c', 'Order:\n1. c\n2. a\n3. b'],
  'other line endings': ['- a\n- b\n', '- b\r\n- a\r\n'],
  'a comment that hides no item': ['<!-- note -->\n\n- a\n- b\n', '<!-- note -->\n\n- b\n- a\n'],
};
const OTHER_ITEMS = {
  'an item moved to another list': ['- a\n- b\n\ntext\n\n- c\n', '- a\n\ntext\n\n- b\n- c\n'],
  'an item moved under another parent': ['- a\n  - x\n- b\n', '- a\n- b\n  - x\n'],
  'nested items swapped': ['- a\n  - x\n  - y\n', '- a\n  - y\n  - x\n'],
  'nested items exchanged between parents': ['- a\n  - x\n- b\n  - y\n', '- a\n  - y\n- b\n  - x\n'],
  'a nested line that a longer number turns into a sibling': ['9. a\n   - x\n10. b\n', '9. b\n10. a\n   - x\n'],
  'a paragraph that a shorter number turns into code': ['9. a\n10. b\n\n       x\n', '9. b\n\n       x\n10. a\n'],
  'a changed link target': [PLAN, PLAN.replace('(u)', '(v)')],
  'a duplicated item': ['- a\n- b\n', '- a\n- b\n- b\n'],
  'a removed item': ['- a\n- b\n', '- a\n'],
  'an item split over two lines': ['- a b\n- c\n', '- a\n  b\n- c\n'],
  'an item that takes over the line under the list': ['- a\n- b\nonly if E1 holds\n', '- b\n- a\nonly if E1 holds\n'],
  'changed prose': [PLAN, PLAN.replace('E1', 'E2')],
  'a tab that hides which list an item is in': ['-\t#1 a\n  1. #2 b\n-\t#3 c\n', '-\t#3 c\n-\t#1 a\n  1. #2 b\n'],
  'a changed marker': ['- a\n- b\n', '* a\n- b\n'],
  'a number that starts no list after prose': ['Order:\n1. a\n2. b', 'Order:\n2. b\n1. a'],
  'items moved over a rule': ['- a\n- - -\n- b\n', '- b\n- - -\n- a\n'],
  'a comment opener in a moved item': ['- a\n- <!-- b\n', '- <!-- b\n- a\n'],
  'an HTML tag in a moved item': ['- <s>a\n- b\n', '- b\n- <s>a\n'],
  'a fence in a moved item': ['- a\n  ```\n  x\n- b\n', '- b\n- a\n  ```\n  x\n'],
  'a link definition in a moved item': ['- [l]: u\n- [l]: v\n', '- [l]: v\n- [l]: u\n'],
  'lines of a fenced block': [FENCED, FENCED.replace('- a\n- b', '- b\n- a')],
  'items inside a comment': ['<!--\n- a\n- b\n\n-->\n', '<!--\n- b\n- a\n\n-->\n'],
  'null text': [null, null],
  'undefined text': ['- a\n', undefined],
};

test('#398 AC1: isOrderOnlyChange accepts the same items in another sequence', () => {
  for (const [name, [approved, proposed]] of Object.entries(SAME_ITEMS)) assert.equal(isOrderOnlyChange(approved, proposed), true, name);
});

test('#398 AC1: isOrderOnlyChange refuses every other change, in both directions', () => {
  for (const [name, [approved, proposed]] of Object.entries(OTHER_ITEMS)) {
    assert.equal(isOrderOnlyChange(approved, proposed), false, name);
    assert.equal(isOrderOnlyChange(proposed, approved), false, `${name}, reversed`);
  }
});

test('#398 AC1: planSequence takes the issues that start a list item or table row, once, in order', () => {
  const text = ['See #99.', '- #5 first, after #98', '  1. [ ] **#6** nested', '* [#7](url)', '- text #97', '- #5 again', '- #8x', '',
    '| Order | Task |', '|---|---|', '| 1 | #9 |', '| [#10](url) | x |', '| x | #96 |', '<!--', '- #95', '-->', '```', '- #94', '```'];
  assert.deepEqual(planSequence(text.join('\n')), [5, 6, 7, 9, 10]);
  assert.deepEqual(planSequence('Example:\n\n    - #99 not a list item\n\n- #1 real\n'), [1]);
  assert.deepEqual(planSequence('1. #1 a\n    - #2 b\ntext right under it\n'), [1, 2]);
  assert.deepEqual(planSequence('- #1 real\n\n      - #99 indented code\n\n- #2 real\n'), [1, 2]);
  assert.deepEqual(planSequence('- #1\n\n      - #99 indented code\ntext right under it\n'), [1]);
  assert.deepEqual(planSequence('- #1\n  - #2\n    - #3\n\n      - #4\n'), [1, 2, 3, 4]);
  assert.deepEqual(planSequence(''), []);
});
