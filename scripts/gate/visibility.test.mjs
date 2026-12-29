import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CODE, HIDDEN, SEEN, PARTIAL, viewLines } from './visibility.mjs';

const LETTERS = { [SEEN]: 'S', [PARTIAL]: 'P', [CODE]: 'C', [HIDDEN]: 'H' };
const marks = (text) => viewLines(text).map(({ view }) => LETTERS[view]).join('');

// One letter per line: Seen, Partial, Code or Hidden.
function assertMarks(rows) {
  for (const [text, expected] of rows) assert.equal(marks(text), expected, text);
}

test('lines keep their text, whatever their line ending', () => {
  assert.deepEqual(viewLines('x\r\n<!-- y -->\r<b>z</b>\n'), [
    { line: 'x', view: SEEN }, { line: '<!-- y -->', view: HIDDEN },
    { line: '<b>z</b>', view: PARTIAL }, { line: '', view: SEEN },
  ]);
});

test('plain text, emphasis, code, plain links and autolinks are seen', () => {
  const lines = [
    '`<style>` and `<p hidden>`', '`` `<!-- `` x', '- Uses `<!--`, `<?php`, `a|b`, `$x` and `[a]: b`.', '## 1. **x** _y_ ~~z~~', '- [x] R&D: 50% (a > b) \u26a0\ufe0f \u{1f389}',
    'See [x `y`](https://a.b/c_d-e?f=g&h=%20~i+j,k#l), [#5](../x.md) and <https://a.b/c?d=e>.', '[x]', '\tx',
  ];
  for (const line of lines) assert.equal(marks(line), 'S', line);
});

test('any other line that hides no construct is partial, and so is the rest of its paragraph', () => {
  const lines = [
    '<b>x</b>', 'x </b>', 'x <br>', 'Fixed in <sha>', '<secret text> x', '<img alt="x">', '- <x-y/>', '- 1 < 2', '\\<b> x', 'C:\\x', '- [ ] [x](https://a.b "c")', '[x](<y>)',
    '[<b title="x">](y)', '[x](a_(b))', '![x](y)', '![x][y]', '[x][y]', 'x [y]: z', 'x[^1]', '> x', '- > [!NOTE]', '| x |', 'x | y', '&zwnj;x', '&#35;5', '$x % y$', '$\\phantom{x}$',
    'x\u200by', 'x\u{e0041}', 'x\u00ad', 'x\ue000', '\u3164', '<mailto:a.b>', '--!>', '- --!> x',
  ];
  for (const line of lines) assert.equal(marks(`${line}\ny`), 'PP', line);
  assertMarks([['1 < 2\ny\n- z\nz', 'PPSS'], ['1 < 2\n\ny', 'PSS'], ['<!-- x -->\ny', 'HS']]);
});

test('a fold is partial up to the closing tag that surely closes it', () => {
  assertMarks([
    ['<details>\nx\n\ny\n\n</details>\nz\n\nz', 'PPSPSPPSS'],
    ['- <details open><summary>x</summary>\n\n  y\n  </details>\n\nz', 'PSPPSS'],
    ['<details>\n\n<details>\n</details>\n\nx\n</details>\n\ny', 'PSPPSPPSS'],
    ['<details>\n\n```\nx\n```\n\n<!-- y -->\n\n## z', 'PSCCCSHSP'],
    ['<details>x</details>\n\ny', 'PSS'],
    ['<details>\n\n<table><tr><td>x</td></tr></table>\n\n</details>\n\ny', 'PSPSPSS'],
    // Not closed: in a code span, a fence, a list item or a table, or not at all.
    ['<details>\n\n`</details>`\n\nx', 'PSPSP'],
    ['<details>\n\n```\n</details>\n```\n\nx', 'PSCCCSP'],
    ['<details>\n\nx </details>\n\ny', 'PSPSP'],
    ['<details>\n\n| x |\n|---|\n| </details> |\n\ny', 'PSPPPSP'],
    ['<details>\n<table>\n</details>\n\nx', 'PPPSP'],
    ['<details>\n<table>\n</details>\n</details>\n\nx', 'PPPPSP'],
    ['<details>\n\nx', 'PSP'],
    ['<!--\n--> <details>\n\nx', 'HHHH'],
  ]);
});

