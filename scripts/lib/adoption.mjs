import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { GitHubError, apiPath } from './github.mjs';

// Safe side per reader: scripts that comment, label or select do nothing, both on a broken manifest and on a baselined
// issue. Gate and PR metadata refuse a broken manifest; Gate also refuses a baselined issue. A baselined issue is picked
// up by the marker on the first line of its own body; the manifest never changes for it.

/** @typedef {{ adopted: boolean, adoptedAt: number|null, baselined: ReadonlySet<number> }} Adoption
 *   baselined issues existed before adoption and are left alone until their body carries the marker */

export const ADOPTION_FILE = '.github/groundwork/adoption.json';
export const PICKED_UP_MARKER = '<!-- groundwork:picked-up -->';
export const pickUpCommand = (number) => `node scripts/gw.mjs pick-up --issue ${number}`;
const pickUpStep = (number) => `Run \`${pickUpCommand(number)}\` for that issue, which previews the edit.`;
export const PICK_UP_STEP = pickUpStep('N');
export const baselineRefusal = (number) => `#${number} is in the adoption baseline. ${pickUpStep(number)}`;
/** @type {Adoption} */
export const UNADOPTED = Object.freeze({ adopted: false, adoptedAt: null, baselined: new Set() });

const SCHEMA_VERSION = 1;
const KEYS = ['schemaVersion', 'adoptedAt', 'issues'];
const NOT_FOUND = 404;

/** A GitHubError, so that an outage or a refused read is handled like any other: status, method and path are the cause's. */
export class AdoptionError extends GitHubError {
  name = 'AdoptionError';

  constructor(problem, { cause } = {}) {
    super(`${ADOPTION_FILE} ${problem}; fix it on the default branch, then rerun`, cause);
    this.cause = cause;
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new AdoptionError('is not valid JSON', { cause: error });
  }
}

function parseAdoptedAt(value) {
  const time = new Date(value);
  // Only the form GitHub writes survives the round trip, so 30 February cannot roll over into March.
  const written = !Number.isNaN(time.getTime()) && time.toISOString().replace(/\.\d{3}Z$/, 'Z') === value;
  if (!written) throw new AdoptionError('needs "adoptedAt": a UTC time as GitHub writes it, such as 2026-02-01T00:00:00Z');
  return time.getTime();
}

function readNumbers(entries) {
  if (!Array.isArray(entries)) throw new AdoptionError('needs an "issues" array');
  const numbers = new Set();
  for (const { number } of entries.map((entry) => entry ?? {})) {
    if (!Number.isSafeInteger(number) || number < 1) throw new AdoptionError('has an entry in "issues" without a positive integer "number"');
    if (numbers.has(number)) throw new AdoptionError(`lists #${number} twice`);
    numbers.add(number);
  }
  return numbers;
}

/** @returns {Adoption} */
export function parseAdoption(text) {
  const manifest = parseJson(text);
  if (manifest?.schemaVersion !== SCHEMA_VERSION) throw new AdoptionError(`needs "schemaVersion": ${SCHEMA_VERSION}`);
  const unknown = Object.keys(manifest).filter((key) => !KEYS.includes(key));
  if (unknown.length > 0) throw new AdoptionError(`has unknown keys ${JSON.stringify(unknown)}`);
  const adoptedAt = parseAdoptedAt(manifest.adoptedAt);
  return { adopted: true, adoptedAt, baselined: readNumbers(manifest.issues) };
}

/** For CI, whose checkout is the trusted base. */
export async function readAdoption({ root }) {
  let text;
  try {
    text = await readFile(path.join(root, ADOPTION_FILE), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return UNADOPTED;
    throw new AdoptionError(`could not be read (${error.code})`, { cause: error });
  }
  return parseAdoption(text);
}

/** For agent scripts, whose checkout may be a branch that exempts itself: no `ref`, so GitHub serves the default branch. */
export async function loadAdoption(client, repoRef) {
  const contents = apiPath('/repos/{owner}/{repo}/contents/{path}', { ...repoRef, path: ADOPTION_FILE });
  const { status, data } = await client.request('GET', contents, { okStatuses: [NOT_FOUND] }).catch((error) => {
    throw new AdoptionError(`could not be read from the default branch (${error.message.split('\n')[0]})`, { cause: error });
  });
  if (status === NOT_FOUND) return UNADOPTED;
  if (data?.encoding !== 'base64' || typeof data.content !== 'string') throw new AdoptionError('did not come back as a base64 file');
  return parseAdoption(Buffer.from(data.content, 'base64').toString('utf8'));
}

/** For a pull request: GitHub stamps its creation once, so reopening, retargeting or a push never changes the answer. */
export const isFromBeforeAdoption = ({ adopted, adoptedAt }, createdAt) => adopted && Date.parse(createdAt) <= adoptedAt;

/** Only the whole first line counts: nothing stands before it that could turn it into quoted or hidden text. */
export const hasPickUpMarker = (body) => String(body ?? '').split('\n', 1)[0].replace(/[ \r]+$/, '') === PICKED_UP_MARKER;

/**
 * The one membership rule. An issue opened after adoption is under the ordinary rules, whatever the list says.
 * Without a readable date or body a listed issue stays baselined, which exempts nothing; picked up would.
 * @param {{ number: number, created_at?: string, body?: string|null }} issue as GitHub returns it, which stamps created_at
 * @returns {'baselined'|'picked-up'|null}
 */
export function adoptionStateOf({ adoptedAt, baselined }, issue) {
  const createdAt = Date.parse(issue.created_at);
  if (createdAt > adoptedAt || !baselined.has(issue.number)) return null;
  return createdAt <= adoptedAt && hasPickUpMarker(issue.body) ? 'picked-up' : 'baselined';
}
