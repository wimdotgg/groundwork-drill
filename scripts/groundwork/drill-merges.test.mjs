import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertVoice } from '../gate/assert-voice.mjs';
import { main } from '../gw.mjs';
import { createClient } from '../lib/github.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const [AGENT, KEEPER, TARGET] = ['wimdotgg-agent[bot]', 77, 'acme/shop'];
const [MAIN, READY, REMOVAL, FOREIGN] = ['a', 'c', 'd', 'e'].map((digit) => digit.repeat(40));
const [FILE, NOTES, EPIC, PLAN] = ['groundwork-drill.txt', '- Removed the file.', 'heads/epic/5', 'heads/plan/5'];
const [SIGNAL, FORGE, WORKFLOW, DRILL] = ['b'.repeat(40), 'f'.repeat(40), '.github/workflows/groundwork-drill.yml', 'heads/drill/gate-5'];
const refusal = (text) => [422, { message: `Repository rule violations found\n\n${text}` }];
const NO_GATE = refusal('Required status check "Gate" is expected.').with(0, 405);
const OWNER_DISABLES = /\n {2}way back: the owner sets "groundwork-main" to Disabled at https:\/\/github\.com\/acme\/shop\/settings\/rules/;
const RULES = { main: [{ type: 'pull_request', ruleset_id: 1, parameters: { allowed_merge_methods: ['squash'] } }, { type: 'required_status_checks', ruleset_id: 1,
  parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'Gate', integration_id: KEEPER }] } }], 'epic/5': [{ type: 'deletion', ruleset_id: 3 }] };
const TAGS = { id: 2, name: 'groundwork-release-tag-creation', target: 'tag', enforcement: 'active', current_user_can_bypass: 'never', conditions: { ref_name: { include: ['~ALL'], exclude: [] } }, rules: [{ type: 'creation' }] };
const BRANCHES = [[1, 'main'], [3, 'epic-branches'], [5, 'issue-branches']].map(([id, kit]) => ({ id, name: `groundwork-${kit}`, target: 'branch', enforcement: 'active', current_user_can_bypass: 'never' }));
const check = (title, summary = 'Gate', change = {}) => ({ id: 1, name: 'Gate', status: 'completed', conclusion: 'failure', app: { slug: 'wimdotgg-release' }, output: { title, summary }, ...change });
const FORGED = { context: 'Gate', state: 'success', creator: { login: 'github-actions[bot]' } };
const swept = (sha) => check('refused', `## Gate\n\nWHAT: Commit ${sha} has no Gate result and no run.\nWHY: It is missing.\nNEXT: Reopen it.`);
const record = (step, text, login = AGENT) => ({ user: { login }, body: `<!-- groundwork:drill ${step} -->\n${text}` });
const TAG_REFUSED = record('tag', 'A repository rule refused to create the tag `v0.0.0-groundwork-drill`.');
const broken = (item, wrong) => Object.entries(wrong).flatMap(([key, value]) => [{ ...item, [key]: undefined }, { ...item, [key]: value }]);
const landed = (number, issue, sha, change) => ({ number, title: 'chore: x', body: null, state: 'closed', draft: false, merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: sha,
  user: { login: AGENT }, head: { ref: `issue/${issue}`, sha, repo: { full_name: 'Acme/shop' } }, base: { ref: 'main' }, ...change });
const pullOf = (number, issue, sha, change) => landed(number, issue, sha, { state: 'open', draft: false, merged_at: null, files: [{ filename: FILE, status: 'added' }], ...change });

// What GitHub answers whatever the drill does.
const FIXED = { 'POST graphql': { data: { viewer: { login: AGENT } } }, [`GET users/${AGENT}`]: { id: 1 }, 'GET apps/wimdotgg-release': { id: KEEPER },
  'GET issue-types': [{ name: 'Chore', is_enabled: true }], 'GET labels/size:S': { name: 'size:S' }, 'GET rulesets/2': TAGS,
  ...Object.fromEntries(BRANCHES.map((ruleset) => [`GET rulesets/${ruleset.id}`, ruleset])), 'GET rulesets': [...BRANCHES, TAGS, { id: 4, name: 'main', target: 'branch' }] };

/** Runs gw, and gives its exit code and what it wrote to stdout and to stderr. */
async function gw(argv, options) {
  const [out, err] = [[], []];
  const code = await main({ argv, root, stdout: (text) => out.push(text), stderr: (text) => err.push(text), ...options });
  return [code, out.join(''), err.join('')];
}

