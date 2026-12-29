import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { createClient } from '../lib/github.mjs';
import { findClosingRefs } from '../lib/markdown.mjs';
import { assertVoice } from './assert-voice.mjs';
import { judgePull } from './judge.mjs';
import { run } from './lanes.mjs';

const config = await loadConfig({ root: fileURLToPath(new URL('../../', import.meta.url)) });
const [OWN, APP, KEEPER, AGENT] = ['wimdotgg/groundwork', 77, { login: `${config.apps.release}[bot]` }, { login: config.accounts.agent }];
const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: OWN, GITHUB_TOKEN: 'read', GITHUB_OUTPUT: 'output', GATE_MODE: 'active', GATE_SWEEP_LANES: 'sync' };
const sha = (number) => String(number).padStart(40, '0');
const [ROOT, MAIN_BEFORE, MAIN, EPIC_BEFORE, EPIC, SYNC] = [1, 2, 3, 11, 12, 21].map(sha);
const [FRESH, MERGED, UPDATED] = [31, 41, 51].map(sha);
const [CREATE, MAKE, OPEN, MERGE, CLOSE, DELETE, COMMENT] = ['POST git/refs', 'POST merges', 'POST pulls', 'PUT pulls/7/merge', 'PATCH pulls/7',
  'DELETE git/refs/heads/sync/9', 'POST issues/3/comments'];
const commit = (parents, author = KEEPER) => ({ author, parents: parents.map((parent) => ({ sha: parent })), commit: { message: 'x' } });
const pull = (number, [ref, head, base], change) => ({ number, state: 'open', title: `chore: ${number}`, body: null, draft: false, user: AGENT, base: { ref: base },
  head: { sha: head, ref, repo: { full_name: OWN, owner: { login: 'wimdotgg' } } }, created_at: `2026-01-02T00:00:0${number}Z`, changed_files: 1,
  auto_merge: null, mergeable: true, mergeable_state: 'clean', gate: 'passed', ...change });
const landing = (change) => pull(3, ['epic/9', EPIC, 'main'], { mergeable_state: 'behind', ...change });
const syncPull = (change) => pull(7, ['sync/9', SYNC, 'epic/9'], { user: KEEPER, ...change });
const syncHead = (change) => ({ head: { ...syncPull().head, ...change } });
const status = (code) => () => Response.json({ message: 'no' }, { status: code });
const gives = (data) => () => Response.json(data);
const lost = () => { throw new Error('socket closed'); };

