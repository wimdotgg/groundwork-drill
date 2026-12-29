// Tells which lines of an issue or PR body a reader on GitHub sees, for the Gate rules (#481, #499). Pure.
// The library strips comments and fences only; here CommonMark's other hidden constructs count too.
// An allow-list on purpose: a line is SEEN only in a plain form, and only when nothing that starts above can reach it.
// Known limit, passed: the destination of a plain link. Known limits, not SEEN although visible: a fence in a quote, a
// comment opener in a code span over several lines, and a plain line in the paragraph of one that is not.

/** Heading, paragraph or list text of plain characters, emphasis, inline code, autolinks and plain links [text](url). */
export const SEEN = 'seen';
/** Any other line that hides no construct of its own: HTML, an image, a table, math, an escape, or text in a fold. */
export const PARTIAL = 'partial';
/** In a fence, also one in a fold: the reader sees it as code, and `stripCommentsAndFences` of scripts/lib/markdown.mjs drops it. */
export const CODE = 'code';
/** Not seen, or in doubt: part of a comment, a definition, a removed element or another hidden construct. */
export const HIDDEN = 'hidden';

const BLANK = /^[ \t]*$/;
// Starts a block even right after a paragraph line; an ordered list does so only from 1.
const STARTS_BLOCK = /^ {0,3}(?:(?:[-+*]|1[.)])[ \t]+[^ \t]|#{1,6}(?:[ \t]|$)|`{3,}[^`]*$|~{3})/;
// The prefix is indentation, list and quote markers. A backtick run followed by another backtick is inline code, not a fence.
const FENCE_OPEN = /^([ \t]*(?:(?:>|(?:[-+*]|\d{1,9}[.)])[ \t])[ \t]*)*)(?:(`{3,})[^`]*|(~{3,}).*)$/s;
const SURE_FENCE_PREFIX = /^ {0,3}(?:$|(?:[-+*]|1[.)]) )/;
// Escapes come first, so that an escaped backtick opens no span. The last form is a tag that may own the backtick or backslash.
const ESCAPE_OR_CODE = /\\.|(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|(<[a-z/!?][^`\\]*[`\\])/gis;
const CONTAINERS = String.raw`^((?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t])))*[ \t]*)`;
// A label still open at the line end may close as a definition on a later line.
const LINK_DEFINITION = new RegExp(String.raw`${CONTAINERS}\[(?:\\.|[^[\]\\])*(?:\]:|\\?$)`, 's');
const DESTINATION = String.raw`[\w:/.#?&=%~+,-]+`;
const PLAIN_LINK = new RegExp(String.raw`(?<!!)\[([^[\]\\]*)\]\(${DESTINATION}\)`, 'g');
const AUTOLINK = new RegExp(`<https?://${DESTINATION}>`, 'gi');
// What no plain line holds: HTML, table, escape or math; image, link or footnote syntax; an entity; a quote; an invisible character.
const NOT_PLAIN = /[<|\\$]|!\[|\[\^|\]\(|\]\[|\]:|&(?=#|\w+;)|^[\s\d.)*+-]*(?:--!)?>|(?!\ufe0f)\p{DI}|(?!\t)\p{C}/iu;
// The rest of a tag that CommonMark and a browser surely end at the same place; in an HTML block any other is unsure.
const PLAIN_REST = String.raw`(?:\s+(?!hidden\b)[a-z][\w-]*(?:=(?:"[^"<>\\]*"|[\w.:/#%-]+))?)*\s*/?>`;
const UNSURE_TAG = new RegExp(String.raw`</?(?=[a-z])(?![a-z][\w-]*${PLAIN_REST})`, 'i');
const ATTRIBUTES = `(?:"[^"]*"|'[^']*'|[^"'<>])*`;
const REMOVED = 'script|style|pre|textarea|template|title|xmp|iframe|noembed|noframes|plaintext|noscript|rp';
// Comments, instructions, declarations, CDATA, removed elements, a hidden attribute, a tag still open at the line end.
const OPENER = new RegExp(String.raw`<(?:!--|!\[|![a-z]|\?|(${REMOVED})(?=[\s/>]|$)|([a-z][\w-]*)(?:$|(?=[\s/])`
  + String.raw`(?:${ATTRIBUTES}[\s"'/]hidden(?=[\s=/>]|$)|${ATTRIBUTES}(?:"[^"]*|'[^']*)?$)))`, 'i');
const CLOSERS = { '<!--': '-->', '<![': ']]>', '<?': '?>' };
// HTML blocks of CommonMark types 1 to 5. Only at column 0 are they surely outside a list item, whose end would end them.
const HTML_REGION = new RegExp(String.raw`^<(?:!--|\?|![A-Z]|!\[CDATA\[|(?:script|pre|style|textarea)${PLAIN_REST})`);
// Types 6 and 7: any tag that is not inline, or a tag alone on its line. They run to the next blank line.
const INLINE = 'a|b|br|code|del|em|i|img|ins|kbd|mark|s|small|span|strong|sub|sup|u';
const HTML_BLOCK = new RegExp(String.raw`${CONTAINERS}</?(?:(?!(?:${INLINE})[\s/>])[a-z][\w-]*(?=[\s/>]|$)|[a-z][\w-]*(?=[\s/>])${ATTRIBUTES}>[ \t]*$)`, 'i');
// Elements that a closing </details> does not reach across, and the start of a line that surely is an HTML block.
const SCOPES = /<(\/?)(details|table|select|object|applet|marquee|svg|math)(?=[\s/>]|$)/gi;
const HTML_LINE = /^ {0,3}<\/?(?:details|summary|table|thead|tbody|tr|td|th|div|p|ul|ol|li)[\s>]/i;
const ENDLESS = { closer: '\n', leak: /$^/ };
const START = { region: null, block: null, definition: false, stray: false, mixed: false, afterBlank: true, folds: [] };

/** The HTML region open after `text`, or null. One that a browser and CommonMark may end elsewhere is ENDLESS. */
function regionAfter(text, open, closes) {
  let [rest, region, sure] = [text.toLowerCase(), open, closes];
  for (;;) {
    const match = region ? null : OPENER.exec(rest);
    if (!region && !match) return null;
    const name = match?.[1] ?? match?.[2];
    if (name === 'plaintext') return ENDLESS;
    region ??= { closer: name ? `</${name}>` : CLOSERS[match[0]] ?? '>', leak: match[0] === '<!--' ? /--!>/ : /</ };
    // A close on the opener's own line may stand in an attribute, of this tag or of one before it.
    const unsureEnd = match && (rest.indexOf('<') < match.index || (name && /["'\\]/.test(text)));
    if (match) rest = rest.slice(match.index + 2);
    const end = unsureEnd ? -1 : rest.indexOf(region.closer);
    if (region.leak.test(end === -1 ? rest : rest.slice(0, end))) return ENDLESS;
    if (end === -1) return sure ? region : ENDLESS;
    [rest, region, sure] = [rest.slice(end + region.closer.length), null, false];
    if (UNSURE_TAG.test(rest) || rest.includes('<details')) return ENDLESS;
  }
}

/** Last line of the fence opened at `start`, or -1 when it may end elsewhere, as with the list item that holds it. */
function fenceEnd(lines, start, [, prefix, backticks, tildes], { block, definition, afterBlank }) {
  if (/[\t>]/.test(prefix) || block === '' || ((block || definition) && prefix.startsWith(' '))) return -1;
  const sure = afterBlank || SURE_FENCE_PREFIX.test(prefix);
  if (!sure && prefix.trim() !== '') return -1;
  const fence = backticks ?? tildes;
  const closer = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    const indent = BLANK.test(line) ? prefix.length : line.search(/[^ ]/);
    // An unsure fence may be paragraph text, so nothing in it may be hidden in that reading either.
    if (indent < prefix.length || (!sure && (/<|\]\(|\]\[|!\[/.test(line) || LINK_DEFINITION.test(line)))) return -1;
    if (closer.test(line.slice(prefix.length))) return prefix === '' || indent === prefix.length ? index : -1;
  }
  return lines.length - 1;
}

/** The container prefix of the type 6 or 7 HTML block that holds the line ('' outside a list or quote), or null. */
function htmlBlock(line, block) {
  const own = HTML_REGION.test(line) ? null : HTML_BLOCK.exec(line)?.[1].trim() ?? null;
  if (block === '' || own === '') return '';
  return block && !(/^\S/.test(line) && STARTS_BLOCK.test(line)) ? block : own;
}

/** The line with code spans and escaped characters as dots; itself when a backtick or backslash is hard to place. */
function maskCode(line) {
  const masked = line.replace(ESCAPE_OR_CODE, (match, run, tag) => tag ?? (run ? '.'.repeat(match.length) : '\\.'));
  return /`|<.*\\/s.test(masked) ? { masked: line, stray: true } : { masked, stray: false };
}

/** The elements open from the outermost `<details` on. A closing tag counts only for the innermost, in a line that surely is HTML. */
function foldsAfter(line, text, folds) {
  const open = [...folds];
  for (const [, slash, name] of text.toLowerCase().matchAll(SCOPES)) {
    if (!slash && (open.length > 0 || name === 'details')) open.push(name);
    if (slash && open.at(-1) === name && HTML_LINE.test(line)) open.pop();
  }
  return open;
}

function readLine(line, state) {
  if (state.region) return { ...state, region: regionAfter(line, state.region, true), view: HIDDEN };
  if (BLANK.test(line)) return { ...state, block: null, stray: false, mixed: false, afterBlank: true, view: SEEN };
  const starts = STARTS_BLOCK.test(line);
  const block = htmlBlock(line, state.block);
  const { masked, stray: opensSpan } = maskCode(line);
  const stray = opensSpan || (state.stray && !starts);
  const raw = stray || block !== null;
  const text = raw ? line : masked;
  // A definition runs to the end of its paragraph, a footnote on through the indented lines after it.
  const continues = state.definition && !starts && !(state.afterBlank && /^ {0,3}[^ \t]/.test(line));
  const definition = continues || LINK_DEFINITION.test(line);
  const unsureTag = block !== null && UNSURE_TAG.test(line);
  const isRegion = block === null && HTML_REGION.test(line);
  const region = unsureTag ? ENDLESS : regionAfter(text, null, isRegion);
  const folds = foldsAfter(line, text, state.folds);
  const mixed = !isRegion && (NOT_PLAIN.test(text.replace(PLAIN_LINK, '$1').replace(AUTOLINK, '')) || (state.mixed && !starts));
  const view = mixed || block !== null || state.folds.length > 0 ? PARTIAL : SEEN;
  const hidden = definition || unsureTag || OPENER.test(text);
  return { region, block, definition, stray, mixed, folds, afterBlank: false, view: hidden ? HIDDEN : view };
}

/**
 * Marks each line of a Markdown text SEEN, PARTIAL, CODE or HIDDEN. A line in doubt is not SEEN, and so is all that
 * follows when the end of a construct is unsure. The mark of a blank line says nothing.
 * @param {string} text
 * @returns {Array<{ line: string, view: 'seen'|'partial'|'code'|'hidden' }>}
 */
export function viewLines(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const views = [];
  let state = START;
  while (views.length < lines.length) {
    const start = views.length;
    const opener = state.region ? null : FENCE_OPEN.exec(lines[start]);
    const end = opener ? fenceEnd(lines, start, opener, state) : -1;
    if (!opener) state = readLine(lines[start], state);
    else if (end === -1) state = { ...state, region: ENDLESS, view: HIDDEN };
    else state = { ...START, folds: state.folds, mixed: opener[1] !== '' };
    if (end === -1) views.push({ line: lines[start], view: state.view });
    else views.push(...lines.slice(start, end + 1).map((line) => ({ line, view: CODE })));
  }
  return views;
}
