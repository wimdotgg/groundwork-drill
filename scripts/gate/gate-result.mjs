// The newest result that Gate posted on a commit: one reading for the sweep, the inbox and gw status.
import { apiPath } from '../lib/github.mjs';
import { isList, isNullOr, isText } from './facts.mjs';
import { checkNames } from './post.mjs';

const isCheckRun = (run) => Number.isSafeInteger(run.id)
  && isNullOr(run.output?.title ?? null, isText) && isNullOr(run.output?.summary ?? null, isText);

/**
 * Only the keeper's own checks count, under the names that `modes` give for the PR's base.
 * @returns {Promise<{ name: string, title: string|null, summary: string }|null>}
 */
export async function readGateResult({ client, repo, config }, { headSha, baseRef, modes }) {
  const names = modes.flatMap((mode) => checkNames({ mode, pull: { baseRef } }));
  const path = apiPath('/repos/{owner}/{repo}/commits/{headSha}/check-runs', { ...repo, headSha });
  const runs = await client.paginate(path, { query: { filter: 'all' }, itemsKey: 'check_runs' });
  // An odd check of another App must not matter, so only the keeper's own are validated.
  const own = runs.filter((run) => run?.app?.slug === config.apps.release && names.includes(run.name));
  if (!isList(own, isCheckRun)) throw new Error(`GET ${path}: GitHub returned a malformed check run`);
  const newest = own.sort((a, b) => a.id - b.id).at(-1);
  if (!newest) return null;
  const { name, output } = newest;
  return { name, title: output?.title ?? null, summary: output?.summary ?? '' };
}
