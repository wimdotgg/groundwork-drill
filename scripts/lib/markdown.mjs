// Pure Markdown helpers for issue and PR bodies (spec 13.1). No I/O, no internal imports.

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const SECTION_HEADING = /^##[ \t]+(\S.*?)[ \t]*$/;
const TRAILING_GROUP = /[ \t]*\([^()]*\)$/;
const SECTION_BREAK = '---';
const STATE_FIELD = /^([A-Za-z][A-Za-z ]*):[ \t]*(.*)$/;
const STATE_GROUP = /\(([^()]*)\)\s*$/;
const HEADER_SEPARATOR = '·';
const PLACEHOLDER = /<[^<>\s!/][^<>\n]*>/g;
// Lines that end a paragraph, so a code span cannot reach over them. A paragraph line that only looks
// like a list item or a table row ends it early.
const PARAGRAPH_BREAK = /^[ \t]*(?:$|\||(?:[-+*]|\d{1,9}[.)])[ \t]+\S)|^ {0,3}(?:`{3,}|~{3,}|#{1,6}(?:[ \t]|$)|>|<!--|[=-]+[ \t]*$|([*_-])(?:[ \t]*\1){2,}[ \t]*$)/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const QUOTE_PREFIX = /^(?: {0,3}> ?)+/;
const HTML_BLOCK = /^ {0,3}<\/?(?:details|summary|div|section|hr|table|thead|tbody|tr|td|th|p|pre|ul|ol|li|h[1-6]|center|blockquote)(?=[\s/>]|$)/i;
const NESTED_FENCE_INDENT = /^(?:[ \t]|>|[-+*][ \t]|\d{1,9}[.)][ \t])*$/;
const TABLE_ROW = /^ {0,3}\|/;
const LINE_START_INDENT = /^ {0,3}$/;
const SHORT_COMMENT = /^<!---?>/;
const CLOSING_REF = new RegExp(
  '(?<![\\w-])(close[sd]?|fix(?:es|ed)?|resolve[sd]?)\\b:?[ \\t]+(?:'
  + 'https?://github\\.com/([\\w.-]+)/([\\w.-]+)/(?:issues|pull)/(\\d+)'
  + '|(?:([\\w.-]+)/([\\w.-]+))?#(\\d+))\\b',
  'gi',
);

/**
 * Every export accepts CRLF or CR input; text is normalised to LF first, so
 * strings returned by the editing functions use LF.
 * @param {string} text
 * @returns {string}
 */
function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, '\n');
}

function lineEndAt(text, index) {
  const newline = text.indexOf('\n', index);
  return newline === -1 ? text.length : newline;
}

/**
 * Index just past the fence opened by the line at `start`, or the text length when unclosed.
 * @param {string} text
 * @param {number} start line start of the opening fence
 * @param {string} opener the run of fence characters
 * @returns {number}
 */
function fenceEnd(text, start, opener) {
  const closer = new RegExp(`^ {0,3}${opener[0]}{${opener.length},}[ \\t]*$`);
  let lineStart = lineEndAt(text, start) + 1;
  while (lineStart < text.length) {
    const lineEnd = lineEndAt(text, lineStart);
    if (closer.test(text.slice(lineStart, lineEnd))) return Math.min(lineEnd + 1, text.length);
    lineStart = lineEnd + 1;
  }
  return text.length;
}

/**
 * Whether an unclosed comment opener starts a hidden tail. CommonMark's short comment forms
 * are complete without a closing delimiter, so they stay live.
 * @param {string} text
 * @param {number} index
 * @returns {boolean}
 */
function isHiddenCommentStart(text, index) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  return LINE_START_INDENT.test(text.slice(lineStart, index)) && !SHORT_COMMENT.test(text.slice(index, index + 6));
}

/** Start of the line that ends the paragraph holding `from`, or the text length. */
function paragraphEnd(text, from) {
  const firstEnd = lineEndAt(text, from);
  const firstLine = text.slice(text.lastIndexOf('\n', from) + 1, firstEnd);
  if (ATX_HEADING.test(firstLine)) return firstEnd;
  const cell = TABLE_ROW.test(firstLine) ? text.slice(from, firstEnd).search(/(?<!\\)\|/) : -1;
  if (cell !== -1) return from + cell;
  const quoted = QUOTE_PREFIX.test(firstLine);
  let lineStart = firstEnd + 1;
  while (lineStart < text.length) {
    const lineEnd = lineEndAt(text, lineStart);
    const line = text.slice(lineStart, lineEnd);
    if (PARAGRAPH_BREAK.test(quoted ? line.replace(QUOTE_PREFIX, '') : line) || HTML_BLOCK.test(line)) return lineStart;
    lineStart = lineEnd + 1;
  }
  return text.length;
}

/** Start offsets of every backtick run, by run length; `next` only moves forward, which keeps the scan linear. */
function backtickRuns(text) {
  const runs = new Map();
  for (const { 0: run, index } of text.matchAll(/`+/g)) {
    const entry = runs.get(run.length) ?? runs.set(run.length, { starts: [], next: 0 }).get(run.length);
    entry.starts.push(index);
  }
  return runs;
}

