// The step `dependency` of the sweep (spec 10.2, #405): it opens the Chore issue of a Dependabot PR and links it. Merging and updating stay with lanes.mjs.
import { dependabotCommitsAreTrusted, dependabotUpdateType, loadCommitFacts } from '../ci/pr-metadata.mjs';
import { resolveIssueType } from '../lib/issue-model.mjs';
import { addMarker, findClosingRefs, hasMarker } from '../lib/markdown.mjs';
import { isTrustedAuthor, sameLogin } from '../lib/trust.mjs';
import { get, pathOf } from './lanes.mjs';
import { readPull } from './post.mjs';

const DEPENDABOT = 'dependabot[bot]';
const MAX_BODY_LENGTH = 65535;
export const CONFLICT_ADVICE = { why: 'Dependabot rebuilds a branch that only it wrote to, and a commit by a session would end that.',
  next: 'Wait for Dependabot to rebuild the branch. If anyone else wrote to it, ask the owner to comment `@dependabot recreate`' };
const markerOf = (number) => `dependency-pr-${number}`;

export const isDependabotPull = ({ user }) => sameLogin(user?.login, DEPENDABOT);

/** The one issue a PR closes. The body holds release notes of strangers, so a reference in it counts only when its issue names the PR. */
export async function readLink(context, { number: pull, body }) {
  const { config, repo, keeper } = context;
  const refs = findClosingRefs(body ?? '');
  if (refs.length === 0) return { issue: null };
  const [{ owner, repo: name, number }] = refs;
  if (refs.length > 1 || (owner !== null && !sameLogin(`${owner}/${name}`, `${repo.owner}/${repo.repo}`))) return { reason: 'its text does not close exactly one issue of this repository' };
  const issue = await get(context, 'issues/{number}', { number });
  if (issue?.state !== 'open') return { reason: `issue #${number} is closed: reopen it, or close the PR` };
  const isTrusted = sameLogin(issue.user?.login, keeper) || isTrustedAuthor({ login: issue.user?.login, kind: 'issue' }, config);
  const isChore = !issue.pull_request && resolveIssueType(issue, config) === 'Chore' && new RegExp(`\\bPR #${pull}\\b`).test(issue.body ?? '');
  return isTrusted && isChore ? { issue: number } : { reason: `#${number}, which it closes, is no Chore issue of a trusted author that names PR #${pull}` };
}

async function findIssue(context, number) {
  const issues = await context.client.paginate(pathOf(context, 'issues'), { query: { creator: context.keeper, state: 'all' } });
  const own = issues.filter((issue) => sameLogin(issue.user?.login, context.keeper) && !issue.pull_request && hasMarker(issue.body ?? '', markerOf(number)));
  return own.find(({ state }) => state === 'open') ?? own[0];
}

export async function planIssue(context, { number, title, body, head }) {
  const { commitAuthors, commitMessages } = await loadCommitFacts(context.client, { ...context.repo, number, headRef: head.ref });
  if (!dependabotCommitsAreTrusted(commitAuthors, context.config)) return { reason: 'not every commit is proven to be Dependabot\'s, so the sweep links no issue to it' };
  const found = await findIssue(context, number);
  if (found) return found.state === 'open' ? { issue: found.number } : { reason: `its issue #${found.number} is closed: reopen it, or close the PR` };
  return { updateType: dependabotUpdateType(title, body ?? '', commitMessages) };
}

/** Nothing in it comes from the PR but its number and class. */
export function issueFor(number, updateType, { dependency }) {
  const pr = `PR #${number}`;
  const approval = dependency.majorApproval === 'off' ? '' : ' or a major update, or one whose class cannot be read,';
  const body = [
    `## Outcome\nThe dependency update of ${pr} is on \`main\`, or that PR is closed without a merge.`,
    '## Serves',
    `## Scope\nOnly what Dependabot changes in ${pr}. Class when this issue was opened: \`${updateType}\`${updateType === 'major' ? ' (also used when the class cannot be read)' : ''}.`,
    `## Touches\nThe files of ${pr}.`,
    `## Acceptance criteria\n- [ ] AC1 ${pr} is merged with a passed \`Gate\` on its last commit.`,
    `## Verification plan\nAC1: \`node scripts/agent/token.mjs exec -- gh pr view ${number} --json state,statusCheckRollup\``,
    '## Risk\nmedium: a dependency can change behaviour. Back-out: revert the merge.',
    `## Context\n- Do not claim this issue: the work is ${pr}.\n- Review: a second agent reviews the current head, for every class.\n`
      + `- Approval: the owner approves a change of protected files${approval} on the current head.\n- Merge: the sweep merges it once \`Gate\` has passed.`,
  ].join('\n\n');
  return { title: `build(deps): take the update of ${pr}`, body: addMarker(body, markerOf(number)), type: 'Chore', labels: ['size:S'] };
}

async function createIssue(context, number, updateType) {
  const { data } = await context.writer.request('POST', pathOf(context, 'issues'), { body: issueFor(number, updateType, context.config) });
  if (!Number.isSafeInteger(data?.number)) throw new Error('GitHub did not name the new issue');
  return data.number;
}

/** Repeating it is safe: a created issue is found again by its marker. */
export async function writeIssue(context, { number, body }, plan) {
  const issue = plan.issue ?? await createIssue(context, number, plan.updateType);
  // On top: below, an unclosed comment or fence of the old text would hide it.
  const linked = `Closes #${issue}\n\n${body ?? ''}`.slice(0, MAX_BODY_LENGTH);
  await context.writer.request('PATCH', pathOf(context, 'pulls/{number}', { number }), { body: { body: linked } });
  const link = await readLink(context, await readPull(context, number));
  if (link.issue !== issue) throw new Error(`the PR does not close only issue #${issue}`);
  return `linked to issue #${issue}`;
}