/** GitHub over HTTP, below the real client, with real parents. `answer` replaces an answer and `after` spoils what a write left. */
function gitHub({ sync = null, made = commit([EPIC, MAIN]), pulls = [], first = landing(), answer = () => {}, after = () => {} } = {}) {
  const refs = { main: MAIN, 'epic/9': first.head.sha, ...(sync && { 'sync/9': sync }) };
  const commits = { [ROOT]: commit([]), [MAIN_BEFORE]: commit([ROOT]), [MAIN]: commit([MAIN_BEFORE]), [EPIC_BEFORE]: commit([ROOT]), [EPIC]: commit([EPIC_BEFORE]), [SYNC]: made };
  const world = { refs, commits, pulls: [first, ...pulls], comments: [], calls: [], answer, after };
  const at = (id) => world.pulls.find((each) => [String(each.number), each.head.sha].includes(id));
  const reaches = (from, to) => from === to || commits[from].parents.some((parent) => reaches(parent.sha, to));
  const compare = (base, head) => ({ behind_by: reaches(refs[head] ?? head, refs[base] ?? base) ? 0 : 1 });
  const checks = ({ gate, base, statuses = ['completed'] }) => (gate ? statuses.map((each, id) => ({ id, status: each, name: base.ref === 'main' ? 'Gate' : 'Gate (epic)', app: { id: APP, slug: config.apps.release }, output: { title: gate } })) : []);
  const rule = { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'Gate', integration_id: APP }] } };
  const tips = (branches) => Object.entries(branches).map(([name, tip]) => ({ ref: `refs/heads/${name}`, object: { sha: tip } }));
  const open = ({ head, base, ...body }) => {
    world.pulls.push(syncPull({ ...body, number: 17, ...syncHead({ ref: head, sha: refs[head] }), base: { ref: base }, gate: null }));
    return { number: 17 };
  };
  const mergePull = (id, { merge_method: method, commit_title: message }) => {
    const { base, head } = at(id);
    commits[MERGED] = { ...commit([refs[base.ref], ...(method === 'merge' ? [head.sha] : [])]), commit: { message: message ?? 'x' } };
    refs[base.ref] = MERGED;
    Object.assign(at(id), { state: 'closed', merged: true, merge_commit_sha: MERGED });
  };
  const writeRoutes = [
    [/^POST git\/refs/, (body) => { refs[body.ref.replace('refs/heads/', '')] = body.sha; }], [/^DELETE git\/refs\/heads\/(.+)/, (name) => { delete refs[name]; }],
    [/^POST merges/, ({ base, head }) => {
      commits[FRESH] = commit([refs[base], head]);
      refs[base] = FRESH;
    }],
    [/^POST pulls/, open], [/^PATCH pulls\/(\d+)/, (id, body) => Object.assign(at(id), body)], [/^PUT pulls\/(\d+)\/merge/, mergePull],
    [/^PUT pulls\/(\d+)\/update-branch/, (id) => {
      commits[UPDATED] = commit([at(id).head.sha, refs.main]);
      at(id).head = { ...at(id).head, sha: UPDATED };
    }],
    [/^POST issues\/(\d+)\/comments/, (number, body) => { world.comments.push({ id: 5, number, user: KEEPER, ...body }); }],
  ];
  const routes = [...writeRoutes,
    [/^GET rules/, () => [rule]], [/^GET pulls\?(?:head=wimdotgg:(\S+?)&)?.*state=open/, (ref) => world.pulls.filter((each) => each.state === 'open' && (!ref || each.head.ref === ref))],
    [/^GET pulls\/(\d+)$/, at],
    [/^GET pulls\/(\d+)\/files/, () => [{ filename: 'docs/a.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n a\n+b' }]],
    [/^GET compare\/(.+)\.\.\.(.+)/, compare], [/^GET commits\/(\w+)\/check-runs/, (id) => ({ check_runs: checks(at(id)) })],
    [/^GET commits\/(\w+)$/, (id) => ({ sha: refs[id] ?? id, ...commits[refs[id] ?? id] })],
    [/^GET git\/matching-refs\/heads\/(.+)/, (name) => tips({ ...refs, 'sync/90': ROOT }).filter(({ ref }) => ref.startsWith(`refs/heads/${name}`))],
    [/^GET issues\/(\d+)\/comments/, (id) => world.comments.filter(({ number }) => number === id)], [/^GET actions\/runs/, () => ({ workflow_runs: [] })], [/^GET/, () => []],
  ];
  world.fetchImpl = async (url, { method, headers, body: text }) => {
    const name = decodeURIComponent(url.split(`/repos/${OWN}/`)[1]).replace(/([?&])per_page=100&?/, '$1').replace(/[?&]$/, '');
    const [key, body] = [`${method} ${name}`, text && JSON.parse(text)];
    world.calls.push({ key, body, token: headers.Authorization.slice('Bearer '.length) });
    const replaced = world.answer(key, world);
    if (replaced) return replaced();
    const [pattern, read] = routes.find(([each]) => each.test(key));
    const data = read(...pattern.exec(key).slice(1), body);
    if (method !== 'GET') world.after(key, world);
    return Response.json(data ?? {});
  };
  return world;
}

const STOP = /^WHAT: (?<what>.+)\nWHY: (?<why>.+)\nNEXT: (?<next>.+)\nITEM: /;
async function start(name, world, { judge = () => ({ result: 'pass' }), ...extra } = {}) {
  let [log, output] = ['', ''];
  const code = await run(name, { env: { ...env, ...extra }, stdout: (text) => { log += text; }, appendFile: async (_file, text) => { output += text; }, wait: async () => {},
    createClient: (options) => createClient({ ...options, fetchImpl: world.fetchImpl }), evaluators: { judgePull: async (context, { live }) => judge(live, context) } });
  for (const { body } of world.comments) assertVoice({ kind: 'lane-stop', body, ...STOP.exec(body)?.groups });
  return { code, log, steps: /^steps=(.*)\n$/.exec(output)?.[1] };
}