function nextRunStart(runs, length, from) {
  const entry = runs.get(length) ?? { starts: [], next: 0 };
  while (entry.next < entry.starts.length && entry.starts[entry.next] < from) entry.next += 1;
  return entry.starts[entry.next] ?? -1;
}

/**
 * One in-order scan: whichever of a fence (at a line start), a comment or a code span opens first
 * wins, and the others inside it are inert. A span closes at the next backtick run of its length in
 * its paragraph, else its backticks are text. An unclosed comment indented by zero to three spaces
 * hides the rest of the text; an unclosed fence runs to the end. Input must be LF.
 * @param {string} text
 * @returns {{ dead: Uint8Array, code: Uint8Array, hiddenTail: number }} dead marks comments and fences, code marks spans; hiddenTail is a line start or -1
 */
function scanDead(text) {
  const dead = new Uint8Array(text.length);
  const code = new Uint8Array(text.length);
  const runs = backtickRuns(text);
  let paragraphStop = -1;
  let rawEnd = -1;
  let hiddenTail = -1;
  let index = 0;
  while (index < text.length) {
    const atLineStart = index === 0 || text[index - 1] === '\n';
    const fence = atLineStart ? FENCE_OPEN.exec(text.slice(index, lineEndAt(text, index))) : null;
    if (fence) {
      const end = fenceEnd(text, index, fence[1]);
      dead.fill(1, index, end);
      index = end;
      continue;
    }
    if (atLineStart && index >= rawEnd && HTML_BLOCK.test(text.slice(index, lineEndAt(text, index)))) {
      const blank = text.slice(index).search(/\n[ \t]*(?:\n|$)/);
      rawEnd = blank === -1 ? text.length : index + blank;
    }
    if (index >= rawEnd && text[index] === '\\' && (text[index + 1] === '`' || text[index + 1] === '\\')) {
      index += 2;
      continue;
    }
    if (index >= rawEnd && text[index] === '`') {
      let length = 1;
      while (text[index + length] === '`') length += 1;
      if (paragraphStop <= index) paragraphStop = paragraphEnd(text, index);
      const closer = nextRunStart(runs, length, index + length);
      const isSpan = closer !== -1 && (closer < paragraphStop || (length > 2 && NESTED_FENCE_INDENT.test(text.slice(text.lastIndexOf('\n', index) + 1, index))));
      if (isSpan) code.fill(1, index, closer + length);
      index = isSpan ? closer + length : index + length;
      continue;
    }
    const short = SHORT_COMMENT.exec(text.slice(index, index + 6));
    if (short) {
      dead.fill(1, index, index + short[0].length);
      index += short[0].length;
      continue;
    }
    const commentEnd = text.startsWith('<!--', index) ? text.indexOf('-->', index + 4) : -1;
    if (commentEnd === -1) {
      if (text.startsWith('<!--', index) && isHiddenCommentStart(text, index)) {
        dead.fill(1, index);
        hiddenTail = text.lastIndexOf('\n', index - 1) + 1;
        break;
      }
      index += 1;
      continue;
    }
    dead.fill(1, index, commentEnd + 3);
    index = commentEnd + 3;
  }
  return { dead, code, hiddenTail };
}

function deadMask(text) {
  return scanDead(text).dead;
}

