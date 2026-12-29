// The newest result that Gate posted on a commit: one reading for the sweep, the inbox and gw status.
import { isNullOr, isText } from './facts.mjs';
import { checkNames, isUnfinished, readOwnChecks } from './post.mjs';

const isCheckRun = (run) => Number.isSafeInteger(run.id)
  && isNullOr(run.output?.title ?? null, isText) && isNullOr(run.output?.summary ?? null, isText);

/**
 * Only the keeper's own checks count, under the names that `modes` give for the PR's base.
 * @returns {Promise<{ name: string, title: string|null, summary: string, hasUnfinished: boolean }|null>}
 */
export async function readGateResult({ client, repo, config }, { headSha, baseRef, modes }) {
  const names = modes.flatMap((mode) => checkNames({ mode, pull: { baseRef } }));
  const own = await readOwnChecks({ client, repo, config }, { headSha, names, isCheckRun });
  const newest = own.sort((a, b) => a.id - b.id).at(-1);
  if (!newest) return null;
  const { name, output } = newest;
  return { name, title: output?.title ?? null, summary: output?.summary ?? '', hasUnfinished: own.some(isUnfinished) };
}
