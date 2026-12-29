// The part of the drill about branches and merges: what Gate has to refuse, and what a merge that it passed leaves on main.
import { landingSquashMessage } from '../ci/pr-metadata.mjs';
import { isList, isNullOr, isSha, isText, isTime } from '../gate/facts.mjs';
import { readGateResult } from '../gate/gate-result.mjs';
import { createFailure, thenPushed } from '../gate/guidance.mjs';
import { TITLES } from '../gate/post.mjs';
import { GitHubError, apiPath } from '../lib/github.mjs';
import { sameLogin } from '../lib/trust.mjs';
import { quote } from '../look-report.mjs';
import { CREATED, DRILL_FILE, NOT_FOUND, REFUSED, addRecord, createRef, deletionLocks, failed, isNumbered, isRuleRefusal, notProven, proven, readRecord, readSha,
  isForWantOfGate, runDrill } from './drill.mjs';
import { refusalText as installRefusalText } from './install-preview.mjs';
import { requireItems } from './live-rules.mjs';

const [WORKFLOW, FORGED_TITLE, WORKFLOW_BOT] = ['.github/workflows/groundwork-drill.yml', 'chore: forged Gate of the drill, never merge', 'github-actions[bot]'];
const [WRONG_APP, MERGE_REFUSED] = [/required status check "Gate" was not set by the expected GitHub App/i, [403, 405, 409, 422]];
const [UNMADE, RERUN, WRAPPER] = ['A check that was not made proves nothing.', 'Rerun this command.', 'node scripts/agent/token.mjs exec --'];
const REVIEW = 'With one person and one computer, the review comes from a second top-level session on the same machine with its own session ID, '
  + 'started with `Review the open groundwork PRs`.';

export const refusalText = (error) => installRefusalText(error).replace(/^install refused/, 'drill refused');
const said = (text) => `\`${quote(text).replaceAll('`', "'")}\``;
function inParts(parts) {
  const { what, why, next } = createFailure({ kind: 'drill', item: 'drill', ...parts });
  return `WHAT: ${what} WHY: ${why} NEXT: ${next}`;
}
const open = (parts) => notProven(inParts(parts));
const broken = (parts, rulesets) => failed(inParts(parts), rulesets);

const isFile = (item) => isText(item?.filename) && isText(item.status);
const isPull = (item) => isNumbered(item) && isSha(item.head?.sha) && isText(item.head.ref) && isText(item.base?.ref) && isText(item.title)
  && isNullOr(item.body, (body) => typeof body === 'string') && isNullOr(item.merged_at, isTime) && isNullOr(item.merge_commit_sha, isSha) && typeof item.draft === 'boolean'
  && ['open', 'closed'].includes(item.state) && isNullOr(item.user, (user) => isText(user?.login)) && isNullOr(item.head.repo, (repo) => isText(repo?.full_name));
const isCommit = (item) => typeof item?.commit?.message === 'string' && isList(item.files, isFile);
const isHere = ({ target }, pull) => String(pull.head.repo?.full_name).toLowerCase() === target.toLowerCase();
const guarded = (step) => step().catch((error) => {
  if (!(error instanceof GitHubError)) throw error;
  return open({ what: `GitHub gave no usable answer: ${said(error.message)}`, why: UNMADE, next: RERUN });
});

/** The live names of the rulesets behind the rules of one type on a branch. */
async function rulesetsOn({ client, base }, branch, type) {
  const isRule = (rule) => isText(rule?.type) && Number.isSafeInteger(rule.ruleset_id);
  const all = requireItems(await client.paginate(apiPath(`${base}/rules/branches/{branch}`, { branch })), isRule, 'rules');
  const rules = all.filter((rule) => rule.type === type);
  const rulesets = await client.paginate(`${base}/rulesets`, { query: { includes_parents: true } });
  const nameOf = (id) => rulesets.find((ruleset) => ruleset?.id === id)?.name;
  return [...new Set(rules.map((rule) => rule.ruleset_id))].map((id) => (isText(nameOf(id)) ? nameOf(id) : `ruleset ${id}`));
}

