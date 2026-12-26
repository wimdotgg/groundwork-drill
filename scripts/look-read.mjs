// Reading only: the access every Look part gets.
import { isUtf8 } from 'node:buffer';
import { GitHubError } from './lib/github.mjs';

const CONCURRENT_REQUESTS = 6;
const UNREADABLE_TEXT = 'the content is not readable text';

const isRateLimit = (message, headers = {}) => /rate limit/i.test(message) || 'retry-after' in headers || headers['x-ratelimit-remaining'] === '0';
const denial = (status, message) => ({ denied: `${status} ${message}`.trim(), status, message });

/** Two reads, both GET, with at most six requests at once. */
export function readOnly(client) {
  let active = 0;
  const waiters = [];
  // A finished request hands its slot straight to a waiter, so a later caller cannot slip in between.
  function release() {
    const wake = waiters.shift();
    if (wake) wake();
    else active -= 1;
  }
  async function limited(operation) {
    if (active < CONCURRENT_REQUESTS) active += 1;
    else await new Promise((resolve) => waiters.push(resolve));
    try {
      return await operation();
    } finally {
      release();
    }
  }
  async function get(path, { query, deniedStatuses = [] } = {}) {
    const denials = [403, 404, ...deniedStatuses];
    const { status, data, headers } = await limited(() => client.request('GET', path, { query, okStatuses: denials }));
    if (!denials.includes(status)) return { data };
    const message = String(data?.message ?? '');
    if (status === 403 && isRateLimit(message, headers)) throw new GitHubError(`rate limited: ${message}`, { status, method: 'GET', path });
    return denial(status, message);
  }
  // paginate drops total_count, so a counted list reads it from a one-item page first.
  async function total(path, query) {
    const first = await get(path, { query: { ...query, per_page: 1 } });
    if (first.denied) return first;
    const count = first.data?.total_count;
    if (Number.isInteger(count)) return { count };
    throw new GitHubError(`${path} has no total_count`, { status: 200, path });
  }
  async function list(path, { query = {}, itemsKey } = {}) {
    const expected = itemsKey ? await total(path, query) : {};
    if (expected.denied) return expected;
    try {
      const data = await limited(() => client.paginate(path, { query, itemsKey }));
      if (itemsKey && data.length !== expected.count) throw new GitHubError(`${path} listed ${data.length} of ${expected.count}`, { path });
      return { data };
    } catch (error) {
      if (![403, 404].includes(error.status)) throw error;
      // paginate hides the headers that mark a rate limit, so get asks for the refused page again and judges that answer.
      const again = await get(error.path);
      if (again.denied) return again;
      throw error;
    }
  }
  return Object.freeze({ get, list });
}

/** One file of the branch as text, or the same denial shape as `get`. */
export async function readText(read, { target, path, branch }) {
  const file = path.split('/').map(encodeURIComponent).join('/');
  const result = await read.get(`/repos/${target}/contents/${file}`, { query: { ref: branch } });
  if (result.denied) return result;
  const { content, encoding } = result.data ?? {};
  const bytes = encoding === 'base64' && typeof content === 'string' ? Buffer.from(content, 'base64') : null;
  if (bytes && isUtf8(bytes) && !bytes.includes(0)) return { data: bytes.toString('utf8') };
  return { denied: UNREADABLE_TEXT, status: 200, message: UNREADABLE_TEXT };
}

// Rejections surface in list order, so which failure is reported does not depend on timing.
export async function inOrder(promises) {
  const settled = await Promise.allSettled(promises);
  const failed = settled.find(({ status }) => status === 'rejected');
  if (failed) throw failed.reason;
  return settled.map(({ value }) => value);
}

export async function readField(field, operation) {
  try {
    return await operation;
  } catch (error) {
    error.field ??= field;
    throw error;
  }
}