function withoutMarked(text, ...masks) {
  let result = '';
  for (let index = 0; index < text.length; index += 1) {
    if (!masks.some((mask) => mask[index])) result += text[index];
  }
  return result;
}

/**
 * Removes `<!-- ... -->` comments and fenced blocks (backtick and tilde) in one in-order scan.
 * @param {string} text
 * @returns {string}
 */
export function stripCommentsAndFences(text) {
  const normalized = normalizeNewlines(text);
  return withoutMarked(normalized, deadMask(normalized));
}

const MARKER_LINE = /^<!-- groundwork:\S+ -->$/;
const AGENT_LINE = /^Agent: .+$/;

/**
 * Index of the PR footer break: the last `---` line, when only blank lines, groundwork markers and one
 * `Agent:` line follow it to the end. -1 otherwise, so a `---` rule in an issue body stays content.
 * @param {string[]} lines
 * @returns {number}
 */
export function findFooterBreak(lines) {
  const breakIndex = lines.lastIndexOf(SECTION_BREAK);
  if (breakIndex === -1) return -1;
  const rest = lines.slice(breakIndex + 1).map((line) => line.trim()).filter((line) => line !== '' && !MARKER_LINE.test(line));
  return rest.length === 1 && AGENT_LINE.test(rest[0]) ? breakIndex : -1;
}

/**
 * Level-2 sections outside comments and fences. `content` is the text between
 * the heading and the next level-2 heading or the PR footer break (see `findFooterBreak`), trimmed. `byName` keeps the first
 * occurrence of a repeated name; `duplicates` lists each repeated name once.
 * @param {string} body
 * @returns {{ sections: Array<{ name: string, line: string, content: string }>, byName: Record<string, string>, duplicates: string[] }}
 */
export function parseSections(body) {
  const lines = stripCommentsAndFences(body).split('\n');
  const footerBreak = findFooterBreak(lines);
  const sections = [];
  let open = false;
  for (const [index, line] of lines.entries()) {
    const heading = SECTION_HEADING.exec(line);
    if (heading) {
      sections.push({ name: heading[1].replace(TRAILING_GROUP, '').trim(), line: line.trimEnd(), content: [] });
      open = true;
      continue;
    }
    if (index === footerBreak) open = false;
    if (open) sections[sections.length - 1].content.push(line);
  }
  const result = sections.map((section) => ({ ...section, content: section.content.join('\n').trim() }));
  const firstByName = new Map();
  const duplicates = [];
  for (const section of result) {
    if (!firstByName.has(section.name)) {
      firstByName.set(section.name, section.content);
      continue;
    }
    if (!duplicates.includes(section.name)) duplicates.push(section.name);
  }
  return { sections: result, byName: Object.fromEntries(firstByName), duplicates };
}

/**
 * GitHub closing keywords outside comments, fences and inline code spans. `keyword` is
 * lower-case; `owner` and `repo` are null for same-repo refs. A colon after the keyword is
 * accepted. Both `#N`, `owner/repo#N` and `https://github.com/owner/repo/(issues|pull)/N` match.
 * @param {string} body
 * @returns {Array<{ keyword: string, owner: string|null, repo: string|null, number: number }>}
 */
export function findClosingRefs(body) {
  const normalized = normalizeNewlines(body);
  const { dead, code } = scanDead(normalized);
  const text = withoutMarked(normalized, dead, code);
  return [...text.matchAll(CLOSING_REF)].map((match) => ({
    keyword: match[1].toLowerCase(),
    owner: match[2] ?? match[5] ?? null,
    repo: match[3] ?? match[6] ?? null,
    number: Number(match[4] ?? match[7]),
  }));
}

/**
 * IDs such as `E1` or `AC3` from checklist lines `- [ ] <id> ...` / `- [x] <id> ...`.
 * `prefix` is literal; the id is the prefix plus digits. Order and duplicates kept.
 * @param {string} content
 * @param {string} prefix
 * @returns {string[]}
 */
export function criterionIds(content, prefix) {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const line = new RegExp(`^[ \\t]*[-*][ \\t]+\\[[ xX]\\][ \\t]+(${escaped}\\d+)(?![\\w])`);
  return normalizeNewlines(content).split('\n').flatMap((text) => {
    const match = line.exec(text);
    return match ? [match[1]] : [];
  });
}

function splitRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