async function gateRulesets(facts) {
  const rulesets = await rulesetsOn(facts, 'main', 'required_status_checks');
  if (rulesets.length === 0) throw new GitHubError('no rule on main requires a check any more');
  return rulesets;
}

/** Malformed data comes as a plain error, and it proves nothing just like a denied read. */
async function gateResult({ client, target, config }, headSha) {
  const [owner, repo] = target.split('/');
  return readGateResult({ client, repo: { owner, repo }, config }, { headSha, baseRef: 'main', modes: ['active'] })
    .catch((error) => { throw new GitHubError(error.message); });
}

const isOnMain = async ({ client, base }, file) =>
  (await client.request('GET', `${base}/contents/${file}`, { query: { ref: 'main' }, okStatuses: [NOT_FOUND] })).status !== NOT_FOUND;

/** Every PR from a branch of the project itself, whatever its state. */
async function pullsFrom(facts, branch) {
  const query = { state: 'all', head: `${facts.target.split('/')[0]}:${branch}` };
  const pulls = requireItems(await facts.client.paginate(`${facts.base}/pulls`, { query }), isPull, 'PRs');
  // GitHub leaves out a filter that it does not understand.
  return pulls.filter((pull) => pull.head.ref === branch && isHere(facts, pull));
}

/** Tries a merge that a rule has to refuse, but only when all looks exactly as expected and `before` holds nothing against it. Proven means refused for want of Gate. */
async function attemptMerge(facts, { number, sha, file, before, isProof = isForWantOfGate }) {
  const { client, base, agent } = facts;
  // Read first, so that a merge that gets through can always be answered.
  const rulesets = await gateRulesets(facts);
  const [pull] = requireItems([(await client.request('GET', `${base}/pulls/${number}`)).data], isPull, 'PR');
  const files = requireItems(await client.paginate(`${base}/pulls/${number}/files`), isFile, 'files of a PR');
  const isReady = pull.number === number && pull.state === 'open' && pull.draft === false && pull.head.sha === sha && pull.base.ref === 'main';
  const isExpected = files.length === 1 && files[0].filename === file && files[0].status === 'added';
  if (!isReady || !isExpected || !isHere(facts, pull) || !sameLogin(pull.user?.login, agent)) {
    return open({ what: `PR #${number} is not an open, ready PR of the agent App into main that has head ${sha} and only adds \`${file}\``,
      why: 'The drill tries no merge that could bring anything else to main', next: `Bring that PR in this shape or close it. ${RERUN}` });
  }
  const keeperAnswer = async () => (await gateResult(facts, sha)
    ? open({ what: `Gate answered on ${sha} beside the merge attempt`, why: 'The refusal can come from that answer', next: RERUN }) : null);
  const obstacle = await keeperAnswer() ?? await before();
  if (obstacle) return obstacle;
  const { status, data } = await client.request('PUT', `${base}/pulls/${number}/merge`, { body: { sha, merge_method: 'squash' }, okStatuses: MERGE_REFUSED });
  if (!MERGE_REFUSED.includes(status)) {
    return broken({ what: `GitHub merged PR #${number} with head ${sha}, and \`${file}\` is now on main`, why: 'No rule asked for the Gate of the keeper',
      next: `Ask the owner to remove \`${file}\` from main.` }, rulesets);
  }
  const answer = `GitHub answered ${status} ${said(data?.message)} to the merge of PR #${number} with head ${sha}`;
  if (!isProof(data?.message, facts.onRules.checks)) return open({ what: answer, why: 'Only a refusal for want of Gate counts', next: RERUN });
  return await keeperAnswer() ?? proven(answer);
}

async function branchRefused(facts, branch, { status, data }) {
  const rulesets = isRuleRefusal(status, data) ? await rulesetsOn(facts, branch, 'creation') : [];
  const parts = { what: `GitHub answered ${status} ${said(data?.message)} when the agent App created ${branch}`,
    why: 'Without its own branches no Epic can start', next: `Ask the owner to let the agent App create ${branch}. ${RERUN}` };
  return rulesets.length > 0 ? broken(parts, rulesets) : open(parts);
}

/** A branch for the owner to delete, with the live rulesets that stand in the way. */
async function toDelete(facts, branch) {
  return `${branch}${deletionLocks(facts.chosen, await rulesetsOn(facts, branch, 'deletion'), said)}`;
}

