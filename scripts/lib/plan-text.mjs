// Pure readers of an Epic plan file (docs/plans/README.md).
import { stripCommentsAndFences } from './markdown.mjs';

const LIST_ITEM = /^(?:([-*+])|(\d{1,9})([.)])) +(?=\S)/;
const THEMATIC_BREAK = /^([-*])(?:[ \t]*\1){2,}[ \t]*$/;
// Inside a moved item a tag, fence or link definition can change how text elsewhere shows.
const REACHES_OUT = /<[a-z/!?]|`{3}|~{3}|\]:/i;
const LISTED_ISSUE = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ x]\][ \t]+)?|\|[ \t]*(?:\d+[.)]?[ \t]*\|[ \t]*)?)[*_[]*#([1-9]\d*)\b/i;

const CODE_INDENT = 4;

const indentOf = (line) => /^ */.exec(line)[0].length;

function parseItem(line, { previous, isAfterText }) {
  const match = THEMATIC_BREAK.test(line) ? null : LIST_ITEM.exec(line);
  if (!match) return null;
  const [marker, bullet, number, delimiter] = match;
  const kind = bullet ?? delimiter;
  // Markdown starts an ordered list right under text only at number 1.
  if (previous?.kind !== kind && isAfterText && number !== undefined && Number(number) !== 1) return null;
  return { kind, lines: [line], indent: marker.length };
}

/** Splits text into lists `{ kind, items }` and literals `{ line }`: one line, or a `pinned` item that keeps its place. */
function splitBlocks(text) {
  const blocks = [];
  let blanks = [];
  const addLiteral = (lines) => blocks.push(...lines.map((line) => ({ line })));
  const pin = (item) => blocks.push({ line: item.lines.join('\n'), pinned: [item] });
  const addLine = (line) => {
    const previous = blocks.at(-1);
    const lastItem = previous?.items?.at(-1);
    if (lastItem && indentOf(line) >= lastItem.indent) return lastItem.lines.push(...blanks, line);
    const item = parseItem(line, { previous, isAfterText: previous !== undefined && blanks.length === 0 });
    if (item && previous?.kind === item.kind) return previous.items.push(item);
    // Text right under a list continues its last item, so that item keeps its place.
    if (!item && lastItem && blanks.length === 0) pin(previous.items.pop());
    addLiteral(blanks);
    return item ? blocks.push({ kind: item.kind, items: [item] }) : addLiteral([line]);
  };
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      blanks.push(line);
      continue;
    }
    addLine(line);
    blanks = [];
  }
  addLiteral(blanks);
  return blocks;
}

// The width of a number decides what is nested under it, so only an item of one line drops it.
const itemText = ({ lines }) => lines.join('\n').replace(/^\d+/, (number) => '0'.repeat(lines.length > 1 ? number.length : 1));
const itemTexts = (blocks) => blocks.flatMap(({ items = [] }) => items.map(itemText));

function normalForm(text) {
  const blocks = splitBlocks(text);
  const texts = itemTexts(blocks);
  const visible = itemTexts(splitBlocks(stripCommentsAndFences(text)));
  if (texts.some((item) => REACHES_OUT.test(item)) || JSON.stringify(texts) !== JSON.stringify(visible)) return null;
  return JSON.stringify(blocks.map(({ kind, items, line }) => (items ? { kind, items: items.map(itemText).sort() } : { line })));
}

/**
 * Whether the texts hold the same items in the same lists, in any sequence. When unsure: false.
 * @param {string} approvedText
 * @param {string} proposedText
 * @returns {boolean}
 */
export function isOrderOnlyChange(approvedText, proposedText) {
  if (typeof approvedText !== 'string' || typeof proposedText !== 'string') return false;
  if (approvedText === proposedText) return true;
  // The width of a tab depends on its column, so it can hide which list an item is in.
  if (`${approvedText}${proposedText}`.includes('\t')) return false;
  const [approved, proposed] = [approvedText, proposedText].map((text) => normalForm(text.replace(/\r\n?/g, '\n')));
  return approved !== null && approved === proposed;
}

const itemLines = ({ lines: [first, ...nested], indent }) => [first, ...linesOutsideCode(nested.map((line) => line.slice(indent)).join('\n'))];

/** Code is indented relative to its item, so each item is read without its own indent. */
function linesOutsideCode(text) {
  return splitBlocks(text).flatMap(({ items, pinned, line }) => {
    const found = items ?? pinned;
    if (found) return found.flatMap(itemLines);
    return indentOf(line) < CODE_INDENT ? [line] : [];
  });
}

/**
 * Issue numbers that start a list item or table row, in order of first appearance.
 * @param {string} text
 * @returns {number[]}
 */
export function planSequence(text) {
  const matches = linesOutsideCode(stripCommentsAndFences(text)).map((line) => LISTED_ISSUE.exec(line));
  return [...new Set(matches.filter(Boolean).map((match) => Number(match[1])))];
}