const isTableRow = (line) => line.trim().startsWith('|');
const isSeparatorRow = (line) => isTableRow(line) && splitRow(line).every((cell) => /^:?-+:?$/.test(cell));

/**
 * First GFM table in the content, as one record per body row keyed by header cell.
 * Missing cells are empty strings. No table gives an empty array.
 * @param {string} content
 * @returns {Array<Record<string, string>>}
 */
export function parseTable(content) {
  const lines = normalizeNewlines(content).split('\n');
  const start = lines.findIndex((line, index) => isTableRow(line) && index + 1 < lines.length && isSeparatorRow(lines[index + 1]));
  if (start === -1) return [];
  const headers = splitRow(lines[start]);
  const rows = [];
  for (let index = start + 2; index < lines.length && isTableRow(lines[index]); index += 1) {
    const cells = splitRow(lines[index]);
    rows.push(Object.fromEntries(headers.map((header, column) => [header, cells[column] ?? ''])));
  }
  return rows;
}

function parseStateHeader(headingLine) {
  const header = { checkpoint: null, at: null, agent: null, session: null };
  const group = STATE_GROUP.exec(headingLine);
  if (!group) return header;
  const positional = [];
  for (const part of group[1].split(HEADER_SEPARATOR).map((value) => value.trim())) {
    if (/^checkpoint\s/i.test(part)) header.checkpoint = part.replace(/^checkpoint\s+/i, '');
    else if (/^session\s/i.test(part)) header.session = part.replace(/^session\s+/i, '');
    else if (part !== '') positional.push(part);
  }
  [header.at = null, header.agent = null] = positional;
  return header;
}

/**
 * Parses a 6.5 `## State` section. Pass a `parseSections` entry (`{ line, content }`) or a
 * string starting with the `## State (...)` heading. The header comes from the parenthesised
 * group on the heading line, split on `·`: `checkpoint` and `session` by prefix, the rest
 * positionally as `at` then `agent`; absent parts are null (`checkpoint` stays a string).
 * `fields` maps `Key:` lines to their trimmed values; a non-key line continues the previous
 * field, joined with a newline.
 * @param {string | { line: string, content: string }} section
 * @returns {{ header: { checkpoint: string|null, at: string|null, agent: string|null, session: string|null }, fields: Record<string, string> }}
 */