/** The job without the keeper key. Whatever a test does, it only reads, and it hands over what it names. */
async function choose(world, extra = {}) {
  const from = world.calls.length;
  const chosen = await start('choose', world, extra);
  assert.deepEqual(world.calls.slice(from).filter(({ key, token }) => !key.startsWith('GET ') || token !== 'read'), []);
  assert.equal(Boolean(chosen.steps), /names|chosen/.test(chosen.log) && extra.GATE_MODE !== 'shadow');
  return chosen;
}
const act = (world, steps, extra) => start('act', world, { STEPS: steps, KEEPER_TOKEN: 'keeper', ...extra });
const writes = (world) => world.calls.filter(({ key }) => !key.startsWith('GET '));
const written = (world) => writes(world).map(({ key }) => key);

/** Both jobs of one run. No write may go to `main` or `epic/N` other than a merge of a PR, whatever a test does. */
async function sweep(world, { between = () => {}, ...extra } = {}) {
  const chosen = await choose(world, extra);
  between(world);
  const acted = chosen.steps ? await act(world, chosen.steps, extra) : { code: 0, log: '' };
  assert.ok(writes(world).every(({ key, body }) => (key !== CREATE || body.ref === 'refs/heads/sync/9') && (key !== MAKE || body.base === 'sync/9')));
  return { ...chosen, ...acted, log: chosen.log + acted.log };
}
const lineOf = (log, number) => log.split('\n').filter((line) => line.startsWith(`#${number}: `)).join('\n');
const names = (step, head = EPIC) => `lane \`sync\` names step \`${step}\` at ${head}`;

const OUTDATED = commit([EPIC_BEFORE, MAIN]);
const STATES = [
  ['absent', {}, 'make'], ['cut off after its creation', { sync: EPIC }, 'make'], ['made, without a PR', { sync: SYNC }, 'open'], ['green', { sync: SYNC, pulls: [syncPull()] }, 'merge'],
  ['green, and only main has moved', { sync: SYNC, made: commit([EPIC, MAIN_BEFORE]), pulls: [syncPull()] }, 'merge'],
  ['green, and older than epic/N', { sync: SYNC, made: OUTDATED, pulls: [syncPull()] }, 'remake'], ['older than epic/N, without a PR', { sync: SYNC, made: OUTDATED }, 'remake'],
  // It merged cleanly, so it may still go in; what `main` got since then is for the next sync.
  ['green, while the landing conflicts', { first: landing({ mergeable: false }), sync: SYNC, made: commit([EPIC, MAIN_BEFORE]), pulls: [syncPull()] }, 'merge'],
];
const build = ([, options], extra) => gitHub({ ...structuredClone(options), ...extra });

test('#601 AC1, AC2, AC5: each state of sync/N names its one step in both modes, for an Epic and a stage landing', async () => {
  for (const [name, options, step] of STATES) {
    for (const [type, GATE_MODE] of [['Epic', 'active'], ['Chore', 'shadow']]) {
      const world = build([name, options], { answer: (key) => (key === 'GET issues/9' ? gives({ type: { name: type } }) : undefined) });
      const { code, log } = await choose(world, { GATE_MODE });
      assert.deepEqual([code, lineOf(log, 3)], [0, `#3: ${names(step)}`], name);
      assert.ok(!world.calls.some(({ key }) => /issues\/9\b/.test(key)), 'the type of the issue is never asked for');
    }
  }
});

