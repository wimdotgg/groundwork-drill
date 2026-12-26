// The owner's approval of an Epic's plan, read from its plan/E PRs.
import { commitsInView, readActivity } from './approval-view.mjs';
import { GitHubError, apiPath } from './github.mjs';
import { isOrderOnlyChange, planSequence } from './plan-text.mjs';
import { sameLogin } from './trust.mjs';

/** @typedef {{ approved: boolean, openPlanPr: number|null, next: string|null, reviewStep: string|null, sequence: number[] }} EpicPlan
 *   next: the step that lets the children start, null when they may. reviewStep: the step of an open plan PR. */

const NOT_FOUND = 404;
const REPO_PATH = '/repos/{owner}/{repo}';
const DECIDING_REVIEWS = ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'];

function readTime(value, pull) {
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new GitHubError(`plan PR #${pull.number} has a review or merge without a readable time; rerun`);
  return time;
}

/** The commits that arrived on the plan branch up to the merge. Later activity is ignored: a new version may reuse the branch, and it cannot change the merged PR. */
async function readPlanArrivals({ client, repoRef, epic }, pull) {
  const end = pull.merged_at ? readTime(pull.merged_at, pull) : Infinity;
  const arrivals = (await readActivity(client, repoRef, `plan/${epic}`)).filter((entry) => entry.activity_type !== 'branch_deletion')
    .map(({ after, timestamp }) => ({ after, time: Date.parse(timestamp) })).filter(({ time }) => time <= end);
  const newest = Math.max(...arrivals.map(({ time }) => time));
  const endsAtHead = arrivals.length > 0 && arrivals.every(({ after, time }) => time < newest || after === pull.head.sha);
  if (!endsAtHead) throw new GitHubError(`the branch activity of plan PR #${pull.number} does not end at its head; rerun`);
  return arrivals;
}

/** GitHub moves the commit_id of an approval with a push, so every version the owner can have read has to be the one at the head. */
async function coversHead(source, pull, approvals) {
  const arrivals = await readPlanArrivals(source, pull);
  const views = approvals.map((review) => commitsInView({ commitId: review.commit_id, submittedAt: review.submitted_at }, arrivals));
  if (views.includes(null)) return false;
  const earlier = [...new Set(views.flat())].filter((sha) => sha !== pull.head.sha);
  if (earlier.length === 0) return true;
  const files = await Promise.all([pull.head.sha, ...earlier].map((sha) => readPlanFile(source, sha)));
  return files.every(({ sha }) => sha !== null && sha === files[0].sha);
}

async function isPlanApproved(source, pull) {
  const { client, repoRef, config } = source;
  const reviews = await client.paginate(apiPath(`${REPO_PATH}/pulls/{number}/reviews`, { ...repoRef, number: pull.number }));
  const decisions = reviews.filter(({ state, user }) => DECIDING_REVIEWS.includes(state) && sameLogin(user?.login, config.accounts.owner));
  const newest = Math.max(...decisions.map((review) => readTime(review.submitted_at, pull)));
  // Decisions made at the same time cannot be ordered, so each of them has to approve.
  const deciding = decisions.filter((review) => readTime(review.submitted_at, pull) === newest);
  return deciding.length > 0 && deciding.every((review) => review.state === 'APPROVED') && coversHead(source, pull, deciding);
}

async function readPlanFile({ client, repoRef, epic }, ref) {
  const path = apiPath(`${REPO_PATH}/contents/{path}`, { ...repoRef, path: `docs/plans/${epic}.md` });
  const { status, data } = await client.request('GET', path, { okStatuses: [NOT_FOUND], query: { ref } });
  if (status === NOT_FOUND) return { sha: null, text: null };
  if (typeof data?.sha !== 'string' || data.encoding !== 'base64') throw new GitHubError(`docs/plans/${epic}.md at ${ref} could not be read; rerun`);
  return { sha: data.sha, text: Buffer.from(data.content, 'base64').toString('utf8') };
}

/** The text of the approved plan, else null with the missing step. */
async function readApprovedPlan(source, pulls) {
  const newPlan = `plan/${source.epic} PR into epic/${source.epic}`;
  if (pulls.length === 0) {
    return { text: null, next: `open a ${newPlan} that adds docs/plans/${source.epic}.md, then the owner approves it and it merges` };
  }
  const [newest] = pulls.filter((pull) => pull.merged_at).map((pull) => ({ pull, time: readTime(pull.merged_at, pull) })).sort((a, b) => b.time - a.time);
  const merged = newest?.pull;
  if (!merged) return { text: null, next: `reopen plan PR #${pulls[0].number} or open a new ${newPlan}` };
  if (!await isPlanApproved(source, merged)) return { text: null, next: `the owner approves the final head of merged plan PR #${merged.number}` };
  const [version, current] = [await readPlanFile(source, merged.head.sha), await readPlanFile(source, `epic/${source.epic}`)];
  if (version.sha !== null && version.sha === current.sha) return { text: version.text, next: null };
  return { text: null, next: `open a new ${newPlan}: the plan file there differs from approved plan PR #${merged.number}` };
}

async function openPlanStep(source, open) {
  const approve = `the owner approves the current head of plan PR #${open.number}, then merge it into epic/${source.epic}`;
  if (open.draft) return `mark plan PR #${open.number} ready, then ${approve}`;
  return await isPlanApproved(source, open) ? `merge plan PR #${open.number} into epic/${source.epic}` : approve;
}

/** Reads the owner's approval from the plan/E PRs. A failed read throws: it is never an approval or an absence.
 * @returns {Promise<EpicPlan>} */
export async function loadEpicPlan(client, repoRef, epic, { config }) {
  const source = { client, repoRef, epic, config };
  const query = { head: `${repoRef.owner}:plan/${epic}`, state: 'all' };
  const pulls = (await client.paginate(apiPath(`${REPO_PATH}/pulls`, repoRef), { query })).filter(({ head, base }) => head?.ref === `plan/${epic}`
    && base?.ref === `epic/${epic}` && sameLogin(head.repo?.full_name, `${repoRef.owner}/${repoRef.repo}`));
  const { text, next } = await readApprovedPlan(source, pulls);
  const approved = text !== null;
  const plan = { approved, openPlanPr: null, next, reviewStep: null, sequence: approved ? planSequence(text) : [] };
  const open = pulls.find((pull) => pull.state === 'open');
  if (!open) return plan;
  const reviewStep = await openPlanStep(source, open);
  if (approved && isOrderOnlyChange(text, (await readPlanFile(source, open.head.sha)).text)) return { ...plan, reviewStep };
  const reason = approved ? `plan PR #${open.number} changes more than the order of the approved plan; ` : '';
  return { ...plan, openPlanPr: open.number, next: reason + reviewStep, reviewStep };
}