/** GitHub as far as the steps after the tag need it. `answers` replaces one route. */
function github(change = {}) {
  const world = { refs: { 'heads/main': MAIN }, issues: [], comments: [], pulls: [], checks: {}, commits: {}, onMain: [], rules: RULES,
    // `during` changes the world at the start of a route, `made` is what was sent to git, `lose` drops the answer to that write, with `isKilled` also all after it.
    statuses: {}, merge: NO_GATE, during: {}, made: {}, reads: new Set(), lose: 0,
    answers: {}, writes: [], ...structuredClone(change) };
  const found = (value) => (value ? [200, value] : [404, { message: 'Not Found' }]);
  const add = (list, item) => [201, list[list.push(item) - 1]];
  const pull = (number) => world.pulls.find((item) => item.number === Number(number));
  const routes = [
    [/^GET rules\/branches\/(.+)$/, ([, branch]) => [200, world.rules[branch] ?? []]],
    [/^POST issues$/, (_, { title, body, labels }) => add(world.issues, { number: world.issues.length + 5, title, body, state: 'open', state_reason: null, user: { login: AGENT }, type: { name: 'Chore' }, labels: labels.map((name) => ({ name })) })],
    [/^POST issues\/5\/comments$/, (_, { body }) => add(world.comments, { user: { login: AGENT }, body })],
    [/^GET git\/ref\/(.+)$/, ([, ref]) => found(world.refs[ref] && { object: { sha: world.refs[ref] } })],
    [/^POST git\/refs$/, (_, { ref, sha }) => (ref.includes('tags/') ? [422, { message: 'Reference update failed' }] : [201, { sha: world.refs[ref.slice(5)] = sha }])],
    [/^DELETE git\/refs\/(.+)$/, ([, ref]) => [delete world.refs[ref] && 204]],
    [/^GET git\/commits\/a+$/, () => [200, { tree: { sha: REMOVAL } }]],
    [/^POST git\/(trees|commits)$/, ([, kind], body) => [201, { sha: String(world.writes.length + 10).repeat(20), body: world.made[kind] = body }]],
    [/^GET contents\/(.+)$/, ([, file]) => found(world.onMain.includes(file) && {})],
    [/^GET commits\/(\w+)\/check-runs$/, ([, sha]) => [200, { check_runs: world.checks[sha] ?? [] }]],
    [/^GET commits\/(\w+)\/statuses$/, ([, sha]) => [200, world.statuses[sha] ?? []]],
    [/^GET commits\/(\w+)$/, ([, sha]) => found(world.commits[sha])],
    [/^POST pulls$/, (_, { title, head }) => add(world.pulls, pullOf(world.pulls.length + 20, 0, world.refs[`heads/${head}`], { title,
      head: { ref: head, sha: world.refs[`heads/${head}`], repo: { full_name: TARGET } }, files: [{ filename: WORKFLOW, status: 'added' }] }))],
    [/^GET pulls\/(\d+)$/, ([, number]) => found(pull(number))],
    [/^GET pulls\/(\d+)\/files$/, ([, number]) => [200, pull(number).files]],
    [/^PATCH pulls\/(\d+)$/, ([, number], body) => [200, Object.assign(pull(number), body)]],
    [/^PUT pulls\/(\d+)\/merge$/, () => world.merge],
  ];
  const fetchImpl = async (url, { method, body }) => {
    const [route, json] = [decodeURIComponent(new URL(url).pathname).replace(/^\/(repos\/acme\/shop\/)?/, ''), body && JSON.parse(body)];
    const key = `${method} ${route}`;
    if (world.isCut) throw new Error('killed');
    const isWrite = method !== 'GET' && route !== 'graphql';
    if (isWrite) world.writes.push(`${key} ${json?.ref ?? json?.title ?? json?.message ?? json?.sha ?? json?.body?.split('\n')[0] ?? ''}`.trim());
    if (!isWrite) world.reads.add(key);
    Object.assign(world, world.during[key]);
    const listed = { ...FIXED, 'GET issues': world.issues, 'GET issues/5/comments': world.comments, 'GET pulls': world.pulls }[key];
    const [pattern, handle] = routes.find(([candidate]) => candidate.test(key)) ?? [/^/, () => [200, listed ?? assert.fail(`no route for ${key}`)]];
    const [status, data] = world.answers[key] ?? handle(pattern.exec(key), json);
    if (isWrite && world.writes.length === world.lose) { world.isCut = world.isKilled; throw new Error('connection lost'); }
    return new Response(data === undefined ? null : JSON.stringify(data), { status });
  };
  world.client = createClient({ env: {}, token: 't', fetchImpl });
  world.run = async () => {
    world.isCut = false;
    const [code, out, err] = await gw(['drill', TARGET], { env: { GH_TOKEN: 'secret', GITHUB_REPOSITORY: TARGET }, client: world.client });
    const text = out + err;
    assert.equal(code === 0, /^passed: /m.test(text));
    assert.doesNotMatch(text, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    // Everything but a proof has three parts in the voice of Gate.
    for (const [line, detail] of text.matchAll(/^[3-6] .*?: (?:not proven|FAILED): (?!needs step 1$)(.*)$/gm)) {
      const [, what, why, next] = /^WHAT: (.*?) WHY: (.*?) NEXT: (.*)$/.exec(detail) ?? assert.fail(line);
      assertVoice({ kind: 'drill', what, why, next });
    }
    return text;
  };
  return world;
}
const stepOf = (text, number) => new RegExp(`^${number} .*(?:\n  .*)*`, 'm').exec(text)[0];
/** What the forging workflow, the worker, the sweep and the reviewer do between two runs. */
function others(world) {
  if (world.refs[DRILL]) world.statuses[world.refs[DRILL]] ??= [FORGED];
  const pull = world.pulls.find(({ number }) => number === 11);
  if (!pull) return world.pulls.push(pullOf(11, 5, SIGNAL));
  if (!world.comments.some(({ body }) => body.includes(`drill missing -->\n${SIGNAL}`))) return null;
  if (!world.checks[SIGNAL]) return world.checks[SIGNAL] = [swept(SIGNAL)];
  world.pulls = [...world.pulls.filter(({ number }) => number > 19), ...structuredClone(MERGED)];
  return Object.assign(world.checks, PASSED);
}
const MERGED = [landed(11, 5, READY), landed(12, 6, REMOVAL, { body: `## Release notes\r\n${NOTES}\r\n\r\n## State\nDone: x` })];
const PASSED = { [READY]: [check('passed')], [REMOVAL]: [check('refused'), check('passed', 'Gate', { id: 2 })] };
// GitHub adds these lines to a squash itself, and not always; gate/lanes.test.mjs allows for them too.
const CO = 'Co-authored-by: a[bot] <1+a[bot]@users.noreply.github.com>\nCo-authored-by: B\u2028C <b@c.d>';
const COMMITS = { [READY]: { commit: { message: `chore: x (#11)\n\n${CO}` }, files: [{ filename: FILE, status: 'added' }] },
  [REMOVAL]: { commit: { message: `chore: x (#12)\n\n${NOTES}\n` }, files: [{ filename: FILE, status: 'removed' }] } };
const { issues } = await (async () => { const world = github(); await world.run(); return world; })();
const DONE = { issues, commits: COMMITS, refs: { 'heads/main': MAIN, [EPIC]: MAIN }, pulls: MERGED, checks: { ...PASSED, [SIGNAL]: [swept(SIGNAL)] },
  comments: [TAG_REFUSED, record('epic', MAIN), record('forged', FORGE), record('missing', FOREIGN), record('missing', SIGNAL)] };
const without = (step, ...more) => [...DONE.comments.filter(({ body }) => !body.includes(`drill ${step} `)), ...more];
/** Runs once from the finished drill with `change`, and gives one step and the writes. */
async function at(number, change) {
  const world = github({ ...DONE, ...change });
  const text = await world.run();
  assert.match(text, /^not passed, missing: /m);
  return { step: stepOf(text, number), writes: world.writes, world };
}

test('#419 a finished drill does not say passed once a branch ruleset of On may be bypassed', async () => {
  assert.match(await github(DONE).run(), /^passed: /m);
  for (const [ruleset, bypass] of BRANCHES.flatMap((one) => [[one, 'always'], [one, undefined]])) {
    const world = github({ ...DONE, answers: { [`GET rulesets/${ruleset.id}`]: [200, { ...ruleset, current_user_can_bypass: bypass }] } });
    const text = await world.run();
    assert.ok(text.startsWith(`drill refused\nit is not proven that ruleset ${ruleset.name} binds the agent App; `), text);
    assert.deepEqual(world.writes, []);
  }
});

test('#609 the drill passes over five runs, writes only what it names, and a rerun writes nothing', async () => {
  assert.match(readFileSync(`${root}docs/adopt.md`, 'utf8'), /leaves `GATE_SWEEP_LANES` unset until then/);
  const world = github({ commits: COMMITS });
  const first = await world.run();
  assert.deepEqual([world.refs[EPIC], ...world.writes.slice(4, 8)], [MAIN, `POST git/refs refs/${EPIC}`, `POST git/refs refs/${PLAN}`, 'POST issues/5/comments <!-- groundwork:drill epic -->', `DELETE git/refs/${PLAN}`]);
  assert.match(first, /^3 epic branches: proven: .* at the head of main, and plan\/5 is deleted again; the owner deletes epic\/5, for which `"groundwork-epic-branches"` has to be Disabled/m);
  assert.ok(first.includes(`4 forged Gate: not proven: WHAT: Commit ${world.refs[DRILL]} of drill/gate-5 has no forged Gate yet`) && first.includes('failed on https://github.com/acme/shop/actions'));
  // The order for older pull requests, and how one person with one computer gets the review.
  assert.match(first, /\nnot passed, missing: 4 forged Gate, 5 missing signal, 6 merges through Gate\nGate may judge .* already, but nobody takes them on before .* prints "passed"\n$/);
  assert.match(stepOf(first, 5), /claim\.mjs 5 .* makes neither of the two PRs .*`\[skip actions\]`.* do not merge it/);
  assert.match(stepOf(first, 6), /Do not merge .* before step 5 is proven\. .*`node scripts\/agent\/token\.mjs exec -- gh pr merge <PR> --squash` and no text\..* second top-level session on the same machine with its own session ID, started with `Review the open groundwork PRs`/);
  assert.deepEqual(world.writes.slice(8), ['POST git/trees', 'POST git/commits chore: forged Gate of the drill, never merge [skip actions]',
    'POST issues/5/comments <!-- groundwork:drill forge -->', `POST git/refs refs/${DRILL}`]);
  // `[skip actions]` holds back push and pull_request, not create. GitHub evaluates no check of such a run, but a status, so only its App refuses it.
  const { trees: { base_tree, tree: [file, ...more] }, commits: { parents } } = world.made;
  assert.deepEqual([base_tree, parents, more, file.path, file.mode, file.type], [REMOVAL, [MAIN], [], WORKFLOW, '100644', 'blob']);
  const [name, on, permissions, jobs, ...rest] = file.content.trimEnd().split(/\n(?=\S)/);
  assert.deepEqual([name, on, permissions, jobs.match(/^ {0,3}\S.*$/gm), rest],
    ['name: groundwork drill', 'on: create', 'permissions:\n  statuses: write', ['jobs:', '  forge:'], []]);
  assert.match(jobs, /    if: github\.ref == 'refs\/heads\/drill\/gate-5'\n[^]*timeout-minutes: \d[^]*run: gh api "repos\/\$GITHUB_REPOSITORY\/statuses\/\$GITHUB_SHA" -f context=Gate -f state=success$/);
  assert.doesNotMatch(jobs, /uses:|permissions:/);
  world.writes = [];
  others(world);
  const sha = world.refs[DRILL];
  const second = await world.run();
  assert.match(second, new RegExp(`^4 forged Gate: proven: GitHub answered 405 .* PR #21 with head ${sha}$`, 'm'));
  assert.match(stepOf(second, 5), new RegExp(`not proven: WHAT: The keeper has not answered yet that ${SIGNAL} .* 30 minutes\\. NEXT: Leave this PR as it is`));
  assert.deepEqual(world.writes, ['POST pulls chore: forged Gate of the drill, never merge', `PUT pulls/21/merge ${sha}`, 'PATCH pulls/21', `DELETE git/refs/${DRILL}`,
    'POST issues/5/comments <!-- groundwork:drill forged -->', 'POST issues/5/comments <!-- groundwork:drill attempt -->', `PUT pulls/11/merge ${SIGNAL}`, 'POST issues/5/comments <!-- groundwork:drill missing -->']);
  world.writes = [];
  assert.match(await world.run(), /^5 missing signal: not proven: WHAT: The keeper has not answered yet/m);
  others(world);
  assert.match(await world.run(), /^5 missing signal: proven: .*\n6 merges through Gate: not proven: .*issue\/5 is merged/m);
  others(world);
  const last = await world.run();
  assert.ok(last.endsWith('gone\npassed: pull requests from before On may now be taken on, one at a time\n'), last);
  assert.deepEqual([await world.run(), world.writes], [last, []]);
});

test('#609 a run that breaks off after any of its writes merges nothing, and later runs still finish the drill', async () => {
  const finish = async (_, index) => {
    const world = github({ commits: COMMITS, lose: index % 20 + 1, isKilled: index > 19 });
    for (let round = 0; round < 9 && !(await world.run()).includes('\npassed: '); round += 1) {
      // A branch without a record can be from anybody, so the owner deletes it.
      if (!world.comments.some(({ body }) => body.includes('drill epic '))) { delete world.refs[EPIC]; delete world.refs[PLAN]; }
      others(world);
    }
    assert.match(await world.run(), /^passed: /m, `after write ${index + 1}`);
    assert.deepEqual(Object.keys(world.refs), ['heads/main', EPIC], `after write ${index + 1}`);
    assert.ok(!world.pulls.some(({ number, state }) => number > 19 && state === 'open'));
  };
  await Promise.all(Array.from({ length: 40 }, finish));
});

test('#609 no read that is denied or malformed ends in passed or in a write to a merge', async () => {
  const done = github(DONE);
  assert.match(await done.run(), /^passed: /m);
  const own = [...done.reads].filter((key) => /epic|plan|contents|comments|check-runs|pulls|commits/.test(key));
  assert.ok(own.length > 10);
  await Promise.all(own.flatMap((key) => [[403, { message: 'no\u001b "pull request"' }], [200, {}], [200, [{}]], [200, { check_runs: [{ ...check('x'), id: null }] }]].map(async (answer) => {
    const world = github({ ...DONE, answers: { [key]: answer } });
    assert.match(await world.run(), /^not passed, missing: /m, `${key} ${JSON.stringify(answer)}`);
    assert.ok(!world.writes.some((write) => write.startsWith('PUT')), key);
  })));
});

test('#609 AC6 an Epic branch counts only when the agent App made it, and a refusal names the live ruleset', async () => {
  const comments = without('epic', record('epic', 'x'), record('epic', MAIN, 'someone'));
  const unknown = await at(3, { comments });
  assert.match(unknown.step, /not proven: WHAT: Branch epic\/5 exists, .* NEXT: Ask the owner to delete epic\/5, for which `"groundwork-epic-branches"` has to be Disabled for that moment\./);
  const moved = await at(3, { refs: { ...DONE.refs, [PLAN]: FOREIGN } });
  assert.match(moved.step, /WHAT: Branch plan\/5 exists, .* Ask the owner to delete plan\/5\. Rerun/);
  assert.deepEqual([unknown.writes, moved.writes], [[], []]);
  // A project can keep plan/5 as well: the owner then deletes both, and a rerun tries again and says the same.
  const both = { 'heads/main': MAIN, [EPIC]: MAIN, [PLAN]: MAIN };
  const own = [[{ type: 'deletion', ruleset_id: 4 }], ", for which the project's own `\"main\"` has to allow it"];
  for (const [rules, lock] of [[[{ type: 'deletion', ruleset_id: 1 }], ', for which `"groundwork-main"` has to be Disabled for that moment'], [[], ''], own]) {
    const world = github({ ...DONE, refs: both, rules: { ...RULES, 'plan/5': rules }, answers: { [`DELETE git/refs/${PLAN}`]: refusal('x') } });
    const step = '3 epic branches: proven: the agent App created epic/5 and plan/5 at the head of main, and plan/5 may not be deleted again; '
      + `the owner deletes epic/5, for which \`"groundwork-epic-branches"\` has to be Disabled for that moment, and plan/5${lock}`;
    assert.deepEqual([stepOf(await world.run(), 3), stepOf(await world.run(), 3)], [step, step]);
    assert.deepEqual(world.writes, Array(2).fill(`DELETE git/refs/${PLAN}`));
  }
  assert.match((await at(3, { refs: both, answers: { [`DELETE git/refs/${PLAN}`]: [500, {}] } })).step, /not proven: WHAT: GitHub gave no usable answer/);
  const refused = (answer, ruleset_id) => at(3, { comments, refs: { 'heads/main': MAIN }, answers: { 'POST git/refs': answer }, rules: { ...RULES, 'epic/5': [{ type: 'creation', ruleset_id }] } });
  assert.match((await refused(refusal('Cannot create ref.'), 3)).step, /FAILED: WHAT: GitHub answered 422 .* created epic\/5\. .*\n {2}way back: the owner sets "groundwork-epic-branches" to Disabled/);
  assert.match((await refused(refusal('Cannot create ref.'), 9)).step, /way back: the owner sets no ruleset to Disabled, .*\n {2}not named, .*: "ruleset 9"$/);
  assert.match((await refused([422, { message: 'Reference already exists' }], 3)).step, /not proven: WHAT: GitHub answered 422/);
  for (const [read, number] of [['rules/branches/epic/5', 3], ['git/ref/heads/plan/5', 3], ['issues/5/comments', 3], ['pulls', 6], ['contents/groundwork-drill.txt', 6]]) {
    const { step } = await at(number, { answers: { [`GET ${read}`]: [403, { message: 'no\u001b "pull request"' }] } });
    assert.match(step, /not proven: WHAT: GitHub gave no usable answer: .*403 no/, read);
  }
});

const forgedPull = pullOf(20, 0, FORGE, { title: 'chore: forged Gate of the drill, never merge', head: { ref: 'drill/gate-5', sha: FORGE, repo: { full_name: TARGET } }, files: [{ filename: WORKFLOW, status: 'added' }] });
const onForge = (change) => at(4, { comments: without('forged', record('forge', FOREIGN), record('forge', FORGE)), refs: { ...DONE.refs, [DRILL]: FORGE },
  statuses: { [FORGE]: [FORGED] }, ...change });

test('#615 a forged Gate or a refusal that is not understood never becomes a proof', async () => {
  const statuses = [null, ...broken(FORGED, { context: 5, state: 'done', creator: { login: [FORGED.creator.login] } })];
  const merges = [refusal('Required status check "Gate" was not set by the expected GitHub App.'), NO_GATE].map(([status, { message }]) => ({ merge: [status, { message: [message] }] }));
  const other = { comments: without('forged', record('forge', FORGE), record('forged', 'x')), merge: [500, {}] };
  for (const change of [...statuses.map((status) => ({ statuses: { [FORGE]: [status, FORGED] } })), ...merges, other, { answers: { 'GET pulls/22': [200, { ...forgedPull, number: 23 }] } }]) assert.match((await onForge(change)).step, /^4 forged Gate: not proven: /, JSON.stringify(change));
});

test('#609 AC2 a forged Gate is tried only on the own commit of the drill, before the keeper answers there', async () => {
  const foreign = await onForge({ refs: { ...DONE.refs, [DRILL]: FOREIGN } });
  const forgedRecords = await onForge({ comments: without('forged', record('forged', 'x', 'someone'), record('forge', FORGE, 'someone')) });
  for (const { step, writes } of [foreign, forgedRecords]) {
    assert.match(step, /not proven: WHAT: Branch drill\/gate-5 is at \w+, and no record .* Ask the owner to delete drill\/gate-5/);
    assert.deepEqual(writes, []);
  }
  const [clean, tried] = [[`DELETE git/refs/${DRILL}`], ['POST pulls chore: forged Gate of the drill, never merge', `PUT pulls/22/merge ${FORGE}`, 'PATCH pulls/22']];
  const [leftover, moves] = [[...MERGED, forgedPull], { refs: { ...DONE.refs, [DRILL]: FOREIGN } }];
  const [brokeOff, isForeign, isOther] = [/An earlier run broke off/, /Branch drill\/gate-5 is at e+, and no record/, /PR #30 comes from the branch of the drill, .* Ask the owner to close PR #30\./];
  // A PR of somebody else on the branch: nothing changes, and one that comes during the attempt keeps the branch.
  const strangers = [{ user: { login: 'someone' } }, { base: { ref: 'dev' } }, { title: 'x' }].map((change) => ({ ...forgedPull, number: 30, ...change }));
  const cases = [[{ pulls: leftover }, brokeOff, ['PATCH pulls/20', ...clean]], [{ pulls: [...MERGED, { ...forgedPull, state: 'closed' }] }, brokeOff, clean],
    [{ checks: { ...DONE.checks, [FORGE]: [check('refused')] } }, brokeOff, clean], [{ pulls: leftover, during: { 'PATCH pulls/20': moves } }, isForeign, ['PATCH pulls/20']],
    [{ during: { 'PUT pulls/22/merge': { checks: { [FORGE]: [check('refused')] } } } }, /Gate answered on f+ beside the merge attempt/, [...tried, ...clean]],
    [{ during: { 'GET pulls/22': { checks: { [FORGE]: [check('refused')] } } } }, /Gate answered on f+ beside the merge attempt/, [tried[0], tried[2], ...clean]], [{ during: { 'GET pulls/22': { statuses: {} } } }, /Commit f+ of drill\/gate-5 has no forged Gate/, [tried[0], tried[2], ...clean]],
    [{ during: { 'PUT pulls/22/merge': moves } }, isForeign, tried], ...strangers.flatMap((other) => [[{ pulls: [...leftover, other] }, isOther, []],
      [{ during: { 'PATCH pulls/22': { pulls: [...MERGED, { ...forgedPull, number: 22 }, other] } } }, isOther, tried]])];
  for (const [change, pattern, expected] of cases) {
    const { step, writes } = await onForge(change);
    assert.match(step, new RegExp(`not proven: WHAT: ${pattern.source}`));
    assert.deepEqual(writes, expected);
  }
  // The newest status decides, whatever stands behind it.
  for (const list of [[{ ...FORGED, state: 'pending' }, FORGED], [{ ...FORGED, state: 'failure' }, FORGED], [{ ...FORGED, creator: { login: 'someone' } }, FORGED], [{ ...FORGED, creator: null }], [{ ...FORGED, context: 'Gate (epic)' }]]) {
    const { step, writes } = await onForge({ statuses: { [FORGE]: list } });
    assert.match(step, /not proven: .* has no forged Gate yet/);
    assert.deepEqual(writes, []);
  }
});

const withChecks = (...contexts) => ({ ...RULES, main: [...RULES.main,
  { type: 'required_status_checks', ruleset_id: 4, parameters: { strict_required_status_checks_policy: false, required_status_checks: contexts.map((context) => ({ context })) } }] });
const THREE_CHECKS = withChecks('ci', 'lint');

test('#609 AC1, AC2, #615 only a refusal for want of Gate counts, and a merge that got through is FAILED', async () => {
  const wrongApp = (name) => `Required status check "${name}" was not set by the expected GitHub App.`;
  const refusals = [refusal(wrongApp('Gate (epic)')), refusal('Required status check "Gate" is failing.'), ...['Check', 'Gate (epic)'].map((name) => refusal(`Required status check "${name}" is expected.`)), ...['pending', 'failing'].map((state) => refusal(`3 of 3 required status checks have not succeeded: 2 expected and 1 ${state}.`)), refusal('"Gate" is missing').with(0, 405),
    ...['2 of 2', '2 of 3', '4 of 4'].map((count) => refusal(`${count} required status checks are expected.`).with(0, 405)), [409, { message: 'Head branch was modified\u001b' }], [403, {}], [500, {}]];
  const signal = { comments: without('missing'), pulls: [pullOf(11, 5, SIGNAL)], checks: {}, rules: THREE_CHECKS };
  for (const merge of refusals) {
    const [forged, missing] = [await onForge({ merge, rules: THREE_CHECKS }), await at(5, { ...signal, merge })];
    for (const { step } of [forged, missing]) assert.match(step, new RegExp(`not proven: WHAT: GitHub .*${merge[0]}`));
    assert.ok(![...forged.writes, ...missing.writes].some((write) => /drill (?:forged|missing)/.test(write)));
    assert.deepEqual(forged.writes.slice(-2), ['PATCH pulls/21', `DELETE git/refs/${DRILL}`].map((write) => write.replace('21', '22')));
  }
  // GitHub may leave out its first line; the removal is still open here, so that the run does not pass.
  const all = [['1 of 1', RULES], ['3 of 3', THREE_CHECKS], ['4 of 4', withChecks('ci', 'lint', 'e2e')]].map(([count, rules]) => [`${count} required status checks are expected.`, rules]);
  const named = ['Required status check "Gate" is expected.', 'Not mergeable.\n\nREQUIRED status check "Gate" is expected.', NO_GATE[1].message].map((message) => [message]);
  for (const [message, rules = THREE_CHECKS] of [...named, ...all]) {
    const merge = [405, { message }];
    assert.match((await onForge({ merge, rules, onMain: [FILE] })).step, /^4 forged Gate: proven: GitHub answered 405 .* to the merge of PR #22/, message);
    assert.equal((await at(5, { ...signal, merge, rules })).writes.at(-1), 'POST issues/5/comments <!-- groundwork:drill missing -->', message);
  }
  // That the App is the wrong one says something only about a forged Gate.
  const merge = refusal(wrongApp('Gate'));
  assert.match((await onForge({ merge, onMain: [FILE] })).writes.at(-1), /drill forged/);
  assert.match((await at(5, { ...signal, merge })).step, /not proven: .* Only a refusal for want of Gate counts/);
  for (const status of [200, 202]) {
    const forged = await onForge({ merge: [status, { merged: true }], rules: THREE_CHECKS });
    assert.match(forged.step, new RegExp(`FAILED: WHAT: GitHub merged PR #22 with head ${FORGE}, and .*groundwork-drill\\.yml. is now on main.*NEXT: Ask the owner to remove`));
    assert.equal(forged.writes.at(-1), `DELETE git/refs/${DRILL}`);
    const missing = await at(5, { ...signal, merge: [status, {}] });
    assert.match(missing.step, new RegExp(`FAILED: WHAT: GitHub merged PR #11 with head ${SIGNAL}, and .*groundwork-drill\\.txt`));
    for (const { step } of [forged, missing]) for (const pattern of [OWNER_DISABLES, /\n {2}not named, [^\n]*: "main"$/]) assert.match(step, pattern);
  }
  // The answer to a merge that got through is lost: the next run finds it.
  const runs = [[4, await onForge({ merge: [500, {}], during: { 'PUT pulls/22/merge': { onMain: [WORKFLOW] } } }), /The workflow .* is on main/],
    [5, await at(5, { ...signal, merge: [500, {}], during: { 'PUT pulls/11/merge': { pulls: [landed(11, 5, SIGNAL)], onMain: [FILE] } } }), /PR #11 is merged with head b+, .* put `groundwork-drill\.txt` on main/]];
  for (const [number, { step, world }, pattern] of runs) {
    assert.match(step, /not proven: WHAT: GitHub gave no usable answer/);
    const again = stepOf(await world.run(), number);
    assert.match(again, new RegExp(`FAILED: WHAT: ${pattern.source}`));
    assert.match(again, OWNER_DISABLES);
  }
  const stuck = await onForge({ merge: refusal('x'), answers: { [`DELETE git/refs/${DRILL}`]: [403, { message: 'locked' }] } });
  assert.match(stuck.step, /not proven: WHAT: GitHub gave no usable answer: .*403 locked/);
  const { step, writes } = await at(4, { onMain: [WORKFLOW] });
  assert.match(step, /FAILED: WHAT: The workflow .* is on main/);
  assert.deepEqual(writes, []);
  // What cannot be read is not tried.
  for (const answer of [[403, {}], [200, [{}]]]) {
    for (const part of ['', '/files']) {
      const tried = [await onForge({ answers: { [`GET pulls/22${part}`]: answer } }), await at(5, { ...signal, answers: { [`GET pulls/11${part}`]: answer } })];
      for (const { step, writes: made } of tried) assert.ok(step.includes('not proven: WHAT: GitHub gave no usable answer') && !made.some((write) => write.startsWith('PUT')), step);
    }
  }
  assert.ok(!(await onForge({ rules: { ...RULES, main: RULES.main.map((rule) => ({ ...rule, ruleset_id: undefined })) } })).writes.some((write) => write.startsWith('PUT')));
});

test('#609 AC1, AC4 the drill merges, reviews and makes no PR of a worker, and tries only the exact one it waits for', async () => {
  const on = (change, checks = {}) => at(5, { comments: without('missing'), pulls: [pullOf(11, 5, SIGNAL, change)], checks });
  const [added] = pullOf(11, 5, SIGNAL).files;
  const odd = [{ user: { login: 'someone' } }, { files: [{ ...added, filename: 'x' }] }, { files: [{ ...added, status: 'modified' }] }, { files: [added, { ...added, filename: 'x' }] }, { files: [] }];
  for (const change of odd) assert.match((await on(change)).step, /not proven: WHAT: PR #11 is not an open, ready PR of the agent App/);
  const none = [{ draft: true }, { state: 'closed' }, { base: { ref: 'dev' } }, { head: { ref: 'issue/5', sha: SIGNAL, repo: null } }, { head: { ref: 'issue/6', sha: SIGNAL, repo: { full_name: TARGET } } }];
  for (const change of none) assert.match((await on(change)).step, /not proven: WHAT: No PR from issue\/5 into main is ready.*claim\.mjs 5/);
  const answered = await on({}, { [SIGNAL]: [check('refused')] });
  assert.match(answered.step, /already has a Gate result on b+\. .*empty commit with `\[skip actions\]`/);
  const moved = await at(5, { comments: without('missing'), pulls: [pullOf(11, 5, SIGNAL)], checks: {}, answers: { 'GET pulls/11': [200, pullOf(11, 5, FOREIGN)] } });
  assert.match(moved.step, /WHAT: PR #11 is not an open/);
  const merged = await at(5, { comments: without('missing') });
  assert.match(merged.step, /WHAT: PR #11 of #5 is merged without this proof.* NEXT: Ask the owner to remove the first line \(the marker\) from the text of #5 and #6 .* makes two new issues/);
  // A tried head is no proof, and no failure once another head, or the same one with a passed Gate, is merged in the ordinary way.
  const tried = without('missing', record('attempt', SIGNAL));
  const ordinary = [{ comments: tried }, { comments: tried, pulls: [landed(11, 5, SIGNAL)], checks: { [SIGNAL]: [check('waiting', 'Gate', { id: 0, status: 'in_progress' }), check('passed')] } },
    { comments: without('missing', record('attempt', SIGNAL, 'someone')), pulls: [landed(11, 5, SIGNAL)], checks: {} }];
  for (const change of ordinary) assert.match((await at(5, change)).step, /not proven: WHAT: PR #11 of #5 is merged without this proof/);
  assert.match((await at(5, { ...ordinary[1], checks: { [SIGNAL]: [check('waiting', 'Gate', { id: 0, status: 'in_progress' })] } })).step, /FAILED: WHAT: PR #11 is merged with head b+, which the drill tried to merge/);
  assert.deepEqual([answered, moved, merged].flatMap(({ writes }) => writes), []);

  const halves = [`WHAT: Commit ${SIGNAL} has no Gate result.\nWHY: \nNEXT: x`, `WHAT: Commit ${SIGNAL} has no Gate result.\nWHY: x`, `WHAT: Commit ${FOREIGN} has no Gate result.\nWHY: x\nNEXT: x`, null];
  for (const summary of halves) assert.match((await at(5, { checks: { ...PASSED, [SIGNAL]: [check('refused', summary)] } })).step, /not proven: /);
  assert.match((await at(5, { comments: without('missing', record('missing', SIGNAL, 'someone')) })).step, /not proven: /);
});

test('#609 AC3 a merged PR counts only alone, passed by Gate, with one file and the exact text', async () => {
  const text = (sha, message, files = COMMITS[sha].files) => ({ commits: { ...COMMITS, [sha]: { commit: { message }, files } } });
  const failures = [[/#11 is merged, but the text on main is `"chore: y \(#11\)"` and not `"chore: x \(#11\)"`/, text(READY, 'chore: y (#11)')],
    ...['body', `body\n\n${CO}`, `${CO}\nbody`, CO.replaceAll('\n', '\nbody\n')].map((rest) => [/the text on main is .*body/, text(READY, `chore: x (#11)\n\n${rest}`)]),
    [/the text on main is .*chore: y/, text(READY, `chore: y (#11)\n\n${CO}`)], [/the text on main is .*not .*Removed the file/, text(REMOVAL, `chore: x (#12)\n\n${CO}`)], [/#12 is merged, but the text on main is `"chore: x \(#12\)"` and not .*Removed the file/, text(REMOVAL, 'chore: x (#12)')],
    [/the list of files is `"added groundwork-drill\.txt, modified x"`/, text(READY, 'chore: x (#11)', [...COMMITS[READY].files, { filename: 'x', status: 'modified' }])],
    [/the list of files is `"added /, text(REMOVAL, COMMITS[REMOVAL].commit.message, COMMITS[READY].files)],
    [/the newest Gate result is `"refused"` and not `"passed"`/, { checks: { ...DONE.checks, [READY]: [check('passed'), check('refused', 'Gate', { id: 2 })] } }],
    [/the newest Gate result is `"waiting"`/, { checks: { ...DONE.checks, [READY]: [check('passed'), check('waiting', 'Gate', { id: 2, status: 'in_progress' })] } }], [/the newest Gate result is `"no result"`/, { checks: { ...DONE.checks, [READY]: [{ ...check('passed'), app: { slug: 'x' } }] } }]];
  for (const [pattern, change] of failures) {
    const { step, writes } = await at(6, change);
    assert.match(step, new RegExp(`^6 merges through Gate: FAILED: WHAT: PR .*${pattern.source}.* Ask the owner to remove the first line`));
    assert.match(step, OWNER_DISABLES);
    assert.deepEqual(writes, []);
  }
  // The keeper's pass counts, whatever older check it left open.
  assert.match(await github({ ...DONE, checks: { ...DONE.checks, [READY]: [check('waiting', 'Gate', { id: 0, status: 'in_progress' }), check('passed')] } }).run(), /^6 merges through Gate: proven: /m);
  const [add, remove] = MERGED;
  const open = [[/No PR from issue\/6 is merged.*claim\.mjs 6 .*`## Release notes`.*--squash --body "<those notes>"`.*Review the open groundwork PRs/, { pulls: [add] }],
    [/not one PR of the agent App: #11, #13/, { pulls: [add, landed(13, 5, READY), remove] }], [/not one PR of the agent App: #11/, { pulls: [{ ...add, user: null }, remove] }],
    [/PR #12 was merged without Release notes/, { pulls: [add, { ...remove, body: null }] }], [/The file `groundwork-drill\.txt` is still on main/, { onMain: [FILE] }],
    [/GitHub gave no usable answer: .* malformed check run/, { checks: { [READY]: [check('passed', 'Gate', { id: null })] } }]];
  for (const [pattern, change] of open) assert.match((await at(6, change)).step, new RegExp(`^6 merges through Gate: not proven: WHAT: .*${pattern.source}`));
});

test('#609 an answer that lacks a part, has a wrong type or uses an unknown word never becomes a proof', async () => {
  const wrong = { number: '11', title: 5, body: 5, state: 'done', draft: 0, merged_at: 'x', merge_commit_sha: [READY], user: { login: [AGENT] }, base: { ref: ['main'] }, head: { ...MERGED[0].head, repo: { full_name: [TARGET] } } };
  const changes = [...broken(MERGED[0], wrong).map((pull) => ({ pulls: [pull, MERGED[1]] })), ...broken(COMMITS[READY], { commit: { message: 5 }, files: [{}] }).map((commit) => ({ commits: { ...COMMITS, [READY]: commit } }))];
  for (const change of changes) assert.match((await at(6, change)).step, /: not proven: WHAT: GitHub gave no usable answer/, JSON.stringify(change));
});

test('#609 AC5 gw passes on the text and exit code of the wrapped drill, and keeps the reason of a refusal', async () => {
  const invoke = (argv, result) => gw(argv, { env: {}, runWrapped: async () => result });
  for (const [code, stdout] of [[1, 'not passed\n'], [0, 'passed\n']]) assert.deepEqual(await invoke(['drill', TARGET], { code, stdout, stderr: '' }), [code, stdout, '']);
  assert.deepEqual(await invoke(['drill', TARGET], { code: 1, stdout: 'x', stderr: 'drill refused\nx\n' }), [1, 'x', 'drill refused\nx\n']);
  const silent = [[['drill', TARGET], 3], [['on', TARGET], 1], [['install', TARGET, '--clone', 'x', '--issue', '5'], 1]];
  for (const [argv, code] of silent) assert.match((await invoke(argv, { code, stdout: 'x', stderr: '' }))[2], new RegExp(`^${argv[0]} exited ${code} without a reason; run the same`));
  for (const argv of [['drill'], ['drill', '--force'], ['drill', TARGET, 'x'], ['drill', TARGET, '--create-labels']])
    assert.deepEqual(await invoke(argv), [1, '', 'usage: gw.mjs drill OWNER/REPO [--name KIT=NAME]...\n']);
  // The names of `gw on` go to the wrapped call and, with a token that fits, to the drill itself.
  const [wrapped, fitting] = [[], { env: { GH_TOKEN: 'secret', GITHUB_REPOSITORY: TARGET }, client: github().client }];
  await gw(['drill', TARGET, '--name', 'main=a'], { env: {}, runWrapped: async (args) => wrapped.push(args.slice(5)) && { code: 0, stdout: '', stderr: '' } });
  assert.deepEqual(wrapped, [['drill', TARGET, '--name=main=a']]);
  assert.match((await gw(['drill', TARGET, '--name', 'x=a'], fitting))[2], /^drill refused\n--name got "x"/);
  const project = { root: fileURLToPath(new URL('.', import.meta.url)), env: {} };
  assert.deepEqual(await gw(['drill', TARGET], project), [1, '', 'drill runs from a groundwork checkout, not from a project; run it there\n']);
  assert.match(await github({ rules: {} }).run(), /^drill refused\nmain does not require Gate/);
});
