import { CODEOWNERS_PATH } from './bootstrap-tree.mjs';

const BYTE_ORDER_MARK = '\uFEFF';
const BLOCK_BEGIN = '<!-- groundwork:begin -->';
const BLOCK_END = '<!-- groundwork:end -->';
const MERGERS = { '.gitignore': mergeAbove, [CODEOWNERS_PATH]: mergeAbove, 'AGENTS.md': mergeBelow, 'CLAUDE.md': mergeBelow };
// GitHub ignores a CODEOWNERS rule with a negation or a character range.
const UNSUPPORTED_PATTERN = /^!|\[/;
const ITSELF_AND_BELOW = '(?:/.+)?';

export const MERGEABLE_PATHS = Object.keys(MERGERS);

const endLine = (text) => (text === '' || text.endsWith('\n') ? text : `${text}\n`);

// The last matching line wins in these files, so theirs go last.
function mergeAbove(theirs, ours) {
  if (theirs.startsWith(endLine(ours))) return { content: theirs };
  if (theirs.startsWith(BYTE_ORDER_MARK)) return { problem: 'starts with a byte order mark, which would break its first rule below our lines' };
  return { content: `${endLine(ours)}${theirs}`, result: 'our lines above theirs' };
}

function mergeBelow(theirs, ours) {
  const lines = (text) => `\n${text.replaceAll('\r\n', '\n').trim()}\n`;
  const block = `${BLOCK_BEGIN}\n${endLine(ours)}${BLOCK_END}\n`;
  const [begins, ends] = [BLOCK_BEGIN, BLOCK_END].map((marker) => theirs.split(marker).length - 1);
  if (begins + ends === 0) return { content: `${endLine(theirs)}${block}`, result: 'our marked block below their text' };
  if (begins === 1 && ends === 1 && lines(theirs).includes(lines(block))) return { content: theirs };
  return { problem: 'has a groundwork marker without exactly our text between one begin and one end marker' };
}

function decodeUtf8(buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    return null;
  }
}

/**
 * Joins our text to a file of the project and keeps the project's bytes.
 * @param {{ path: string, theirs: Buffer, ours: string }} file
 * @returns {{ problem: string } | { result: string, content: string }}
 */
export function mergeText({ path, theirs, ours }) {
  if (!Object.hasOwn(MERGERS, path)) return { problem: `cannot be merged; only ${MERGEABLE_PATHS.join(', ')} can` };
  if (!Buffer.isBuffer(theirs)) return { problem: 'its text was not read' };
  const text = decodeUtf8(theirs);
  if (text === null) return { problem: 'its text is not UTF-8' };
  const { problem, content, result = 'unchanged, it already holds our text' } = MERGERS[path](text, ours);
  return problem ? { problem } : { result, content };
}

const segmentSource = (segment) => segment.split(/(\*+|\?)/)
  .map((part) => part.startsWith('*') ? '[^/]*' : part === '?' ? '[^/]' : RegExp.escape(part)).join('');

/**
 * What may follow a match, once per reading. GitHub documents that `docs/*` covers no folder below `docs/`, but not whether
 * another wildcard at the end, such as `/docs*`, covers what a folder it matches contains: the first reading says no.
 */
function endings(pattern) {
  if (pattern.endsWith('/')) return ['/.+', '/.+'];
  const last = pattern.split('/').at(-1);
  if (!/[*?]/.test(last)) return [ITSELF_AND_BELOW, ITSELF_AND_BELOW];
  return last === '*' && pattern.includes('/') ? ['', ''] : ['', ITSELF_AND_BELOW];
}

/** The pattern as one regular expression per reading. */
function patternReadings(pattern) {
  const segments = pattern.replace(/^\/|\/$/g, '').split('/');
  const last = segments.pop();
  const folders = segments.map((segment) => segment === '**' ? '(?:[^/]+/)*' : `${segmentSource(segment)}/`).join('');
  // Only a slash before the last character ties a pattern to the root.
  const start = /\/./.test(pattern) ? '^' : '^(?:.+/)?';
  return endings(pattern).map((ending) => new RegExp(`${start}${folders}${last === '**' ? '.+' : segmentSource(last)}${ending}$`, 's'));
}

function parseRule(line, index) {
  const [pattern, ...owners] = line.replace(/(^|[ \t])#.*$/, '').split(/(?<!\\)[ \t]+/).filter(Boolean);
  if (!pattern || UNSUPPORTED_PATTERN.test(pattern)) return [];
  return [{ readings: patternReadings(pattern.replaceAll('\\ ', ' ')), owners, line, number: index + 1 }];
}

/**
 * The files whose changes somebody other than `owner` approves, or nobody, with the CODEOWNERS line that decides it.
 * Where GitHub does not document what a pattern covers, a file counts when either reading gives it to somebody else.
 * @param {{ codeowners: string, paths: string[], owner: string }} options `owner` is a login without `@`
 * @returns {{ path: string, line: string | null, number: number | null }[]} `line` is null when no rule matches
 */
export function foreignOwners({ codeowners, paths, owner }) {
  const rules = codeowners.split(/\r?\n/).flatMap(parseRule);
  const mention = `@${owner}`.toLowerCase();
  const isForeign = (rule) => !rule?.owners.length || rule.owners.some((name) => name.toLowerCase() !== mention);
  return paths.flatMap((path) => {
    const deciding = [0, 1].map((reading) => rules.findLast(({ readings }) => readings[reading].test(path)));
    return deciding.filter(isForeign).slice(0, 1).map((rule) => ({ path, line: rule?.line ?? null, number: rule?.number ?? null }));
  });
}
