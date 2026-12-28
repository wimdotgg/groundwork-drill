import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { createClient } from '../lib/github.mjs';
import { validateTaskBody } from '../lib/issue-model.mjs';
import { evaluateApprovals } from './approvals.mjs';
import { assertVoice } from './assert-voice.mjs';
import fixtures from '../ci/fixtures/gate.json' with { type: 'json' };
import { evaluateChecks } from './checks.mjs';
import { run } from './lanes.mjs';

const config = await loadConfig({ root: fileURLToPath(new URL('../../', import.meta.url)) });
const [OWN, APP, KEEPER] = ['wimdotgg/groundwork', 77, { login: `${config.apps.release}[bot]` }];
const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: OWN, GITHUB_TOKEN: 'read', GITHUB_OUTPUT: 'output', GATE_MODE: 'active',
  GATE_SWEEP_LANES: 'update, merge' };
const sha = (number) => String(number).padStart(40, '0');
const [MAIN, MERGED, UPDATED] = [sha(900), sha(800), sha(700)];
const CLOSED = /^keeper (PUT pulls\/\d+\/(merge|update-branch)|POST issues|PATCH pulls\/\d+|POST issues\/\d+\/comments|PATCH issues\/comments\/\d+)$/;
const [CURRENT, BEHIND] = [{ behind: 0 }, { behind: 2, mergeable_state: 'behind' }];
const rule = (change, checks = [{ context: 'Gate', integration_id: APP }]) => ({ type: 'required_status_checks',
  parameters: { strict_required_status_checks_policy: true, required_status_checks: checks, ...change } });
const pull = (number, { ref = `issue/${number}`, from = OWN, ...change } = {}) => ({ number, state: 'open', title: `chore: ${number}`, body: null, draft: false,
  user: { login: config.accounts.agent }, base: { ref: 'main', sha: MAIN }, head: { sha: sha(number), ref, repo: { full_name: from, owner: { login: 'wimdotgg' } } },
  created_at: `2026-01-02T00:00:0${number}Z`, changed_files: 1, auto_merge: null, mergeable: true, mergeable_state: 'clean', gate: 'passed', parents: [sha(1)], ...CURRENT, ...change });
const commit = (parents, message = 'x') => ({ author: KEEPER, parents: parents.map((parent) => ({ sha: parent })), commit: { message } });
const BOT = { login: 'dependabot[bot]' };
const trailer = (type) => `---\nupdated-dependencies:\n- dependency-name: foo\n  update-type: version-update:semver-${type}\n...`;
const ownCommit = ({ head }, message = trailer('minor'), verified = true) => ({ sha: head.sha, author: BOT, commit: { message, verification: { verified } } });
const status = (code) => () => Response.json({ message: 'no' }, { status: code });
const gives = (data) => () => Response.json(data);
const lost = () => { throw new Error('socket closed'); };

/** GitHub over HTTP, below the real client. A write changes it, `after` spoils what the write left, and a route replaces one answer. */
function gitHub(pulls, { routes = {}, after = () => {}, issues = [] } = {}) {
  const [calls, comments, commits] = [[], [], Object.fromEntries(pulls.map((each) => [each.head.sha, commit(each.parents)]))];
  const at = (id) => pulls.find((each) => [String(each.number), each.head.sha].includes(id));
  const checks = ({ gate, summary = 'text', statuses = ['completed'] }) => (gate ? statuses.map((each, id) => ({ id, status: each, name: 'Gate', app: { id: APP, slug: config.apps.release }, output: { title: gate, summary } })) : []);
  const reads = [[/^rules/, () => [rule()]], [/^pulls\?.*state=open/, () => pulls.filter(({ state }) => state === 'open')], [/^pulls\/(\d+)$/, at],
    [/^pulls\/\d+\/files/, () => [{ filename: 'docs/a.md', status: 'modified', additions: 1, deletions: 0 }]],
    [/^compare\/main\.\.\.(.+)/, (id) => ({ behind_by: at(id).behind })], [/^commits\/(\w+)\/check-runs/, (id) => ({ check_runs: checks(at(id)) })],
    [/^issues\?creator=/, () => issues], [/^issues\/(\d+)$/, (id) => issues.find(({ number }) => String(number) === id)],
    [/^pulls\/(\d+)\/commits/, (id) => at(id).commits ?? [ownCommit(at(id))]], [/^activity/, () => pulls.map((each) => ({ activity_type: 'push', actor: each.pusher ?? BOT, after: each.head.sha, timestamp: each.created_at }))],
    [/^compare/, () => ({ behind_by: 0 })], [/^commits\/(\w+)$/, (id) => commits[id] ?? commit([sha(1)])], [/^issues\/(\d+)\/comments/, (id) => comments.filter(({ number }) => number === id)], [/^actions\/runs/, () => ({ workflow_runs: [] })], [/./, () => []],
  ];
  const writes = [[/^issues$/, (_id, body) => issues[issues.push({ number: 50 + issues.length, state: 'open', user: KEEPER, ...body, type: { name: body.type } }) - 1]], [/^pulls\/(\d+)$/, (id, body) => Object.assign(at(id), body)],
  [/^pulls\/(\d+)\/merge/, (id, body) => {
    Object.assign(at(id), { state: 'closed', merged: true, merge_commit_sha: MERGED });
    commits[MERGED] = commit([MAIN], [body.commit_title, body.commit_message, 'Co-authored-by: A <a@b.c>'].filter(Boolean).join('\n\n'));
  }], [/^pulls\/(\d+)\/update-branch/, (id) => {
    commits[UPDATED] = commit([at(id).head.sha, MAIN]);
    Object.assign(at(id), { ...CURRENT, gate: null, head: { ...at(id).head, sha: UPDATED } });
  }], [/^issues\/(\d+)\/comments/, (number, body) => comments.push({ id: 5, number, user: KEEPER, ...body })], [/^issues\/comments/, (_id, body) => Object.assign(comments[0], body)]];
  const fetchImpl = async (url, { method, headers, body: text }) => {
    const name = decodeURIComponent(url.split(`/repos/${OWN}/`)[1]).replace(/([?&])per_page=100&?/, '$1').replace(/[?&]$/, '');
    const [key, body] = [`${method} ${name}`, text && JSON.parse(text)];
    calls.push({ key, body, token: headers.Authorization.slice('Bearer '.length) });
    if (routes[key]) return routes[key]();
    const [pattern, answer] = (method === 'GET' ? reads : writes).find(([each]) => each.test(name));
    const data = answer(pattern.exec(name)[1], body);
    if (method !== 'GET') after({ key, pull: pulls[0], commits, world });
    return Response.json(method === 'GET' || name === 'issues' ? data : {});
  };
  const world = { calls, comments, pulls, issues, routes, fetchImpl, wait: () => {}, writes: () => calls.filter(({ key }) => !key.startsWith('GET ')) };
  return world;
}