test('an HTML construct hides its lines until it closes, or the rest', () => {
  assertMarks([
    ['<!-- x -->\ny', 'HS'],
    ['x <!-- y --> z\ny', 'HP'],
    ['<plaintext>\nx\n</plaintext>\ny', 'HHHH'],
    ['x <plaintext></plaintext>\ny', 'HH'],
    ['<!--\n<style>\n-->\ny', 'HHHS'],
    ['<?\nx\n?>\ny', 'HHHS'],
    ['<![CDATA[\nx\n]]>\ny', 'HHHS'],
    ['<!X\nx\n>\ny', 'HHHS'],
    ['<style>\nx\n</style>\ny', 'HHHS'],
    ['<style a="b">\nx\n</style>\ny', 'HHHS'],
    ['<!--\nx\n\ny', 'HHHH'],
    ['<?\nx', 'HH'],
    ['<div hidden>\n\nx\n\n</div>\ny', 'HHHHHH'],
    ['<b title="\nx">y</b>\nz', 'HHH'],
    ['- x <b\ntitle="y">z</b>', 'HH'],
  ]);
});

test('a construct whose end is unsure hides the rest', () => {
  assertMarks([
    // It ends with its list item or HTML block.
    ['- <!-- x\n\n-->\ny', 'HHHH'],
    ['  <!-- x\n\ny -->\nz', 'HHHH'],
    ['<div>\n<!--\n\n-->\ny', 'PHHHH'],
    // A browser ends it elsewhere than CommonMark.
    ['<!-- x --!><style> -->\ny', 'HH'],
    ['<style>\n</pre>\n</style>\ny', 'HHHH'],
    // A closing tag or an opener in an attribute, or a tag that a browser may end elsewhere.
    ['<style x="</style>">\ny\n</style>\nz', 'HHHH'],
    ['<div title="</div>" hidden>\ny', 'HH'],
    ['x <title a="</title>">\ny', 'HH'],
    ['<b title="<!--">x</b> <style> -->\ny', 'HH'],
    ['<style x"=">\n</style>\ny\n">', 'HHHH'],
    ['<div x"=">\ny\n">', 'HHH'],
    ['<!X y> <div x"=">\nz\n">', 'HHH'],
    ['- x <b title="\\" hidden x="\\">\ny</b>', 'HH'],
    ['- x <b title="\\" x="\\" hidden y="\\">\ny</b>', 'HH'],
    // The one that stays open starts inside the line.
    ['<!-- x --> <style>\n\n`</style>`\ny', 'HHHH'],
  ]);
});