test('#601 AC1: the oldest landing that passes takes the lane, and one that is unapproved, red, pending or a draft never does', async () => {
  const other = pull(4, ['epic/8', ROOT, 'main'], { mergeable_state: 'behind' });
  const last = pull(5, ['epic/7', MAIN_BEFORE, 'main'], { mergeable_state: 'behind' });
  const world = (change) => {
    const made = gitHub({ first: landing(change), pulls: [last, other] });
    Object.assign(made.refs, { 'epic/8': ROOT, 'epic/7': MAIN_BEFORE });
    return made;
  };
  const wait = (number) => `skipped, lane \`sync\` goes to #${number} in this run`;
  const both = await choose(world());
  assert.deepEqual([3, 4, 5].map((number) => lineOf(both.log, number)), [`#3: ${names('make')}`, `#4: ${wait(3)}`, `#5: ${wait(3)}`]);
  const unapproved = ({ number }) => (number === 3 ? { result: 'fail', failures: [{ what: 'No current owner approval' }] } : { result: 'pass' });
  for (const [change, reason, judge] of [[{}, /a fresh judgement gives `fail`: `No current owner approval`/, unapproved], [{ gate: 'refused' }, /`refused`/],
    [{ gate: 'waiting for project checks' }, /waiting/], [{ gate: null }, /missing/], [{ draft: true }, /a draft/]]) {
    const { log } = await choose(world(change), { judge });
    assert.match(lineOf(log, 3), new RegExp(`^#3: skipped, .*${reason.source}`));
    assert.deepEqual([4, 5].map((number) => lineOf(log, number)), [`#4: ${names('make', ROOT)}`, `#5: ${wait(4)}`]);
  }
});