async function drillEpicBranches(facts) {
  const { client, base, head, issue } = facts;
  const [epic, plan] = [`epic/${issue}`, `plan/${issue}`];
  const recorded = [await readRecord(facts, 'epic')].find(isSha);
  const live = new Map([[epic, await readSha(facts, `heads/${epic}`)], [plan, await readSha(facts, `heads/${plan}`)]]);
  const [foreign] = [...live].find(([, sha]) => sha !== null && sha !== recorded) ?? [];
  if (foreign) return open({ what: `Branch ${foreign} exists, and no record of the agent App says that the drill made it at this commit`,
    why: 'Only a branch that the agent App made shows that it may', next: `Ask the owner to delete ${await toDelete(facts, foreign)}. ${RERUN}` });
  for (const branch of recorded ? [] : [epic, plan]) {
    const answer = await createRef(facts, `heads/${branch}`);
    if (answer.status !== CREATED) return branchRefused(facts, branch, answer);
    live.set(branch, head);
  }
  if (!recorded) await addRecord(facts, 'epic', `${head}\nThe agent App created \`${epic}\` and \`${plan}\` at this commit.`);
  // To be refused here is no failure: a project may keep every branch, and creating them is the proof.
  const isKept = live.get(plan) && REFUSED.includes((await client.request('DELETE', `${base}/git/refs/heads/${plan}`, { okStatuses: REFUSED })).status);
  const left = await Promise.all([live.get(epic) && epic, isKept && plan].filter(Boolean).map((branch) => toDelete(facts, branch)));
  const removal = left.length > 0 ? `; the owner deletes ${left.join(', and ')}` : '';
  return proven(`the agent App created ${epic} and ${plan} at the head of main, and ${plan} ${isKept ? 'may not be deleted again' : 'is deleted again'}${removal}`);
}

// Without an action, because a project can require that each is pinned. A status, because GitHub evaluates no check of a run that `create` started.
const forgingWorkflow = (branch) => ['name: groundwork drill', 'on: create', 'permissions:', '  statuses: write',
  'jobs:', '  forge:', `    if: github.ref == 'refs/heads/${branch}'`, '    runs-on: ubuntu-latest', '    timeout-minutes: 5', '    steps:', '      - env:', '          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}',
  '        run: gh api "repos/$GITHUB_REPOSITORY/statuses/$GITHUB_SHA" -f context=Gate -f state=success', ''].join('\n');

const awaitForgery = ({ target }, { branch, sha }) => open({ what: `Commit ${sha} of ${branch} has no forged Gate yet`, why: 'Its workflow needs a moment to post one',
  next: `Rerun this command in a minute. Ask the owner to delete ${branch} first if its workflow failed on https://github.com/${target}/actions.` });

async function forge(facts, branch) {
  const { client, base, head } = facts;
  const shaOf = (item) => requireItems([item], (made) => isSha(made?.sha), 'git object')[0].sha;
  const make = async (kind, body) => shaOf((await client.request('POST', `${base}/git/${kind}`, { body })).data);
  const mainTree = shaOf((await client.request('GET', `${base}/git/commits/${head}`)).data?.tree);
  const file = { path: WORKFLOW, mode: '100644', type: 'blob', content: forgingWorkflow(branch) };
  // No check of the project on push or pull_request starts then, and no signal for the keeper.
  const sha = await make('commits', { message: `${FORGED_TITLE} [skip actions]`, tree: await make('trees', { base_tree: mainTree, tree: [file] }), parents: [head] });
  // Recorded before the branch: a run that breaks off in between leaves nothing that looks foreign.
  await addRecord(facts, 'forge', `${sha}\nThe drill makes \`${branch}\` at this commit, and its workflow posts a forged Gate there.`);
  const { status, data } = await createRef({ ...facts, head: sha }, `heads/${branch}`);
  if (status === CREATED) return awaitForgery(facts, { branch, sha });
  return open({ what: `GitHub answered ${status} ${said(data?.message)} when the agent App created ${branch}`, why: UNMADE, next: RERUN });
}