const STOP = /^WHAT: (?<what>.+)\nWHY: (?<why>.+)\nNEXT: (?<next>.+)\nITEM: /;
async function start(name, world, { judge = () => ({ result: 'pass' }), ...extra } = {}) {
  let [log, output] = ['', ''];
  const code = await run(name, { env: { ...env, ...extra }, stdout: (text) => { log += text; }, appendFile: async (_file, text) => { output += text; }, wait: async () => world.wait(),
    createClient: (options) => createClient({ ...options, fetchImpl: world.fetchImpl }), evaluators: { judgePull: async (_context, { live }) => judge(live) } });
  for (const { token, key } of world.writes()) assert.match(`${token} ${key}`, CLOSED);
  for (const { body } of world.comments) assertVoice({ kind: 'lane-stop', body, ...STOP.exec(body)?.groups });
  return { code, log, steps: /^steps=(.*)\n$/.exec(output)?.[1] };
}
const actOn = (world, steps, extra) => start('act', world, { STEPS: steps, KEEPER_TOKEN: 'keeper', ...extra });
/** Both jobs of one run. `between` changes GitHub after the first. */
async function sweep(world, { between = () => {}, ...extra } = {}) {
  const chosen = await start('choose', world, extra);
  between(world);
  const acted = chosen.steps ? await actOn(world, chosen.steps, extra.GATE_SWEEP_LANES && { GATE_SWEEP_LANES: extra.GATE_SWEEP_LANES }) : { code: 0, log: '' };
  return { ...chosen, code: acted.code, log: chosen.log + acted.log };
}
const written = (world) => world.writes().map(({ key }) => key);
const lineOf = (log, number) => log.split('\n').filter((line) => line.startsWith(`#${number}: `));

test('the oldest PR that could be merged is chosen, armed or not, every other one gets its reason, and only the mode `active` hands it over', async () => {
  for (const [GATE_MODE, isHandedOver] of [['shadow', false], ['active', true]]) {
    const { code, log, steps } = await start('choose', gitHub([pull(6, { draft: true }), pull(5), pull(4, { auto_merge: {} }), pull(3, { gate: null })]), { GATE_MODE });
    assert.deepEqual([code, Boolean(steps), log.includes('Nothing was written, because Gate is in mode `shadow`.')], [0, isHandedOver, !isHandedOver]);
    assert.deepEqual([3, 4, 5, 6].map((number) => lineOf(log, number)), [['#3: skipped, its `Gate` is missing'], [`#4: chosen for lane \`merge\` at ${sha(4)}`],
      ['#5: skipped, lane `merge` goes to #4 in this run'], ['#6: skipped, it is a draft']]);
  }
});

test('two PRs of the same second go by number, and one whose creation time cannot be read is skipped', async () => {
  const same = { created_at: '2026-01-02T00:00:00Z' };
  const { log } = await start('choose', gitHub([pull(5, same), pull(3, { created_at: 'soon' }), pull(4, same)]));
  assert.deepEqual([3, 4, 5].map((number) => lineOf(log, number)), [['#3: skipped, its creation time cannot be read'], [`#4: chosen for lane \`merge\` at ${sha(4)}`],
    ['#5: skipped, lane `merge` goes to #4 in this run']]);
  const behind = gitHub([pull(5, { ...BEHIND, ...same }), pull(4, { ...BEHIND, ...same })]);
  await sweep(behind);
  assert.deepEqual(written(behind), ['PUT pulls/4/update-branch']);
});

test('a merge state that GitHub has not worked out yet is read once more', async () => {
  const answers = [pull(3, { mergeable: null, mergeable_state: 'unknown' }), pull(3)];
  const { log } = await start('choose', gitHub([pull(3)], { routes: { 'GET pulls/3': () => Response.json(answers.shift()) } }));
  assert.deepEqual([answers, lineOf(log, 3)], [[], [`#3: chosen for lane \`merge\` at ${sha(3)}`]]);
});

