import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { MERGEABLE_PATHS, foreignOwners, mergeText } from './install-merge.mjs';

const CODEOWNERS = '.github/CODEOWNERS';
const BEGIN = '<!-- groundwork:begin -->\n';
const END = '<!-- groundwork:end -->\n';
const OURS = 'ours é\nlast\n';
const merge = (path, text, ours = OURS) => mergeText({ path, theirs: Buffer.from(text), ours });

test('#558 AC1 our rules stand above theirs, whose bytes stay, and a second run changes nothing', () => {
  for (const path of ['.gitignore', CODEOWNERS]) {
    for (const text of ['a/\r\n!b é', 'a\n', '']) {
      const { content, result } = merge(path, text, 'ours é\nlast');
      assert.deepEqual(Buffer.from(content), Buffer.from(`${OURS}${text}`));
      assert.equal(result, 'our lines above theirs');
      assert.deepEqual(merge(path, content), { result: 'unchanged, it already holds our text', content });
    }
  }
});

test('#558 AC1 our marked block stands below their text, whose bytes stay, and a second run changes nothing', () => {
  for (const path of ['AGENTS.md', 'CLAUDE.md']) {
    for (const [text, separator] of [['\uFEFF# Mine\r\n\r\nno end', '\n'], ['mine\n', ''], ['', '']]) {
      const { content } = merge(path, text);
      assert.deepEqual(Buffer.from(content), Buffer.from(`${text}${separator}${BEGIN}${OURS}${END}`));
      assert.deepEqual(merge(path, content), { result: 'unchanged, it already holds our text', content });
    }
  }
  const added = merge('AGENTS.md', 'mine\nours\n', 'ours\n').content;
  assert.equal(added, `mine\nours\n${BEGIN}ours\n${END}`);
  assert.equal(merge('AGENTS.md', added, 'ours\n').content, added);
  const marked = `# Mine\n${BEGIN}@AGENTS.md\n${END}`.replaceAll('\n', '\r\n');
  assert.equal(merge('CLAUDE.md', marked, '@AGENTS.md\n').content, marked);
});

test('#558 AC1 any other path, other marked text and text that cannot be read refuse', () => {
  assert.deepEqual(MERGEABLE_PATHS, ['.gitignore', CODEOWNERS, 'AGENTS.md', 'CLAUDE.md']);
  for (const text of [`${BEGIN}old\n${END}`, `x\n${BEGIN}`, END, `${END}${BEGIN}`, `${BEGIN}${OURS}${END}${BEGIN}`]) {
    assert.match(merge('AGENTS.md', text).problem, /marker/);
  }
  assert.match(merge('AGENTS.md', Buffer.from([0x61, 0xff])).problem, /not UTF-8/);
  assert.match(merge('.gitignore', '\uFEFFa\n').problem, /byte order mark/);
  assert.match(mergeText({ path: 'AGENTS.md', theirs: undefined, ours: OURS }).problem, /was not read/);
  for (const path of ['README.md', 'docs/AGENTS.md', 'toString']) assert.match(merge(path, '').problem, /cannot be merged/);
});

const FILE = '.github/workflows/ci.yml';
const decidedBy = (codeowners, path = FILE) => foreignOwners({ codeowners, paths: [path], owner: 'Own' }).map(({ line, number }) => [line, number]);

test('#558 AC2 a path is reported with the last matching line unless that line names only the owner', () => {
  const ours = '/.github/ @own\n';
  for (const text of [ours, '* @other\r\n/.github/ @OWN\r\n', `${ours}# * @other\n/docs/ @other`, `${ours}/.github/ @own # @other`]) {
    assert.deepEqual(decidedBy(text), [], text);
  }
  const foreign = ['* @other', '/.github/', '/.github/ # @own', '* @own @other', '* @own/team', '* own@example.com', '* @owner'];
  for (const line of foreign) assert.deepEqual(decidedBy(`${ours}\r\n${line}\r\n`), [[line, 3]], line);
  assert.deepEqual(decidedBy('# nobody\n/docs/ @own'), [[null, null]]);
  assert.deepEqual(decidedBy('\\#notes @own', '#notes'), [[null, null]]);
  const result = foreignOwners({ codeowners: `* @other\n${ours}`, paths: ['AGENTS.md', FILE, 'version.txt'], owner: 'own' });
  assert.deepEqual(result, [{ path: 'AGENTS.md', line: '* @other', number: 1 }, { path: 'version.txt', line: '* @other', number: 1 }]);
});

test('#558 AC2 patterns match as on GitHub: dot names, one level, spaces, and no negation, range or braces', () => {
  for (const line of ['**/ci.yml @other', '/*/workflows/ @other', '/.github/workflows/* @other', 'ci.* @other']) {
    assert.deepEqual(decidedBy(`/.github/ @own\n${line}`), [[line, 2]], line);
  }
  assert.deepEqual(decidedBy('* @other', '.gitleaks.toml'), [['* @other', 1]]);
  assert.deepEqual(decidedBy('/a\\ b/ @other', 'a b/c'), [['/a\\ b/ @other', 1]]);
  for (const line of ['/.github/* @own', '!docs @own', '/.github/workflows/c[i].yml @own', 'ci.{yml,yaml} @own', 'ci.+(yml) @own']) {
    assert.deepEqual(decidedBy(`* @other\n${line}`), [['* @other', 1]], line);
  }
});

test('#558 AC2 a wildcard at the end is judged with and without the folders below what it matches', () => {
  const config = '.github/groundwork/config.json';
  for (const wildcard of ['/.github/ground*', 'ground*', '/.github/g*k', '/.github/groundwor?']) {
    assert.deepEqual(decidedBy(`* @other\n${wildcard} @own`, config), [['* @other', 1]], wildcard);
    assert.deepEqual(decidedBy(`/.github/ @own\n${wildcard} @other`, config), [[`${wildcard} @other`, 2]], wildcard);
  }
  assert.deepEqual(decidedBy('* @other\n/.github/ground* @third', config), [['* @other', 1]]);
  const settled = ['* @other\n/.github/ground*/ @own', '* @other\n/.github/** @own', '/.github/ @own\n/.github/* @other'];
  for (const text of settled) assert.deepEqual(decidedBy(text, config), [], text);
});

test('#558 AC2 a pattern has no other meaning than its own characters, in their own case', () => {
  for (const line of ['/\uE000github/ @own', '/.GITHUB/ @own', '/xgithub/ @own', '/.github/workflows/ci?yml/ @own', '.github @own/team']) {
    assert.equal(decidedBy(`* @other\n${line}`).length, 1, line);
  }
  for (const line of ['.github @own', 'workflows/ @own', '.github/**/ci.yml @own', '**/workflows/* @own', '/.github/*/c?.y*l @own', '** @own']) {
    assert.deepEqual(decidedBy(`* @other\n${line}`), [], line);
  }
  assert.deepEqual(decidedBy('* @other\n/a+(b){c}.d @own', 'a+(b){c}.d'), []);
  assert.deepEqual(decidedBy('* @other\nworkflows/ci.yml @own'), [['* @other', 1]]);
});

test('#551 AC2 a rule in our CODEOWNERS covers the list of kept files', () => {
  const codeowners = readFileSync(new URL('../../.github/CODEOWNERS', import.meta.url), 'utf8');
  const [owner] = /(?<=@)\S+/.exec(codeowners);
  assert.deepEqual(foreignOwners({ codeowners, paths: ['.github/groundwork/kept-files.json'], owner }), []);
});