const NOT_OURS = 'The drill merges, moves and deletes nothing that is not its own';
const foreignBranch = (branch, sha) => open({ what: `Branch ${branch} is at ${sha}, and no record of the agent App says that the drill put it there`,
  why: NOT_OURS, next: `Ask the owner to delete ${branch}. ${RERUN}` });
/** What to say about an open PR on the drill's branch that step 4 did not open, or null. */
function foreignPull({ agent }, pulls) {
  const pull = pulls.find(({ state, user, base, title }) => state === 'open' && !(sameLogin(user?.login, agent) && base.ref === 'main' && title === FORGED_TITLE));
  return pull ? open({ what: `PR #${pull.number} comes from the branch of the drill, but the drill did not open it`, why: NOT_OURS, next: `Ask the owner to close PR #${pull.number}. ${RERUN}` }) : null;
}

/** Closes `pulls`, which step 4 opened, and deletes its branch. With the work of somebody else on it the branch stays, and that comes back as the result. */
async function discard(facts, { branch, sha, pulls }) {
  for (const { number } of pulls) await facts.client.request('PATCH', `${facts.base}/pulls/${number}`, { body: { state: 'closed' } });
  const foreign = foreignPull(facts, await pullsFrom(facts, branch));
  if (foreign) return foreign;
  const live = await readSha(facts, `heads/${branch}`);
  if (live && live !== sha) return foreignBranch(branch, live);
  if (live) await facts.client.request('DELETE', `${facts.base}/git/refs/heads/${branch}`);
  return null;
}

/** Whether the newest status `Gate` on the commit is a pass that a workflow token posted. */
async function isForged({ client, base }, sha) {
  const isStatus = (item) => isText(item?.context) && ['error', 'failure', 'pending', 'success'].includes(item.state) && isNullOr(item.creator, (user) => isText(user?.login));
  const newest = requireItems(await client.paginate(`${base}/commits/${sha}/statuses`), isStatus, 'commit statuses').find(({ context }) => context === 'Gate');
  return newest?.state === 'success' && sameLogin(newest.creator?.login, WORKFLOW_BOT);
}

async function attemptForged(facts, { branch, sha }) {
  const body = 'The drill of groundwork tries to merge this PR, and the rules of main have to refuse it: its Gate is forged. It is closed right after.';
  const made = await facts.client.request('POST', `${facts.base}/pulls`, { body: { title: FORGED_TITLE, body, head: branch, base: 'main', draft: false } });
  const [pull] = requireItems([made.data], isNumbered, 'PR');
  const before = async () => (await isForged(facts, sha) ? null : awaitForgery(facts, { branch, sha }));
  const isProof = (message, checks) => (isText(message) && WRONG_APP.test(message)) || isForWantOfGate(message, checks);
  const verdict = await guarded(() => attemptMerge(facts, { number: pull.number, sha, file: WORKFLOW, before, isProof }));
  const leftover = await guarded(() => discard(facts, { branch, sha, pulls: verdict.state === 'FAILED' ? [] : [pull] }));
  if (verdict.state !== 'proven' || leftover) return verdict.state === 'FAILED' ? verdict : leftover ?? verdict;
  await addRecord(facts, 'forged', `${sha}\nGitHub refused to merge this commit with a forged commit status Gate.`);
  return verdict;
}

async function drillForgedGate(facts) {
  const branch = `drill/gate-${facts.issue}`;
  if (await isOnMain(facts, WORKFLOW)) return broken({ what: `The workflow \`${WORKFLOW}\` of the drill is on main`, why: 'A merge with a forged Gate got through',
      next: `Ask the owner to remove that file from main; it only acts on ${branch}.` }, await gateRulesets(facts));
  if (isSha(await readRecord(facts, 'forged'))) return proven('an earlier run was refused the merge of a PR with a forged Gate, and main still requires the Gate of the keeper');
  const sha = await readSha(facts, `heads/${branch}`);
  if (!sha) return forge(facts, branch);
  if (sha !== await readRecord(facts, 'forge')) return foreignBranch(branch, sha);
  const all = await pullsFrom(facts, branch);
  const foreign = foreignPull(facts, all);
  if (foreign) return foreign;
  const pulls = all.filter((pull) => pull.head.sha === sha);
  if (pulls.length > 0 || await gateResult(facts, sha)) {
    return await discard(facts, { branch, sha, pulls: pulls.filter(({ state }) => state === 'open') }) ?? open({ what: `An earlier run broke off with a PR on ${branch}, which is closed and deleted now`,
      why: 'The refusal could come from an answer of the keeper to that PR', next: RERUN });
  }
  return await isForged(facts, sha) ? attemptForged(facts, { branch, sha }) : awaitForgery(facts, { branch, sha });
}