export function parseStateSection(section) {
  const text = typeof section === 'string' ? section : `${section.line}\n${section.content}`;
  const lines = normalizeNewlines(text).split('\n');
  const headingLine = lines.find((line) => /^##[ \t]+State\b/.test(line)) ?? '';
  const fields = new Map();
  let current = null;
  for (const line of lines) {
    if (line === headingLine || line.trim() === '') continue;
    const match = line.startsWith('#') ? null : STATE_FIELD.exec(line);
    if (match) {
      current = match[1].trim();
      fields.set(current, match[2].trim());
      continue;
    }
    if (current !== null) fields.set(current, `${fields.get(current)}\n${line.trim()}`.trim());
  }
  return { header: parseStateHeader(headingLine), fields: Object.fromEntries(fields) };
}

/**
 * Unique `<...>` tokens of a template, in order of first appearance, ignoring
 * comments and fences. A token starts with a non-space character other than `!` or `/`.
 * @param {string} templateText
 * @returns {string[]}
 */
export function templatePlaceholders(templateText) {
  const text = stripCommentsAndFences(templateText);
  return [...new Set(text.match(PLACEHOLDER) ?? [])];
}

/**
 * Replaces every `<name>` placeholder outside comments and fences with `values[name]`.
 * One pass: a value that itself looks like a placeholder is not filled again. A placeholder
 * with no value, or a `null` or `undefined` one, stays in the text and is listed in `unfilled`
 * (with its angle brackets, once).
 * @param {string} template
 * @param {Record<string, string|number|null|undefined>|null} [values] keyed by the placeholder text without the brackets
 * @returns {{ text: string, unfilled: string[] }}
 */
export function fillTemplate(template, values) {
  const provided = values ?? {};
  const source = normalizeNewlines(template);
  const dead = deadMask(source);
  const unfilled = new Set();
  const text = source.replace(PLACEHOLDER, (token, offset) => {
    if (dead[offset]) return token;
    const name = token.slice(1, -1);
    if (Object.hasOwn(provided, name) && provided[name] != null) return String(provided[name]);
    unfilled.add(token);
    return token;
  });
  return { text, unfilled: [...unfilled] };
}

function liveLines(text) {
  const { dead, hiddenTail } = scanDead(text);
  const lines = [];
  let tailStart = -1;
  let start = 0;
  for (const value of text.split('\n')) {
    if (start === hiddenTail) tailStart = lines.length;
    lines.push({ text: value, live: !dead[start] });
    start += value.length + 1;
  }
  return { lines, tailStart: tailStart === -1 ? lines.length : tailStart };
}

/** Required-section diagnostics: hidden-tail headings are not live. @param {string} body @returns {{ line: number, sections: string[] }|null} */
export function unclosedComment(body) {
  const { lines, tailStart } = liveLines(normalizeNewlines(body));
  if (tailStart === lines.length) return null;
  const sections = lines.slice(tailStart).flatMap(({ text }) => SECTION_HEADING.exec(text)?.[1].replace(TRAILING_GROUP, '').trim() ?? []);
  return { line: tailStart + 1, sections };
}

/** Maps live section boundaries to source offsets so stripped newlines cannot shift them. */
function sectionSourceMap(body, name) {
  const text = normalizeNewlines(body), { dead } = scanDead(text);
  const offsets = Array.from({ length: text.length }, (_, index) => index).filter((index) => !dead[index]);
  const lines = offsets.map((index) => text[index]).join('').split('\n'), footerBreak = findFooterBreak(lines);
  const headingName = (line) => SECTION_HEADING.exec(line)?.[1].replace(TRAILING_GROUP, '').trim();
  const start = lines.findIndex((line) => headingName(line) === name);
  if (start === -1) return null;
  const next = lines.findIndex((line, index) => index > start && (index === footerBreak || SECTION_HEADING.test(line))), end = next === -1 ? lines.length : next;
  const sourceOffset = (line) => offsets[lines.slice(0, line).join('\n').length + (line > 0 ? 1 : 0)] ?? text.length;
  return { text, dead, from: sourceOffset(start), to: sourceOffset(end) };
}

/** Release-note diagnostics quote source, not stripped content. @param {string} body @param {string} name @returns {string|null} */
export function firstHiddenLine(body, name) {
  const mapped = sectionSourceMap(body, name);
  if (mapped === null) return null;
  for (let index = mapped.from; index < mapped.to; index++) {
    if (!mapped.dead[index]) continue;
    const lineStart = mapped.text.lastIndexOf('\n', index - 1) + 1;
    return mapped.text.slice(lineStart, lineEndAt(mapped.text, lineStart));
  }
  return null;
}

/**
 * Replaces the content of the first level-2 section `name`, keeping its heading line,
 * or inserts `## name` plus the content before a hidden tail, appending it when there is
 * no hidden tail. When `content` itself starts with a `## ` heading, that heading replaces
 * the old one (used to rewrite the `## State  (checkpoint ...)` line). A section ends at
 * the next level-2 heading or at a line that is exactly `---` (a PR footer survives). Headings are
 * found by the same scan as `stripCommentsAndFences`. The result uses LF and ends with exactly one newline.
 * @param {string} body
 * @param {string} name
 * @param {string} content
 * @returns {string}
 */
export function replaceSection(body, name, content) {
  const { lines, tailStart } = liveLines(normalizeNewlines(body));
  const newContent = normalizeNewlines(content).replace(/\s+$/, '');
  const replacesHeading = /^##[ \t]/.test(newContent);
  const start = lines.findIndex((line) => {
    const heading = line.live ? SECTION_HEADING.exec(line.text) : null;
    return heading !== null && heading[1].replace(TRAILING_GROUP, '').trim() === name;
  });
  const section = replacesHeading ? newContent : `## ${name}\n${newContent}`;
  if (start === -1) {
    const head = lines.slice(0, tailStart).map((line) => line.text).join('\n').trimEnd();
    const tail = lines.slice(tailStart).map((line) => line.text).join('\n').replace(/\n+$/, '');
    const inserted = `${head === '' ? '' : `${head}\n\n`}${section}\n`;
    return tail === '' ? inserted : `${inserted}\n${tail}\n`;
  }
  const next = lines.findIndex((line, index) => index > start && line.live
    && (SECTION_HEADING.test(line.text) || line.text === SECTION_BREAK));
  const end = next === -1 ? tailStart : next;
  const before = lines.slice(0, start).map((line) => line.text);
  const after = lines.slice(end).map((line) => line.text);
  const kept = replacesHeading ? newContent : `${lines[start].text}\n${newContent}`;
  const result = [...before, kept, ...(after.length === 0 ? [] : ['', ...after])].join('\n');
  return `${result.replace(/\n+$/, '')}\n`;
}

/**
 * Raw text of the level-2 section `name` of a template file that holds several comments, one
 * per section; markers (HTML comments) are kept, unlike `parseSections`. `null` when absent.
 * @param {string} templateText
 * @param {string} name
 * @returns {string|null}
 */
export function templateSection(templateText, name) {
  const { lines, tailStart } = liveLines(normalizeNewlines(templateText));
  const headingName = (line) => SECTION_HEADING.exec(line.text)?.[1].replace(TRAILING_GROUP, '').trim();
  const start = lines.findIndex((line) => line.live && headingName(line) === name);
  if (start === -1) return null;
  const next = lines.findIndex((line, index) => index > start && line.live && SECTION_HEADING.test(line.text));
  const end = next === -1 ? tailStart : next;
  return lines.slice(start + 1, end).map((line) => line.text).join('\n').trim();
}

const markerText = (name) => `<!-- groundwork:${name} -->`;

/**
 * @param {string} body
 * @param {string} name
 * @returns {boolean}
 */
export function hasMarker(body, name) {
  return normalizeNewlines(body).includes(markerText(name));
}

function liveMarkerLines(body, name) {
  const escaped = markerText(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const marker = new RegExp(`^ {0,3}${escaped}[ \\t]*$`);
  const marked = normalizeNewlines(body).split('\n').map((line, index) => marker.test(line) ? `\0${index}\0${line}` : line).join('\n');
  return [...stripCommentsAndFences(marked).matchAll(/\0(\d+)\0/g)].map((match) => Number(match[1]));
}

/** True when the marker is alone on a live line; comments and fences never count. */
export function hasMarkerLine(body, name) {
  return liveMarkerLines(body, name).length > 0;
}

/** Drops exactly the live marker-only lines, preserving all other text. */
export function removeMarkerLine(body, name) {
  const dropped = new Set(liveMarkerLines(body, name));
  return normalizeNewlines(body).split('\n').filter((_, index) => !dropped.has(index)).join('\n');
}

/**
 * Appends the marker on its own last line. Idempotent.
 * @param {string} body
 * @param {string} name
 * @returns {string}
 */
export function addMarker(body, name) {
  const text = normalizeNewlines(body);
  if (hasMarker(text, name)) return text;
  const head = text.trimEnd();
  return `${head === '' ? '' : `${head}\n\n`}${markerText(name)}\n`;
}

/**
 * Removes every occurrence of the marker. A line holding only the marker is dropped;
 * trailing blank lines left behind are trimmed to one newline when the body had one.
 * @param {string} body
 * @param {string} name
 * @returns {string}
 */
export function removeMarker(body, name) {
  const text = normalizeNewlines(body);
  if (!hasMarker(text, name)) return text;
  const marker = markerText(name);
  const kept = text.split('\n').flatMap((line) => {
    if (line.trim() === marker) return [];
    return [line.split(marker).join('')];
  });
  const result = kept.join('\n');
  if (!text.endsWith('\n')) return result.trimEnd();
  return `${result.trimEnd()}\n`;
}

/**
 * `label:` values of an issue-form YAML by regex (no YAML parser), in file order. Only
 * non-list-item lines match, so checkbox option labels (`- label: ...`) are skipped.
 * Surrounding single or double quotes are removed.
 * @param {string} yamlText
 * @returns {string[]}
 */
export function formFieldLabels(yamlText) {
  const labels = [];
  for (const line of normalizeNewlines(yamlText).split('\n')) {
    const match = /^\s*label:[ \t]*(.*?)[ \t]*$/.exec(line);
    if (!match) continue;
    labels.push(match[1].replace(/^(["'])(.*)\1$/, '$2'));
  }
  return labels;
}