const FOREIGN = [
  { made: commit([EPIC, MAIN], AGENT) }, { made: commit([EPIC]) }, { made: commit([EPIC, MAIN, ROOT]) }, { made: commit([EPIC, EPIC_BEFORE]) }, { made: commit([MAIN_BEFORE, MAIN]) },
  { sync: EPIC_BEFORE }, { sync: EPIC, pulls: [syncPull(syncHead({ sha: EPIC }))] }, { sync: null, pulls: [syncPull()] },
  ...[{ user: AGENT }, { base: { ref: 'main' } }, { base: { ref: 'epic/8' } }, { draft: true }, syncHead({ sha: ROOT })].map((change) => ({ pulls: [syncPull(change)] })),
  { pulls: [syncPull(), syncPull({ number: 8 })] }, { made: OUTDATED, pulls: [syncPull({ user: AGENT })] },
  // As if GitHub had answered with the PR of another branch.
  { pulls: [syncPull(syncHead({ ref: 'sync/8' }))], answer: (key) => (key.includes('head=') && key.includes('state=open') ? gives([syncPull(syncHead({ ref: 'sync/8' }))]) : undefined) },
];
const SKIPPED = [
  ...FOREIGN.map((options) => [{ sync: SYNC, ...options }, /`sync\/9` or its PR .*left alone as somebody's work/]),
  [{ sync: SYNC, pulls: [syncPull({ gate: null })] }, /#7 waits: .* missing/], [{ sync: SYNC, pulls: [syncPull({ gate: 'waiting for project checks' })] }, /#7 waits: .*project checks/],
  [{ sync: SYNC, pulls: [syncPull({ statuses: ['queued', 'completed'] })] }, /#7 waits: .* passed, but an older check of it is unfinished/], [{ first: landing({ mergeable: null }) }, /not computed/],
  [{ answer: (key) => (key === 'GET git/matching-refs/heads/epic/9' ? gives([{ ref: 'refs/heads/epic/9', object: { sha: ROOT } }]) : undefined) }, /not the head of `epic\/9` any more/],
];
test('#601 AC2, AC3, AC7: a sync that is not ready or is not the keeper\'s is named without a step', async () => {
  await Promise.all(SKIPPED.map(async ([options, reason]) => {
    assert.match(lineOf((await choose(gitHub(options))).log, 3), new RegExp(`^#3: skipped, .*${reason.source}`));
  }));
  const { log } = await choose(build(STATES[3]), { judge: ({ number }) => (number === 7 ? { result: 'fail', failures: [{ what: 'red' }] } : { result: 'pass' }) });
  assert.equal(lineOf(log, 3), '#3: skipped, sync PR #7 waits: a fresh judgement gives `fail`: `red`');
});

const FORKS = [{ full_name: 'wimdotgg/other', owner: { login: 'wimdotgg' } }, null].map((repo) => syncPull({ number: 8, ...syncHead({ repo }) }));
test('#601 AC3: a PR from sync/N of another repository is nobody\'s sync/N: it changes no step and holds no lane back', async () => {
  for (const [name, options, step] of STATES) {
    const { log } = await choose(build([name, { ...options, pulls: [...(options.pulls ?? []), ...FORKS] }]));
    assert.equal(lineOf(log, 3), `#3: ${names(step)}`, name);
  }
});

const STOPS = [
  ...[{}, { sync: EPIC }, { sync: SYNC, made: OUTDATED }, { sync: SYNC, made: OUTDATED, pulls: [syncPull()] }]
    .map((options) => [{ ...options, first: landing({ mergeable: false }) }, 'it conflicts with `main`']),
  [{ sync: SYNC, pulls: [syncPull({ gate: 'refused' })] }, '`Gate (epic)` refuses sync PR #7'],
];
test('#601 AC2, AC4: a conflict and a refused sync are named with their cause, and not as a step', async () => {
  for (const [options, cause] of STOPS) assert.equal(lineOf((await choose(gitHub(options))).log, 3), `#3: lane \`sync\` names no step, because ${cause} at ${EPIC}`);
});

test('#601 AC6: no value of the switch but one that lists `sync` names a step', async () => {
  for (const [GATE_SWEEP_LANES, isOn] of [['sync', true], ['merge, sync', true], ...[undefined, '', 'synch', 'merge, update'].map((value) => [value, false])]) {
    assert.equal((await choose(gitHub(), { GATE_SWEEP_LANES })).log.includes('names step'), isOn, GATE_SWEEP_LANES);
  }
  for (const GATE_MODE of [undefined, '']) assert.doesNotMatch((await choose(gitHub(), { GATE_MODE })).log, /names/);
});

/** Answers one request of a run differently: the one with this index. */
const only = (index, answer) => (_key, { calls }) => (calls.length === index + 1 ? answer : undefined);

test('#601 AC7: a read that fails, or has a missing part, never ends in a step', async () => {
  const good = build(STATES[3]);
  await choose(good);
  const partial = [[{}], [{ number: 7 }], [{ number: 7, head: { ref: 'sync/9' } }]].map(gives);
  const isSyncList = (key) => key.includes('matching-refs') || (key.includes('head=') && key.includes('state=open'));
  await Promise.all(good.calls.flatMap(({ key }, index) => [status(500), status(404), gives({}), lost, ...(isSyncList(key) ? partial : [])].map(async (bad) => {
    const world = build(STATES[3], { answer: only(index, bad) });
    const { log } = await choose(world).catch((error) => ({ log: error.message }));
    assert.doesNotMatch(log, /names/, `${index} ${key}`);
  })));
});

const MADE = [CREATE, MAKE, OPEN];
const WRITTEN = [MADE, [MAKE, OPEN], [OPEN], [MERGE], [MERGE], [CLOSE, DELETE, ...MADE], [DELETE, ...MADE], [MERGE]];
const [ABSENT, , , GREEN, , OLD] = STATES;
const BODIES = { [CREATE]: { ref: 'refs/heads/sync/9', sha: EPIC }, [MAKE]: { base: 'sync/9', head: MAIN, commit_message: 'chore: merge main into epic/9' },
  [MERGE]: { sha: SYNC, merge_method: 'merge' }, [CLOSE]: { state: 'closed' }, [DELETE]: undefined };

test('#590 AC1, AC2: each step is carried out from the head of epic/N, and a PR of another repository gets no write', async () => {
  for (const [index, [name, options]] of STATES.entries()) {
    const expected = WRITTEN[index];
    const line = `${expected.includes(DELETE) ? '`sync/9` remade .*' : ''}sync PR ${expected.includes(MERGE) ? '#7 merged as' : '#17 opened'}`;
    for (const forks of [[], FORKS]) {
      const world = build([name, { ...options, pulls: [...(options.pulls ?? []), ...forks] }]);
      const { code, log } = await sweep(world);
      assert.deepEqual([code, written(world)], [0, expected], `${name}: ${log}`);
      assert.match(log, new RegExp(line));
      const opened = writes(world).find(({ key }) => key === OPEN)?.body;
      for (const { key, body } of writes(world).filter((call) => call.body !== opened)) assert.deepEqual(body, BODIES[key]);
      if (!opened) continue;
      const { title, head, base, body } = opened;
      assert.deepEqual([title, head, base, findClosingRefs(body), body.split('\n')[0]], ['chore: sync epic/9 with main', 'sync/9', 'epic/9', [], 'Epic: #9']);
    }
  }
});

test('#590 AC3: a conflict or a refused sync gives one comment on the landing, and the second run writes nothing', async () => {
  const unmergeable = (tip) => ({ answer: (key, { refs }) => (key === MAKE && Object.assign(refs, { 'sync/9': tip }) ? status(409) : undefined) });
  const conflict = 'it conflicts with `main`';
  for (const [options, expected, cause] of [...STOPS.map(([options, cause]) => [options, [COMMENT], cause]), [unmergeable(EPIC), [CREATE, MAKE, DELETE, COMMENT], conflict],
    [unmergeable(SYNC), [CREATE, MAKE, COMMENT], conflict]]) {
    const world = gitHub(options);
    assert.equal((await sweep(world)).code, 0);
    assert.deepEqual([written(world), world.comments[0].body], [expected, `WHAT: The sweep stopped at commit ${EPIC}: ${cause}.\n`
      + 'WHY: The sweep does not try this commit again, because a session has to remove the cause first.\nNEXT: Have a session repair it: `say: continue #9`.\n'
      + `ITEM: https://github.com/${OWN}/pull/3\n\n<!-- groundwork:gate-lanes -->\n`]);
    await sweep(world);
    assert.deepEqual(written(world), expected);
  }
});

test('#590 AC5: no value of the switch but `sync`, and no mode but active, gives a sync write', async () => {
  const { steps } = await choose(gitHub());
  for (const [extra, count] of [[{}, 3], [{ GATE_SWEEP_LANES: 'merge, sync' }, 3], ...[undefined, '', 'synch', 'merge, update'].map((GATE_SWEEP_LANES) => [{ GATE_SWEEP_LANES }, 0]),
    ...[undefined, '', 'shadow'].map((GATE_MODE) => [{ GATE_MODE }, 0])]) {
    const [world, late] = [gitHub(), gitHub()];
    await sweep(world, extra);
    await act(late, steps, extra);
    assert.deepEqual([writes(world).length, writes(late).length], [count, count], JSON.stringify(extra));
  }
});

const mainMoves = ({ refs, commits }) => {
  commits[MERGED] = commit([MAIN]);
  refs.main = MERGED;
};
test('#590 AC6: a sync that changed after it was judged gets no write, and neither does any step once main has moved', async () => {
  const changes = [({ refs }) => { refs['epic/9'] = MAIN; }, ({ refs }) => { refs['sync/9'] = EPIC; }, ({ commits }) => { commits[SYNC] = OUTDATED; },
    ({ pulls }) => Object.assign(pulls[0], { title: 'x' }), ...[{ state: 'closed' }, { body: 'x' }, { gate: 'refused' }, { user: AGENT }].map((change) => ({ pulls }) => Object.assign(pulls[1], change))];
  const rows = [...changes.map((between) => [GREEN, between]), ...[...STATES, ...STOPS.map(([options]) => ['stop', options])].map((state) => [state, mainMoves])];
  for (const [state, between] of rows) {
    const world = build(state);
    assert.deepEqual([(await sweep(world, { between })).code, written(world)], [0, []], `${state[0]}: ${between}`);
  }
});

const LANES = { GATE_SWEEP_LANES: 'merge, update, sync' };
const other = (number, head, change) => pull(number, [`issue/${number}`, head, 'main'], change);
test('#590 AC6: a merge of the same run moves main, so the sync is skipped and the next run plans it afresh', async () => {
  const world = gitHub({ pulls: [other(4, MAIN)] });
  const { code, log } = await sweep(world, LANES);
  assert.deepEqual([code, written(world)], [0, ['PUT pulls/4/merge']]);
  assert.match(lineOf(log, 3), /names step `make`.*\n#3: skipped, it is not what was judged any more$/);
  await sweep(world, LANES);
  assert.deepEqual([written(world).slice(1), writes(world)[2].body.head], [MADE, MERGED]);
});

test('#590 AC6: a stop, or a merge that did not happen, holds the sync back, and an update that was only skipped does not', async () => {
  const [merge, update, retitle] = ['PUT pulls/4/merge', 'PUT pulls/4/update-branch', ({ pulls }) => Object.assign(pulls[1], { title: 'x' })];
  const [current, behind] = [other(4, MAIN), other(4, MAIN_BEFORE, { mergeable_state: 'behind' })];
  const comment = 'POST issues/4/comments';
  for (const [first, code, expected, { between, answer }] of [[current, 1, [merge, comment], { answer: (key) => (key === merge ? status(403) : undefined) }], [current, 0, [], { between: retitle }],
    [{ ...behind, mergeable: false }, 0, [comment], {}], [behind, 0, MADE, { between: retitle }], [behind, 0, [update, ...MADE], {}]]) {
    const world = gitHub({ pulls: [structuredClone(first)], answer });
    const { code: found, log } = await sweep(world, { between, ...LANES });
    assert.deepEqual([found, written(world)], [code, expected], log);
    if (!expected.includes(OPEN)) assert.match(lineOf(log, 3), /skipped, the (merge|update) before it did not happen$/);
  }
});

test('#590 AC6: a read that fails before a write ends without one, and whatever fails after it ends every further write but the comment', async () => {
  for (const state of STATES) {
    const good = build(state);
    await sweep(good);
    const keys = good.calls.map(({ key }) => key);
    const firstWrite = keys.findIndex((key) => !key.startsWith('GET '));
    // The reads before the first write are the same for every state, so one state shows them all.
    const indexes = [...keys.keys()].filter((index) => index >= firstWrite || state === GREEN);
    await Promise.all(indexes.flatMap((index) => [status(500), status(404), gives({}), lost].map(async (bad) => {
      const world = build(state, { answer: only(index, bad) });
      const { code } = await sweep(world).catch(() => ({ code: 0 }));
      const until = keys.slice(0, index + 1).filter((key) => !key.startsWith('GET '));
      assert.deepEqual([code, written(world)], until.length > 0 ? [1, [...until, COMMENT]] : [0, []], `${state[0]}, ${index} ${keys[index]}`);
    })));
  }
});

test('#590 AC6: a write that did something else than was asked for is named, and nothing but the comment follows', async () => {
  const onPull = (change) => ({ pulls }) => Object.assign(pulls.at(-1), change);
  const parents = (id, ...list) => ({ commits }) => { commits[id] = commit(list); };
  await Promise.all([
    [ABSENT, CREATE, ({ refs }) => { refs['sync/9'] = ROOT; }], [ABSENT, MAKE, parents(FRESH, EPIC, MAIN_BEFORE)], [ABSENT, MAKE, parents(FRESH, MAIN, EPIC)], [ABSENT, MAKE, parents(FRESH, EPIC)],
    ...[{ user: AGENT }, { base: { ref: 'main' } }, { draft: true }, syncHead({ sha: ROOT }), syncHead({ sha: FRESH, ref: 'sync/8' }), syncHead({ sha: FRESH, repo: null })]
      .map((change) => [ABSENT, OPEN, onPull(change)]),
    [GREEN, MERGE, onPull({ merged: false })], [GREEN, MERGE, onPull({ base: { ref: 'epic/8' } })], [GREEN, MERGE, parents(MERGED, EPIC)], [GREEN, MERGE, parents(MERGED, ROOT, SYNC)],
    [GREEN, MERGE, parents(MERGED, SYNC, EPIC)],
    [OLD, CLOSE, onPull({ state: 'open' })], [OLD, CLOSE, ({ refs }) => { refs['sync/9'] = ROOT; }], [OLD, DELETE, ({ refs }) => { refs['sync/9'] = SYNC; }],
  ].map(async ([state, key, spoil]) => {
    const world = build(state, { after: (done) => done === key && spoil(world) });
    const { code, log } = await sweep(world);
    const expected = WRITTEN[STATES.indexOf(state)];
    assert.deepEqual([code, written(world)], [1, [...expected.slice(0, expected.indexOf(key) + 1), COMMENT]], log);
    assert.match(log, /#3: stopped, the sync failed: /);
  }));
});

/** A remote in which main and epic/9 each added a file and sync/9 merged them, for the part of Gate that measures a sync with Git. */
async function remoteWithSync(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sync-lane-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, `${OWN}.git`);
  await mkdir(dir, { recursive: true });
  const git = (command) => execFileSync('git', command.split(' '), { cwd: dir, encoding: 'utf8' }).trim();
  ['init -qb main', 'config user.name t', 'config user.email t@t.invalid', 'config commit.gpgsign false', 'commit -qm a --allow-empty', 'switch -qc epic/9', 'commit -qm b --allow-empty',
    'switch -q main', 'commit -qm c --allow-empty', 'switch -qc sync/9 epic/9', 'merge -q --no-edit main'].forEach(git);
  return { root, head: git('rev-parse HEAD') };
}

/** The lane has opened its sync PR for an Epic, and `judge` judges it with Gate itself, without a stub. */
async function openedSync(t) {
  const { root, head } = await remoteWithSync(t);
  const world = gitHub();
  await sweep(world);
  const opened = world.pulls.at(-1);
  world.commits[head] = world.commits[FRESH];
  world.refs['sync/9'] = head;
  Object.assign(opened, { gate: 'passed', head: { ...opened.head, sha: head } });
  const [accepted, time] = [{ name: 'accepted' }, '2026-01-03T00:00:00Z'];
  const answers = {
    'GET issues/17': { labels: [], title: opened.title, body: opened.body }, 'GET issues/9/timeline': [{ event: 'labeled', label: accepted, actor: { login: config.accounts.owner }, created_at: time }],
    'GET issues/9': { number: 9, title: 'Epic', state: 'open', user: AGENT, type: { name: 'Epic' }, labels: [accepted], body: '## Success criteria\n- [ ] E1 done', sub_issues_summary: { total: 0 },
      html_url: `https://github.com/${OWN}/issues/9` },
    [`GET actions/runs?event=pull_request&head_sha=${head}`]: { workflow_runs: [
      { id: 1, workflow_id: 1, run_number: 1, status: 'completed', conclusion: 'success', event: 'pull_request', head_sha: head, created_at: time, head_branch: 'sync/9', head_repository: { full_name: OWN } }] },
    'GET actions/runs/1/jobs': { jobs: config.checks.required.map((name) => ({ name, status: 'completed', conclusion: 'success', html_url: null })) },
  };
  world.answer = (key) => (['GET issues/9/parent', 'GET git/ref/heads/issue/9'].includes(key) ? status(404) : answers[key] && gives(answers[key]));
  const judge = (live, context) => (live.number === 3 ? { result: 'pass' } : judgePull({ ...context, repoUrl: `https://github.com/${OWN}`, config: { ...context.config, legacyEpics: [9] },
    env: { ...context.env, GITHUB_SERVER_URL: root } }, { live, openPulls: context.openPulls }));
  return { world, judge, opened, head, answers };
}

test('#590 AC4: Gate itself, without a stub, passes the sync PR that the lane opened for an Epic, and the next run merges it', async (t) => {
  const { world, judge } = await openedSync(t);
  const { code, log } = await sweep(world, { judge });
  assert.deepEqual([code, written(world).at(-1)], [0, 'PUT pulls/17/merge'], log);
});

test('#419 a sync PR that changes no file is merged when its tree is that of its merge base, and then the lane is done', async (t) => {
  for (const [tree, expected] of [[ROOT, [...MADE, 'PUT pulls/17/merge']], [MAIN, MADE]]) {
    const { world, judge, opened, head, answers } = await openedSync(t);
    Object.assign(opened, { changed_files: 0, base: { ref: 'epic/9', sha: EPIC } });
    Object.assign(answers, { 'GET pulls/17/files': [], [`GET compare/${EPIC}...${head}`]: { merge_base_commit: { sha: EPIC } },
      [`GET git/commits/${EPIC}`]: { sha: EPIC, tree: { sha: ROOT } }, [`GET git/commits/${head}`]: { sha: head, tree: { sha: tree } } });
    const { code, log } = await sweep(world, { judge });
    assert.deepEqual([code, written(world)], [0, expected], log);
    // GitHub moves the landing with its branch; this fake does not.
    world.pulls[0].head.sha = world.refs['epic/9'];
    for (let run = 0; run < 2; run += 1) await sweep(world, { judge });
    assert.deepEqual(written(world), expected);
  }
});