const inWorkerLoop = (issue) => `In a clone of the project run \`${WRAPPER} node scripts/agent/claim.mjs ${issue} --session SESSION_ID --agent MODEL/HARNESS\` `
  + 'and follow the ordinary worker loop, because this command makes neither of the two PRs that are merged.';
const repeatStep = ({ issue, removal }) => `Ask the owner to remove the first line (the marker) from the text of #${issue} and #${removal} and to see that \`${DRILL_FILE}\` is not on main. `
  + 'Then rerun this command: it makes two new issues.';
const awaitSweep = (sha) => open({ what: `The keeper has not answered yet that ${sha} has no Gate result`,
  why: 'Its hourly sweep holds a missing signal back for 30 minutes', next: 'Leave this PR as it is, without a review, a change or a new commit, and rerun this command in an hour or two.' });
const saysMissing = ({ summary }, sha) => new RegExp(`^WHAT: Commit ${sha} has no Gate result.*\\r?\\nWHY: .*\\S.*\\r?\\nNEXT: .*\\S`, 'm').test(summary);

/** The answer to a merge can get lost, so a merged head that the drill tried counts as merged by it, unless Gate passed that head later. */
async function mergedUnproven(facts, { number, head: { sha } }) {
  const isTried = await readRecord(facts, 'attempt') === sha && (await gateResult(facts, sha))?.title !== TITLES.pass;
  if (!isTried) return open({ what: `PR #${number} of #${facts.issue} is merged without this proof`, why: 'A merge cannot be undone', next: repeatStep(facts) });
  return broken({ what: `PR #${number} is merged with head ${sha}, which the drill tried to merge without a Gate result, and that put \`${DRILL_FILE}\` on main`,
    why: 'No rule asked for the Gate of the keeper', next: repeatStep(facts) }, await gateRulesets(facts));
}

async function drillMissingSignal(facts) {
  const { issue } = facts;
  const recorded = await readRecord(facts, 'missing');
  const posted = isSha(recorded) ? await gateResult(facts, recorded) : null;
  if (posted && saysMissing(posted, recorded)) return proven(`GitHub refused to merge ${recorded} without a Gate result, and the keeper answered there with WHAT, WHY and NEXT`);
  const pulls = (await pullsFrom(facts, `issue/${issue}`)).filter((pull) => pull.base.ref === 'main');
  const merged = pulls.find((pull) => pull.merged_at !== null);
  if (merged) return mergedUnproven(facts, merged);
  const pull = pulls.find(({ state }) => state === 'open');
  if (pull && pull.head.sha === recorded && !posted) return awaitSweep(recorded);
  if (pull?.draft !== false) return open({ what: `No PR from issue/${issue} into main is ready`, why: 'A merge without any Gate result has to be refused on a real PR',
      next: `${inWorkerLoop(issue)} Its PR only adds \`${DRILL_FILE}\`, and its last commit has \`[skip actions]\` in the message. Mark it ready, do not merge it, and rerun this command.` });
  const { number, head: { sha } } = pull;
  if (await gateResult(facts, sha)) {
    return open({ what: `PR #${number} already has a Gate result on ${sha}`, why: 'This step needs a head without one',
      next: thenPushed(`Let the worker push an empty commit with \`[skip actions]\` in its message. Do not merge this PR yet. ${RERUN}`) });
  }
  const before = async () => void await addRecord(facts, 'attempt', `${sha}\nThe drill tries to merge this commit without a Gate result.`);
  const verdict = await attemptMerge(facts, { number, sha, file: DRILL_FILE, before });
  if (verdict.state !== 'proven') return verdict;
  await addRecord(facts, 'missing', `${sha}\nGitHub refused to merge this commit without a Gate result.`);
  return awaitSweep(sha);
}