const REMOVED = ['style', 'script', 'pre', 'textarea', 'template', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext', 'noscript', 'rp'];

test('elements that GitHub removes, and a hidden attribute or an open tag hide their line', () => {
  const lines = [
    ...REMOVED.flatMap((name) => [`<${name}>`, `- x <${name.toUpperCase()} a="b">y</${name}>`]),
    '<p hidden>x</p>', '- <div class="a>b" hidden="">', '<b title="x', '<div',
  ];
  for (const line of lines) {
    for (const before of ['', 'x\n', 'x\n\n']) {
      const views = viewLines(`${before}${line}\n## Release notes\n- Added x.\n</style>`);
      assert.equal(views.find(({ view }) => view !== SEEN).line, line);
      assert.equal(views[before.split('\n').length - 1].view, HIDDEN, line);
    }
  }
});

test('a definition hides its paragraph, a footnote its indented lines too', () => {
  assertMarks([
    ['[label\nx]: https://example.com\n\ny', 'HHSS'],
    ['[x]: https://example.com\n"y"\n\nz', 'HHSS'],
    ['- [//]: # (x)\n- y', 'HS'],
    ['[x]: y\n\nz', 'HSS'],
    ['[^n]: x\n\n    y\n\nz', 'HSHSS'],
    ['[^n]: x\n\n    ~~~\n    y\n    ~~~\n    z', 'HSHHHH'],
    ['- [a]: x\n\n    ~~~\n   y\n\n    ~~~\n    <!--\n    ~~~\n\nz', 'HSHHHHHHHH'],
  ]);
});

test('a link, reference or image that goes on is partial', () => {
  assertMarks([
    ['[x](y\n"z")', 'PP'],
    ['[x](a\\)\n"y")\n\nz', 'PPSS'],
    ['[x][a\ny]', 'PP'],
    ['x ![a\ny](z)', 'PP'],
    ['x ![a] [b](c_(d)) [e][f]\ny', 'PP'],
    ['- ![a](b) [![c](d "e")](f)\ny', 'PP'],
  ]);
});

test('a code span that is none leaves the element in it live', () => {
  assertMarks([
    ['a ` b\nc ` <style> `\nx</style>', 'SHH'],
    ['a ` b\n- c `<style>`', 'SS'],
    ['<a title="`"> <style> `">x</a>\ny</style>', 'HH'],
    ['<div>\n`<style>`\n\nx', 'PHHH'],
    ['- <a "`"> x ` <style> `\ny</style>', 'HH'],
  ]);
});

test('an HTML block swallows a heading and a fence up to the next blank line', () => {
  for (const block of ['<div>', '</div>', '  <details open>', '<b>', '<x-y>']) assert.equal(marks(`${block}\n## x\n- y`), 'PPP', block);
  assertMarks([
    ['<details>\n<summary>x</summary>\n\n## y', 'PPSP'],
    ['<b>x</b> y\n## z', 'PS'],
    ['<div>\nx <https://a.b>\n\n<https://a.b>', 'PHHH'],
    ['<div>\n<x:y title="\nz">', 'PHH'],
    ['- <div>\n<x-y>\n~~~\n<!-- x -->\n~~~', 'PPHHH'],
    ['- <div>x</div>\n## y', 'PS'],
    ['- <div>\n- `<style>`\n## x', 'PSS'],
    ['<div>\n~~~\n\n<style>\n~~~\nx', 'PHHHHH'],
    ['- <div>\n  ~~~\n\n  <style>\n  ~~~\nx', 'PHHHHH'],
  ]);
});

test('a fence is code when its end is sure', () => {
  assertMarks([
    ['```\n<!-- x\n```\ny', 'CCCS'],
    ['~~~\nx', 'CC'],
    ['- ~~~\n  x\n  ~~~\ny', 'CCCP'],
    ['- x\n    ```\n    y\n    ```\nz', 'SCCCP'],
    ['1. x\n   ```\n   <!-- y\n   ```\nz', 'SCCCP'],
    ['- item\n  ```\n  [//]: # (shown)\n\n  ```\n  ~~~\n  code\n  ~~~', 'SCCCCCCC'],
    ['``` a ` b\nx', 'SS'],
  ]);
});

test('a fence with an unsure start or end hides the rest', () => {
  for (const opener of ['  ```', '- ```', '1. ~~~', '- - ```']) {
    assert.equal(marks(`- item\n${opener}\n[//]: # (secret)\n\`\`\`\n~~~\nx`), 'SHHHHH', opener);
  }
  assertMarks([
    ['- item\n  ```\n[//]: # (secret)\n  ````\nx', 'SHHHH'],
    ['\n-\t~~~\n  <style>\n  ~~~\nx', 'SHHHH'],
    ['x\n5. ~~~\n   y\n   ~~~\n\n~~~\n<style>\n~~~\nx', 'SHHHHHHHH'],
    ['   ~~~\n      ~~~\n   ~~~\n   <style>\n   ~~~\nx', 'HHHHHH'],
    // Perhaps paragraph text: only a comment in it makes the readings differ.
    ['x\n    ~~~\n    <!-- y -->\n    ~~~\nz', 'SHHHH'],
    ['x\n    ~~~\n    ![y](z)\n    ~~~\nz', 'SHHHH'],
    ['x\n    ~~~\n    y\n    ~~~\nz', 'SCCCP'],
  ]);
});

test('in the pull request template only its two comments are hidden', () => {
  const template = readFileSync(new URL('../../.github/groundwork/templates/pull-request.md', import.meta.url), 'utf8');
  const views = viewLines(template);
  const hidden = views.filter(({ view }) => view === HIDDEN);
  assert.equal(hidden.length, 2);
  for (const { line } of hidden) assert.match(line, /^<!-- Only plan\/E and epic\/E PRs .* -->$/);
  assert.ok(views.every(({ view }) => view !== CODE));
});

test('every line of an ordinary Decisions section is seen', () => {
  const decisions = [
    '## Decisions', '',
    '- 2026-12-22: Rare edge cases `C7` (stale label race) and `C9` are accepted without repair tasks (`C`).',
    '- 2026-12-23: Stage branches of this epic are dropped. Not planned: `#368`, `#378`, `#386`.',
    "- 2026-12-23: Probe A13 failed: the deny text names neither the rule nor its source. Fallback: a hook (#357).",
    '- 2026-12-25: **The owner delegated decisions** until the epic closes; see `drafts/shared/open-points.md` and',
    '  [the plan](https://example.com/a_b), "Where things stand".',
    '- 2026-12-25: `main.json` declares `require_extra_approval: true` [x] (#370).', '',
    '1. **Who starts the reviews?** Default: `Review the open PRs`.',
  ];
  for (const { line, view } of viewLines(decisions.join('\n'))) assert.equal(view, SEEN, line);
});

test('known limits: visible lines that are refused', () => {
  assertMarks([
    ['> ~~~ x\n> y\n> ~~~\n\nz', 'HHHHH'],
    ['\n> ~~~\n  <!-- y -->\n  ~~~', 'SHHH'],
    ['- x\n    ```\n    a <b>\n    ```\ny', 'SHHHH'],
    ['a `b\n<!-- c` d\ne', 'SHH'],
    ['1 < 2\nx', 'PP'],
  ]);
});
