// Shape checks for the facts Gate judges. Each check is total: any value gives true or false, never an exception.

// Spaces, control and format characters, fillers and the braille blank show nothing, so text needs one other character.
const VISIBLE_CHARACTER = /[^\s\p{C}\p{Default_Ignorable_Code_Point}\u2800]/u;
const COMMIT_SHA = /^[0-9a-f]{40}$/i;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
const ONE_LINE_URL = /^https:\/\/[^\s\p{C}]+$/u;

export const isText = (value) => typeof value === 'string' && VISIBLE_CHARACTER.test(value);

export const isSha = (value) => typeof value === 'string' && COMMIT_SHA.test(value);

// Date rolls 30 February over into March, so the day has to survive a round trip.
function isRealDay(day) {
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day);
}

/** An ISO 8601 date and time with a zone. */
export const isTime = (value) => typeof value === 'string' && ISO_TIME.test(value) && isRealDay(value.slice(0, 10));

/** For a fact whose null has a meaning, such as a base that never changed; undefined still means "not read". */
export const isNullOr = (value, test) => value === null || test(value);

/** Array methods such as every pass over holes, so each index is looked up. */
export const isList = (value, test) => Array.isArray(value) && [...value.keys()].every((index) => index in value && test(value[index]));

/** Every failure links the PR, so an evaluator without its URL cannot report anything and has to throw. */
export function requirePrUrl(prUrl, name) {
  if (typeof prUrl !== 'string' || !ONE_LINE_URL.test(prUrl)) throw new TypeError(`${name} requires prUrl`);
}