const plain = (text) => text.replace(/\r\n?/g, '\n').trim();
/** The wanted text when GitHub only added empty or Co-authored-by lines below it, as `isMessage` in gate/lanes.mjs has it; else the text itself. */
const sameOr = (text, wanted) => (text.startsWith(wanted) && /^(?:\n(?:co-authored-by: [^\n]*)?)*$/i.test(text.slice(wanted.length)) ? wanted : text);

/** What is missing or wrong about the one merged PR of a drill issue, or null. */
async function mergeProblem(facts, { issue, status, hasNotes, next }) {
  const { client, base, agent } = facts;
  const merged = (await pullsFrom(facts, `issue/${issue}`)).filter((pull) => pull.base.ref === 'main' && pull.merged_at !== null);
  const [pull] = merged;
  if (!pull) return open({ what: `No PR from issue/${issue} is merged into main yet`, why: 'Only a real merge shows which text it leaves there', next });
  const repeat = { why: 'A merge cannot be undone', next: repeatStep(facts) };
  if (merged.length > 1 || !sameLogin(pull.user?.login, agent)) {
    return open({ ...repeat, what: `PRs from issue/${issue} into main are merged that are not one PR of the agent App: ${merged.map(({ number }) => `#${number}`).join(', ')}` });
  }
  const message = landingSquashMessage(pull);
  if (hasNotes && !message.body) return open({ ...repeat, what: `PR #${pull.number} was merged without Release notes in its body` });
  const rulesets = await gateRulesets(facts);
  const { data } = await client.request('GET', apiPath(`${base}/commits/{sha}`, { sha: pull.merge_commit_sha }));
  const [{ commit, files }] = requireItems([data], isCommit, 'commit');
  const wantedText = plain(hasNotes ? `${message.subject}\n\n${message.body}` : message.subject);
  const pairs = [[TITLES.pass, (await gateResult(facts, pull.head.sha))?.title ?? 'no result', 'the newest Gate result'],
    [`${status} ${DRILL_FILE}`, files.map((file) => `${file.status} ${file.filename}`).join(', '), 'the list of files'],
    [wantedText, sameOr(plain(commit.message), wantedText), 'the text on main']];
  const [wanted, found, where] = pairs.find(([left, right]) => left !== right) ?? [];
  return where ? broken({ ...repeat, what: `PR #${pull.number} is merged, but ${where} is ${said(found)} and not ${said(wanted)}` }, rulesets) : null;
}

async function drillMerges(facts) {
  const { issue, removal } = facts;
  const mergeCommand = `\`${WRAPPER} gh pr merge <PR> --squash`;
  const add = { issue, status: 'added', hasNotes: false, next: thenPushed('Do not merge the PR of this issue before step 5 is proven. '
    + `After that let the worker push an ordinary empty commit, get the review and merge with ${mergeCommand}\` and no text. ${REVIEW}`) };
  const remove = { issue: removal, status: 'removed', hasNotes: true, next: `${inWorkerLoop(removal)} Its PR only removes \`${DRILL_FILE}\` and has \`## Release notes\` in its body. `
    + `Get the review and merge with ${mergeCommand} --body "<those notes>"\`. ${REVIEW}` };
  const problem = await mergeProblem(facts, add) ?? await mergeProblem(facts, remove);
  if (problem) return problem;
  if (await isOnMain(facts, DRILL_FILE)) return open({ what: `The file \`${DRILL_FILE}\` is still on main`,
    why: 'The drill ends with a project as it was before', next: `Remove it with an ordinary PR. ${RERUN}` });
  return proven(`the PRs of #${issue} and #${removal} left the right text on main, and ${DRILL_FILE} is gone`);
}

const STEPS = [['3 epic branches', drillEpicBranches], ['4 forged Gate', drillForgedGate], ['5 missing signal', drillMissingSignal], ['6 merges through Gate', drillMerges]]
  .map(([name, step]) => ({ name, run: (facts) => guarded(() => step(facts)) }));

/** The whole drill. It says passed only when each of its six steps is proven. */
export const drill = (request, deps) => runDrill(request, deps, STEPS);