test('a PR that a lane may not take is never chosen and gets its reason', async () => {
  const rows = [
    [{ base: { ref: 'epic/9' } }, /base is not `main`/], [{ draft: true }, /draft/], [{ from: 'stranger/groundwork' }, /another repository/],
    [{ user: BOT }, /lane `dependency` is off/], [{ user: KEEPER, ref: 'release-please--branches--main' }, /#406/],
    [{ user: KEEPER }, /no lane/], [{ user: { login: 'stranger' } }, /no lane/],
    [{ gate: null }, /`Gate` is missing/], [{ gate: 'refused' }, /`Gate` is `refused`/], [{ gate: 'waiting for project checks' }, /waiting/],
    [{ statuses: ['queued', 'completed'] }, /`Gate` passed, but an older check of it is unfinished/], [{ auto_merge: undefined }, /did not say/], [{ mergeable_state: 'blocked' }, /`blocked`/], [{ mergeable_state: 'has_hooks' }, /`has_hooks`/],
    [{ mergeable: null, mergeable_state: 'unknown' }, /`unknown`/], [{ mergeable: false, mergeable_state: 'dirty' }, /`dirty`/],
    [{ ...BEHIND, mergeable: null }, /not computed/], [{ ...BEHIND, ref: 'epic/9' }, /lane `sync` is off/],
  ];
  for (const [change, reason] of rows) {
    const world = gitHub([pull(3, change)]);
    const { log } = await start('choose', world);
    assert.deepEqual([log.includes('chosen'), lineOf(log, 3).length], [false, 1], log);
    assert.match(lineOf(log, 3)[0], reason);
  }
  for (const gate of [null, 'refused', 'waiting for project checks']) assert.equal((await start('choose', gitHub([pull(3, { gate })]))).code, 0);
  const refusal = { result: 'fail', failures: [{ what: 'No current owner approval\n::error::x' }] };
  for (const change of [CURRENT, BEHIND]) {
    const { log } = await start('choose', gitHub([pull(3, change)]), { judge: () => refusal });
    assert.match(log, /^#3: skipped, a fresh judgement gives `fail`: `No current owner approval ::error::x`$/m);
  }
});

const UNFIT = [
  [[rule(), { type: 'merge_queue' }], /merge queue/], [[], /up-to-date/], [[rule({ strict_required_status_checks_policy: false })], /up-to-date/],
  [[rule({}, [{ context: 'Check', integration_id: APP }])], /`Gate` from an App/], [[rule({}, [{ context: 'Gate' }])], /`Gate` from an App/],
  [[rule({}, [{ context: 'Gate', integration_id: 1 }])], /another App/],
];
test('a lane that is not named, an unset mode and rules that do not fit choose no PR', async () => {
  for (const [extra, isOn] of [[{ GATE_SWEEP_LANES: undefined }, false], [{ GATE_SWEEP_LANES: '' }, false], [{ GATE_SWEEP_LANES: 'Merge,synch, dependencies' }, false],
    [{ GATE_SWEEP_LANES: 'update, merge' }, true], [{ GATE_MODE: undefined }, false], [{ GATE_MODE: '' }, false]]) {
    const world = gitHub([pull(3)]);
    const { code, log } = await start('choose', world, extra);
    assert.deepEqual([code, world.calls.length > 0, log.includes('chosen')], [0, isOn, isOn]);
  }
  for (const [rules, reason] of UNFIT) {
    const { log } = await start('choose', gitHub([pull(3)], { routes: { 'GET rules/branches/main': gives(rules) } }));
    assert.match(log, reason);
    assert.ok(!log.includes('chosen'));
  }
  await assert.rejects(start('merge', gitHub([])), /one of choose/);
});

const everyRead = (keys, check) => Promise.all([status(500), status(404), gives({}), lost].flatMap((answer) => [...keys].map((key) => check(key, answer))));
test('a read that fails, is missing or says nothing never ends in a choice', async () => {
  for (const change of [CURRENT, BEHIND]) {
    const good = gitHub([pull(3, change)]);
    assert.match((await start('choose', good)).log, /chosen/);
    assert.ok(good.calls.length >= 7);
    await everyRead(new Set(good.calls.map(({ key }) => key)), async (key, answer) => {
      const { log } = await start('choose', gitHub([pull(3, change)], { routes: { [key]: answer } })).catch((error) => ({ log: error.message }));
      assert.doesNotMatch(log, /chosen/, key);
    });
  }
});

test('AC1: the oldest current PR, here an armed one that changes a workflow, is merged with its title and an empty message, also beside a red check that does not decide, and co-author lines may follow or not', async () => {
  for (const [state, after] of [['clean', undefined], ['unstable', ({ commits }) => { commits[MERGED].commit.message = 'chore: 3 (#3)'; }]]) {
    const world = gitHub([pull(4), pull(3, { mergeable_state: state, auto_merge: {}, body: '## Release notes\n- Added a board.' })], { after, routes: { 'GET pulls/3/files': gives([{ filename: '.github/workflows/ci.yml', status: 'modified', additions: 1, deletions: 0 }]) } });
    const { code, log } = await sweep(world);
    assert.deepEqual([code, world.writes().map(({ key, body }) => [key, body])], [0, [['PUT pulls/3/merge', { sha: sha(3), merge_method: 'squash', commit_title: 'chore: 3 (#3)', commit_message: '' }]]]);
    assert.equal(lineOf(log, 3).at(-1), `#3: merged as ${MERGED}`);
  }
});

test('AC5: beside a merge state of `unstable` a red, missing or unfinished project check of `checks.required` still refuses the merge', async () => {
  const green = { ...fixtures.run, workflowId: 1, runNumber: 1, runId: 1, runConclusion: 'success' };
  for (const [runs, line] of [[[green], /^#3: chosen .*, beside a check that does not decide and is not green$/m], [[{ ...green, conclusion: 'failure' }], /`fail`.*failure/],
    [[], /`fail`.*has no run/], [[{ ...green, status: 'in_progress', conclusion: null }], /skipped, .* is not completed/]]) {
    const { conclusion: result, failures } = evaluateChecks({ ...fixtures, runs, config: { checks: { required: ['test'] } }, baseChangedAt: null });
    assert.match((await start('choose', gitHub([pull(3, { mergeable_state: 'unstable' })]), { judge: () => ({ result, failures }) })).log, line);
  }
});

test('#590 AC7: the lane merges a landing with exactly its release notes, and a merge that says anything else ends red', async () => {
  const [notes, text] = ['- Added a board.\n- Fixed a lane.', 'Epic: #9\n\n## Release notes\n- Added a board.\n- Fixed a lane.\n\n## State\nx'];
  const spoil = (change) => ({ commits }) => { commits[MERGED].commit.message = change(commits[MERGED].commit.message); };
  // The keeper asks for no issue type, so an Epic and a stage landing differ in nothing but their number.
  for (const [ref, body, expected] of [['epic/9', text, notes], ['epic/8', text, notes], ['epic/9', 'Epic: #9', ''], ['epic/9', null, ''], ['issue/3', text, '']]) {
    for (const [after, code] of [[undefined, 0], [spoil((old) => old.split('\n\nCo-')[0]), 0], [spoil((old) => `${old}\n- More.`), 1], [spoil((old) => old.replace(/Added|chore/, 'x')), 1]]) {
      const world = gitHub([pull(3, { ref, body })], { after });
      const { code: found } = await sweep(world);
      const [{ key, body: request }, comment] = world.writes();
      assert.deepEqual([found, key, request.commit_title, request.commit_message, Boolean(comment)], [code, 'PUT pulls/3/merge', 'chore: 3 (#3)', expected, code === 1]);
    }
  }
});

test('AC8: act writes nothing once the mode, the lane or the rules do not fit any more', async () => {
  const { steps } = await start('choose', gitHub([pull(3)]));
  for (const extra of [{ GATE_MODE: undefined }, { GATE_MODE: 'shadow' }, { GATE_SWEEP_LANES: '' }, { GATE_SWEEP_LANES: 'update' }]) {
    const world = gitHub([pull(3)]);
    assert.deepEqual([(await actOn(world, steps, extra)).code, written(world)], [0, []]);
  }
  for (const [rules, reason] of UNFIT) {
    const world = gitHub([pull(3)], { routes: { 'GET rules/branches/main': gives(rules) } });
    const { code, log } = await actOn(world, steps);
    assert.deepEqual([code, written(world)], [0, []]);
    assert.match(log, reason);
  }
});

test('a PR that changed after it was judged gets no write, and neither does the update behind a merge', async () => {
  const change = (fields) => ({ pulls: [first] }) => Object.assign(first, fields);
  const { head } = pull(3);
  for (const between of [{ head: { ...head, sha: sha(33) } }, { head: { ...head, ref: 'issue/33' } }, { title: 'x' }, { body: 'x' }, { draft: true }, { state: 'closed' }, { base: { ref: 'epic/9' } }, { auto_merge: {} },
    { gate: 'refused' }, { summary: 'x' }, { behind: 1 }, { mergeable_state: 'dirty' }].map(change)) {
    const world = gitHub([pull(3), pull(4, BEHIND)]);
    const { code, log } = await sweep(world, { between: ({ pulls, commits }) => between({ pulls, commits }) });
    assert.deepEqual([code, written(world), lineOf(log, 3).length, lineOf(log, 4).at(-1)], [0, [], 2, '#4: skipped, the merge before it did not happen']);
  }
});

for (const [write, change] of [['a merge', CURRENT], ['an update', BEHIND]]) test(`a read of act before ${write} that fails, is missing or says nothing ends without a write`, async () => {
  const good = gitHub([pull(3, change)]);
  const { steps } = await start('choose', good);
  good.calls.length = 0;
  await actOn(good, steps);
  const before = new Set(good.calls.slice(0, good.calls.findIndex(({ key }) => key.startsWith('PUT'))).map(({ key }) => key));
  assert.ok(before.size >= 10);
  await everyRead(before, async (key, answer) => {
    const world = gitHub([pull(3, change)], { routes: { [key]: answer } });
    const { code, log } = await actOn(world, steps);
    assert.deepEqual([code, written(world), lineOf(log, 3).length], [0, [], 1], `act, ${key}`);
  });
});

test('AC1, AC5: a write that is refused, lost or read back wrong ends red with one comment, and the next run writes nothing', async () => {
  const [merge, update] = ['PUT pulls/3/merge', 'PUT pulls/3/update-branch'];
  const spoil = (id, change) => ({ after: ({ commits }) => Object.assign(commits[id], change(commits[id])) });
  const onPull = (change) => ({ after: ({ pull: first }) => Object.assign(first, change) });
  const message = (change) => spoil(MERGED, (old) => ({ commit: { message: change(old.commit.message) } }));
  const answers = [status(405), status(409), status(502), lost];
  const rows = [
    ...answers.map((answer) => [CURRENT, merge, { routes: { [merge]: answer } }]), [CURRENT, merge, { after: lost }],
    [CURRENT, merge, onPull({ merged: false, state: 'open' })], [CURRENT, merge, message((old) => `${old}\n\nCloses #1`)],
    [CURRENT, merge, message((old) => `x${old}`)], [CURRENT, merge, message((old) => old.replace('\n\n', ' '))], [CURRENT, merge, spoil(MERGED, () => commit([MAIN, sha(3)], 'chore: 3 (#3)'))],
    [CURRENT, merge, { routes: { [`GET commits/${MERGED}`]: lost } }],
    [CURRENT, merge, { routes: { [`GET compare/${MERGED}...main`]: gives({ behind_by: 1 }) } }],
    ...answers.map((answer) => [BEHIND, update, { routes: { [update]: answer } }]), [BEHIND, update, { after: lost }],
    [BEHIND, update, onPull({ head: pull(3).head })], [BEHIND, update, onPull({ state: 'closed' })],
    [BEHIND, update, { routes: { [`GET compare/${MAIN}...main`]: gives({ behind_by: 1 }) } }],
    ...[[sha(3)], [MAIN, sha(3)], [sha(3), MAIN, MAIN]].map((parents) => [BEHIND, update, spoil(UPDATED, () => commit(parents))]),
  ];
  for (const [change, key, options] of rows) {
    const world = gitHub([pull(3, change), pull(4, BEHIND)], options);
    const { code, log } = await sweep(world);
    assert.deepEqual([code, written(world)], [1, [key, 'POST issues/3/comments']], log);
    assert.ok(world.comments[0].body.includes(`at commit ${world.pulls[0].head.sha}: the ${change === CURRENT ? 'merge' : 'update'} failed: \``), world.comments[0].body);
    assert.ok(world.comments[0].body.includes(`\nNEXT: Have a session repair it: \`say: continue #3\`.\nITEM: https://github.com/${OWN}/pull/3\n`));
    Object.assign(world.pulls[0], { gate: 'passed' });
    await sweep(world, { GATE_SWEEP_LANES: change === CURRENT ? 'merge' : 'update', judge: ({ number }) => ({ result: number === 3 ? 'pass' : 'fail' }) });
    assert.equal(world.writes().length, 2);
  }
  const silent = gitHub([pull(3)], { routes: { [merge]: lost, 'POST issues/3/comments': status(403) } });
  assert.deepEqual([(await sweep(silent)).code, written(silent)], [1, [merge, 'POST issues/3/comments']]);
});

test('a PR that GitHub merged into another base is named with both bases, and nothing else is written', async () => {
  // As if the base had changed between the last read of act and the merge, which the request cannot prevent.
  const world = gitHub([pull(3), pull(4, BEHIND)], { after: ({ pull: first }) => Object.assign(first, { base: { ref: 'epic/9' } }) });
  const { code, log } = await sweep(world);
  assert.deepEqual([code, written(world), lineOf(log, 3).at(-1)], [1, ['PUT pulls/3/merge', 'POST issues/3/comments'], '#3: stopped, the PR was merged into `epic/9`, not into `main`']);
  assert.ok(world.comments[0].body.startsWith(`WHAT: The sweep stopped at commit ${sha(3)}: the PR was merged into \`epic/9\`, not into \`main\`.\n`), world.comments[0].body);
});

test('a refused write is a skip when its PR has moved on, and a stop when it has not or cannot be read', async () => {
  const [merge, update, comment] = ['PUT pulls/3/merge', 'PUT pulls/3/update-branch', 'POST issues/3/comments'];
  const becomes = (change) => ({ pulls: [first] }) => Object.assign(first, change);
  const unread = (key) => ({ routes }) => Object.assign(routes, { [key]: status(500) });
  const [head, gone] = [{ ...pull(3).head, sha: sha(33) }, { state: 'closed', merged: true }];
  const refuse = async ([change, key, move, code = 409]) => {
    const world = gitHub([pull(3, change), pull(4, BEHIND)], { routes: { [key]: () => {
      move(world);
      return status(code)();
    } } });
    return { world, key, ...await sweep(world) };
  };
  for (const [reason, ...row] of [[/`main` moved before the merge/, CURRENT, merge, becomes(BEHIND)], [/`main` moved before the merge/, CURRENT, merge, becomes(BEHIND), 405],
    [/GitHub merged it first/, CURRENT, merge, becomes(gone)], [/GitHub merged it first/, CURRENT, merge, becomes(gone), 405], [/its head changed before the update/, BEHIND, update, becomes({ head })]]) {
    const { world, key, code, log } = await refuse(row);
    assert.deepEqual([code, written(world)], [0, [key]]);
    assert.match(lineOf(log, 3).at(-1), reason);
    delete world.routes[key];
    await sweep(world);
    assert.deepEqual(written(world), [key, world.pulls[0].merged ? 'PUT pulls/4/update-branch' : update]);
  }
  for (const [text, ...row] of [['409 no', CURRENT, merge, becomes({ ...BEHIND, state: 'closed' })], ['409 no', CURRENT, merge, becomes({ ...BEHIND, head })], ['409 no', CURRENT, merge, becomes({ ...gone, head })], ['409 no', CURRENT, merge, becomes({ ...gone, base: { ref: 'epic/9' } })],
    ['could not be read again', CURRENT, merge, unread('GET pulls/3')], ['could not be read again', CURRENT, merge, unread(`GET compare/main...${sha(3)}`)],
    ...[401, 403, 404, 422, 502].map((code) => [`${code} no`, CURRENT, merge, becomes(BEHIND), code]),
    ['409 no', BEHIND, update, becomes({ state: 'closed' })], ['could not be read again', BEHIND, update, unread('GET pulls/3')]]) {
    const { world, key, code } = await refuse(row);
    assert.deepEqual([code, written(world)], [1, [key, comment]]);
    for (const part of [`at commit ${sha(3)}: `, text]) assert.ok(world.comments[0].body.includes(part), world.comments[0].body);
  }
});

test('AC5: a stopped PR is left alone at its head, and judged and merged as usual once a person pushes a new one', async () => {
  const world = gitHub([pull(3)], { routes: { 'PUT pulls/3/merge': status(409) } });
  await sweep(world);
  delete world.routes['PUT pulls/3/merge'];
  assert.match((await sweep(world)).log, /^#3: skipped, the keeper stopped at this head/m);
  world.pulls[0].head = { ...world.pulls[0].head, sha: sha(33) };
  assert.equal((await sweep(world)).code, 0);
  assert.deepEqual(world.writes().map(({ key, body }) => [key, body.sha]), [['PUT pulls/3/merge', sha(3)], ['POST issues/3/comments', undefined], ['PUT pulls/3/merge', sha(33)]]);
});

test('malformed steps and a missing keeper token end act before any request', async () => {
  const { steps } = await start('choose', gitHub([pull(3)]));
  const [step] = JSON.parse(steps);
  for (const bad of [[], {}, [null], [step, step], [{ ...step, lane: 'sync' }], [{ ...step, sync: {} }], [{ ...step, number: 0 }], [{ ...step, number: '3' }], [{ ...step, headSha: 'main' }],
    [{ ...step, digest: undefined }], [{ ...step, force: true }]].map((value) => JSON.stringify(value)).concat('', 'x', undefined)) {
    const world = gitHub([pull(3)]);
    await assert.rejects(actOn(world, bad), /malformed|JSON/);
    assert.deepEqual(world.calls, []);
  }
  const world = gitHub([pull(3)]);
  await assert.rejects(actOn(world, steps, { KEEPER_TOKEN: undefined }), /token is empty/);
  assert.deepEqual(world.calls, []);
});

test('AC1, AC7: the oldest current PR is merged, then the oldest one behind, here one that changes a workflow, is updated, and every PR gets a line', async () => {
  const world = gitHub([pull(6, BEHIND), pull(5, BEHIND), pull(4), pull(3)], { routes: { 'GET pulls/5/files': gives([{ filename: '.github/workflows/ci.yml', status: 'modified', additions: 1, deletions: 0 }]) } });
  const { code, log, steps } = await sweep(world);
  assert.deepEqual([code, JSON.parse(steps).map(({ lane, number, headSha }) => [lane, number, headSha])], [0, [['merge', 3, sha(3)], ['update', 5, sha(5)]]]);
  assert.deepEqual(world.writes().map(({ key, body }) => [key, body]), [
    ['PUT pulls/3/merge', { sha: sha(3), merge_method: 'squash', commit_title: 'chore: 3 (#3)', commit_message: '' }], ['PUT pulls/5/update-branch', { expected_head_sha: sha(5) }]]);
  assert.deepEqual([3, 4, 5, 6].map((number) => lineOf(log, number).at(-1)), [`#3: merged as ${MERGED}`, '#4: skipped, lane `merge` goes to #3 in this run',
    `#5: updated to ${UPDATED}, which waits for its own Gate`, '#6: skipped, lane `update` goes to #5 in this run']);
});

test('AC8: with one lane named the other writes nothing', async () => {
  for (const [GATE_SWEEP_LANES, expected] of [['merge', 'PUT pulls/3/merge'], [' update,sync', 'PUT pulls/4/update-branch']]) {
    const world = gitHub([pull(3), pull(4, BEHIND)]);
    await sweep(world, { GATE_SWEEP_LANES });
    assert.deepEqual(written(world), [expected]);
  }
});

test('AC2: one PR at a time: a keeper update that is still open holds back every other update', async () => {
  const [parents, prUrl] = [[sha(1), MAIN], 'https://github.com/o/r/pull/4'];
  const { failures: [{ what }] } = evaluateApprovals({ needed: [{ kind: 'protected', item: 'AGENTS.md' }], prUrl, headSha: sha(4), reviews: [],
    owner: 'o', agent: 'a', pr: { author: 'a' }, baseChangedAt: null });
  const refused = (...whats) => ({ parents, gate: 'refused', summary: whats.map((each) => `WHAT: ${each}`).join('\n') });
  const byPerson = { [`GET commits/${sha(4)}`]: gives({ ...commit(parents), author: { login: config.accounts.agent } }) };
  const blocked = { parents, mergeable_state: 'blocked' };
  for (const [change, expected, routes] of [[{ parents, gate: null }, []], [{ parents, gate: 'waiting for project checks' }, []], [refused(what), []],
    [blocked, []], [blocked, ['PUT pulls/3/update-branch'], byPerson], [{ parents, draft: true }, ['PUT pulls/3/update-branch']], [{ parents, base: { ref: 'epic/9' } }, ['PUT pulls/3/update-branch']],
    [{ parents, from: 'stranger/groundwork' }, ['PUT pulls/3/update-branch']], [{ parents, user: { login: 'stranger' } }, ['PUT pulls/3/update-branch']],
    [{ parents, user: { login: 'dependabot[bot]' } }, ['PUT pulls/3/update-branch']],
    [{ parents, ref: 'epic/9' }, ['PUT pulls/4/merge', 'PUT pulls/3/update-branch']], [{ ...blocked, ref: 'sync/9' }, ['PUT pulls/3/update-branch']],
    [refused(what, 'A check failed'), ['PUT pulls/3/update-branch']],
    [{ gate: null }, ['PUT pulls/3/update-branch']], [{ parents }, ['PUT pulls/4/merge', 'PUT pulls/3/update-branch']], [{ parents, ...BEHIND }, ['PUT pulls/4/update-branch']]]) {
    const world = gitHub([pull(3, BEHIND), pull(4, change)], { routes });
    await sweep(world);
    assert.deepEqual(written(world), expected);
  }
});

test('AC2: a PR that was just updated holds the lane, also for a choice made before, while the list shows its old head and its Gate has no result', async () => {
  const world = gitHub([pull(3, BEHIND), pull(4, BEHIND)]);
  const old = world.pulls.map((each) => ({ ...each }));
  // The other group of the sweep chose #4 before the first one acted, at a time when a judgement refused #3.
  const { steps } = await start('choose', world, { judge: ({ number }) => ({ result: number === 4 ? 'pass' : 'fail' }) });
  await sweep(world);
  const { code, log } = await actOn(world, steps);
  assert.deepEqual([code, written(world), lineOf(log, 4)], [0, ['PUT pulls/3/update-branch'], ['#4: skipped, one PR at a time: the keeper updated #3, which has not merged']]);
  await sweep(world);
  world.routes['GET pulls?state=open'] = gives(old);
  assert.match((await sweep(world)).log, /^#4: skipped, one PR at a time: the keeper updated #3/m);
  assert.deepEqual(written(world), ['PUT pulls/3/update-branch']);
});

test('AC2: two updates are open only when a person takes the first out and back, and then no third one follows', async () => {
  const world = gitHub([pull(3, BEHIND), pull(4, BEHIND), pull(5, BEHIND)]);
  for (const draft of [false, true, false]) {
    world.pulls[0].draft = draft;
    await sweep(world);
  }
  assert.deepEqual(written(world), ['PUT pulls/3/update-branch', 'PUT pulls/4/update-branch']);
});

test('AC2, AC5: a keeper update that is stopped at its head holds back no other update, and an unread comment holds back all', async () => {
  const parents = [sha(1), MAIN];
  const world = gitHub([pull(3, { ...BEHIND, parents, mergeable: false }), pull(4, BEHIND)]);
  await sweep(world);
  assert.deepEqual(written(world), ['POST issues/3/comments']);
  await sweep(world);
  assert.deepEqual(written(world), ['POST issues/3/comments', 'PUT pulls/4/update-branch']);
  const unread = gitHub([pull(3, BEHIND), pull(4, { parents, gate: null })], { routes: { 'GET issues/4/comments': status(500) } });
  assert.match(lineOf((await sweep(unread)).log, 3).join(), /^#3: skipped, a read failed: /);
  assert.deepEqual(written(unread), []);
});

test('an update that shows late is waited for, but not longer than twelve looks', async () => {
  for (const [looks, code] of [[5, 0], [12, 0], [13, 1]]) {
    const world = gitHub([pull(3, BEHIND)], { after: ({ pull: first }) => {
      const { head } = first;
      let left = looks;
      first.head = pull(3).head;
      world.wait = () => {
        left -= 1;
        if (left === 0) first.head = head;
      };
    } });
    assert.equal((await sweep(world)).code, code);
    assert.equal(world.comments.length, code);
  }
});

test('AC5: a conflict gives one comment that is edited in place for a new head, and no update', async () => {
  const world = gitHub([pull(3, { ...BEHIND, mergeable: false })]);
  assert.equal((await sweep(world)).code, 0);
  assert.match(world.comments[0].body, new RegExp(`^WHAT: The sweep stopped at commit ${sha(3)}: it conflicts with \`main\`\\.\nWHY: .+\nNEXT: Have a session repair it: \`say: continue #3\`\\.\n`));
  assert.match((await sweep(world)).log, /#3: skipped, the keeper stopped at this head/);
  world.pulls[0].head = { ...world.pulls[0].head, sha: MAIN };
  await sweep(world);
  assert.deepEqual([written(world), world.comments.length, world.comments[0].body.includes(MAIN)], [['POST issues/3/comments', 'PATCH issues/comments/5'], 1, true]);
});

const LANE = { GATE_SWEEP_LANES: 'dependency' };
const update = (number, change) => pull(number, { ref: `dependabot/npm/${number}`, title: 'build: bump foo from 1.0.0 to 1.1.0', body: 'Bumps foo.', user: BOT, ...change });
const chore = (number, change) => ({ number, state: 'open', user: KEEPER, type: { name: 'Chore' }, body: `PR #${number - 47}.\n\n<!-- groundwork:dependency-pr-${number - 47} -->\n`, ...change });
const LINKED = { body: 'Closes #50\n\nBumps foo.' };
const [CREATE, LINK] = ['POST issues', 'PATCH pulls/3'];

test('#405 AC1, AC5: an update without an issue gets one and its link, before its Gate passes and once only', async () => {
  const world = gitHub([update(3, { gate: 'refused', summary: 'WHAT: x' }), update(4, { gate: null })]);
  const chosen = await start('choose', world, LANE);
  assert.deepEqual(written(world), []);
  // Two runs that chose the same step: the second finds the PR changed.
  assert.deepEqual([(await actOn(world, chosen.steps, LANE)).code, (await actOn(world, chosen.steps, LANE)).code, written(world)], [0, 0, [CREATE, LINK]]);
  assert.deepEqual(world.writes()[1].body, { body: 'Closes #50\n\nBumps foo.' });
  for (let runs = 0; runs < 2; runs += 1) await sweep(world, LANE);
  assert.deepEqual(written(world), [CREATE, LINK, CREATE, 'PATCH pulls/4']);
});

test('#405 AC1: the issue is a valid standalone Chore, names PR, class and path, and holds no text of the PR', async () => {
  for (const [message, type] of [[trailer('minor'), 'minor'], [trailer('major'), 'major'], ['Closes #7', 'major']]) {
    const world = gitHub([update(3, { title: 'build: bump SECRET', body: 'SECRET', commits: [ownCommit(pull(3), message)] })]);
    await sweep(world, LANE);
    const [{ body: { title, body, type: kind, labels } }] = world.writes();
    assert.deepEqual([title, kind, labels, validateTaskBody({ type: 'Chore', body, ancestors: [] }).errors], ['build(deps): take the update of PR #3', 'Chore', ['size:S'], []]);
    assert.ok(body.includes(`opened: \`${type}\``) && !/SECRET|#7/.test(body), body);
    assert.match(body, /second agent reviews[^]*owner approves[^]*major update/);
  }
});

test('#405 AC5: a lost or refused write ends red without a comment, and the next run goes on without a second issue', async () => {
  for (const [key, spoil] of [[CREATE, true], [CREATE, false], [LINK, true], [LINK, false]]) {
    const world = gitHub([update(3)], spoil ? { after: ({ key: done }) => { if (done === key && !world.isLost) { world.isLost = true; lost(); } } } : { routes: { [key]: status(403) } });
    const { code, log } = await sweep(world, LANE);
    assert.equal(code, 1);
    assert.match(lineOf(log, 3).at(-1), /not linked to its issue/);
    delete world.routes[key];
    await sweep(world, LANE);
    assert.deepEqual([world.comments, world.issues.length, world.pulls[0].body], [[], 1, LINKED.body]);
  }
});

test('#405: the link stands above text that would hide it, within the length GitHub takes', async () => {
  for (const body of [null, '<!-- open', '```\ncode', 'x'.repeat(65535)]) {
    const world = gitHub([update(3, { body })]);
    assert.equal((await sweep(world, LANE)).code, 0);
    assert.equal(world.pulls[0].body, `Closes #50\n\n${body ?? ''}`.slice(0, 65535));
  }
});

test('#405 AC1: strangers, forged commits and wrong or closed issues get no write and their reason', async () => {
  const other = { login: 'renovate[bot]' };
  for (const [change, reason, issues = []] of [
    [{ user: other }, /no lane takes its kind or author/], [{ from: 'stranger/groundwork' }, /another repository/], [{ base: { ref: 'epic/9' } }, /base is not/],
    [{ commits: [ownCommit(pull(3), trailer('minor'), false)] }, /not every commit is proven/], [{ pusher: other }, /not every commit is proven/],
    // An issue from before the foreign commit links nothing either.
    [{ commits: [ownCommit(pull(3), trailer('minor'), false)] }, /not every commit is proven/, [chore(50)]], [{ pusher: other }, /not every commit is proven/, [chore(50)]],
    [{}, /issue #50 is closed/, [chore(50, { state: 'closed' })]], [LINKED, /issue #50 is closed/, [chore(50, { state: 'closed' })]],
    [LINKED, /no Chore issue of a trusted author/, [chore(50, { user: other })]], [LINKED, /no Chore issue/, [chore(50, { type: null })]], [LINKED, /no Chore issue/, [chore(50, { pull_request: {} })]], [LINKED, /that names PR #3/, [chore(50, { body: 'PR #31' })]],
    [{ body: 'Closes #50, closes #51' }, /exactly one issue/], [{ body: 'Closes other/groundwork#50' }, /exactly one issue/], [LINKED, /a read failed/]]) {
    const world = gitHub([update(3, change)], { issues });
    const { code, log } = await sweep(world, LANE);
    assert.deepEqual([code, written(world)], [0, []], String(reason));
    assert.match(lineOf(log, 3)[0], reason);
  }
  // A stranger's issue with the marker is not taken for the keeper's.
  const world = gitHub([update(3)], { issues: [chore(50, { user: other })] });
  await sweep(world, LANE);
  assert.deepEqual(written(world), [CREATE, LINK]);
});

test('#405 AC3: a linked update is merged or updated by the keeper, and whatever is missing is named', async () => {
  const issues = [chore(50)];
  for (const [change, expected, reason, extra, routes] of [[CURRENT, ['PUT pulls/3/merge'], /merged as/], [BEHIND, ['PUT pulls/3/update-branch'], /updated to/],
    [{ gate: 'refused', summary: 'WHAT: No review counts\nWHY: x\nWHAT: Check `scripts` failed' }, [], /`refused`, `WHAT: No review counts`, `WHAT: Check 'scripts' failed`/],
    [{ gate: null }, [], /`Gate` is missing/], [{ auto_merge: {} }, ['PUT pulls/3/merge'], /merged as/], [{}, ['PUT pulls/3/merge'], /merged as/, {}, { 'GET pulls/3/files': gives([{ filename: '.github/workflows/ci.yml', status: 'modified', additions: 1, deletions: 0 }]) }],
    [{}, [], /fresh judgement.*No review/, { judge: () => ({ result: 'fail', failures: [{ what: 'No review' }] }) }],
    [{ ...BEHIND, mergeable: false }, ['POST issues/3/comments'], /stopped, it conflicts with `main`/]]) {
    const world = gitHub([update(3, { ...LINKED, ...change })], { issues, routes });
    const { log } = await sweep(world, { ...LANE, ...extra });
    assert.deepEqual(written(world), expected);
    assert.match(lineOf(log, 3).at(-1), reason);
    for (const { body } of world.comments) assert.ok(body.includes('\nWHY: Dependabot rebuilds a branch that only it wrote to, and a commit by a session would end that.\n'
      + 'NEXT: Wait for Dependabot to rebuild the branch. If anyone else wrote to it, ask the owner to comment `@dependabot recreate`.\nITEM: '), body);
  }
});

test('#405 AC7: only `dependency` acts on an update, and it takes no other PR', async () => {
  const pulls = () => [update(3), update(4, { body: 'Closes #51' }), update(5, { ...BEHIND, body: 'Closes #52' }), pull(6), pull(7, BEHIND)];
  for (const [GATE_SWEEP_LANES, expected] of [[undefined, []], ['', []], ['dependencies', []], ['merge, update', ['PUT pulls/6/merge', 'PUT pulls/7/update-branch']],
    ['dependency', ['PUT pulls/4/merge', 'PUT pulls/5/update-branch', CREATE, LINK]]]) {
    const world = gitHub(pulls(), { issues: [chore(51), chore(52)] });
    await sweep(world, { GATE_SWEEP_LANES });
    assert.deepEqual(written(world), expected);
  }
});
