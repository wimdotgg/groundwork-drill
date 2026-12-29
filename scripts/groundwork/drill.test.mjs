import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClient } from '../lib/github.mjs';
import { validateIssueSyntax } from '../lib/issue-model.mjs';
import { isForWantOfGate, runDrill } from './drill.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const [AGENT, KEEPER, TARGET, BASE] = ['wimdotgg-agent[bot]', 77, 'acme/shop', '/repos/acme/shop'];
const [MAIN, TAG] = ['a'.repeat(40), 'tags/v0.0.0-groundwork-drill'];
const RULE = [422, { message: 'Repository rule violations found\n\nCannot create ref due to creations being restricted.' }];
// What GitHub really answers to a tag that a rule forbids: it names no rule (#222, #401, #419).
const BARE = [422, { message: 'Reference update failed' }];
const LATER_NAMES = ['3 epic branches', '4 forged Gate', '5 missing signal', '6 merges through Gate'];
const LATER = LATER_NAMES.map((name) => `${name}: not proven: needs drill 2\n`).join('');
const LATER_STEPS = LATER_NAMES.map((name) => ({ name, run: () => ({ state: 'not proven', detail: 'needs drill 2' }) }));
const MISSING_LATER = `${LATER_NAMES.join(', ')}\nGate may judge pull requests from before On already, but nobody takes them on before this command prints "passed"`;
const MAIN_RULES = [{ type: 'pull_request', parameters: { allowed_merge_methods: ['squash'] } },
  { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'Gate', integration_id: KEEPER }] } }];
const tagRuleset = (change = {}) => ({ id: 1, name: 'groundwork-release-tag-creation', target: 'tag', enforcement: 'active', current_user_can_bypass: 'never',
  conditions: { ref_name: { include: ['refs/tags/v*'], exclude: [] } }, rules: [{ type: 'creation' }], ...change });
const LOCKED_TAGS = tagRuleset({ id: 2, name: 'groundwork-release-tag-immutability', rules: [{ type: 'deletion' }] });
const BRANCHES = ['main', 'epic-branches', 'issue-branches'].map((kit, index) => ({ id: index + 10, name: `groundwork-${kit}`, target: 'branch', enforcement: 'active', current_user_can_bypass: 'never' }));
const configFile = (issueTypeLabels) => ({ encoding: 'base64', content: Buffer.from(JSON.stringify({ issueTypeLabels })).toString('base64') });

/** GitHub as far as the drill needs it. `answers` replaces one route, `writes` holds every request that is no read. */
function github(change = {}) {
  const world = { login: AGENT, rulesets: [tagRuleset(), LOCKED_TAGS, ...BRANCHES], main: MAIN_RULES,
    types: [{ name: 'Chore', is_enabled: true }], labels: ['size:S'], config: configFile({}),
    refs: { 'heads/main': MAIN }, issues: [], comments: [], answers: {}, writes: [], ...change };
  const found = (value) => (value === undefined ? [404, { message: 'Not Found' }] : [200, value]);
  const create = (list, item) => [201, list[list.push(item) - 1]];
  const refOf = (sha) => sha && { object: { sha } };
  const routes = [
    [/^POST \/graphql$/, () => [200, { data: { viewer: { login: world.login } } }]],
    [/^GET \/users\/wimdotgg-agent%5Bbot%5D$/, () => [200, { id: 1 }]],
    [/^GET \/apps\/wimdotgg-release$/, () => [200, { id: KEEPER }]],
    [/^GET (?:.*)\/rules\/branches\/main$/, () => [200, world.main]],
    [/^GET (?:.*)\/rulesets$/, () => [200, world.rulesets.map(({ id, name, target }) => ({ id, name, target }))]],
    [/^GET (?:.*)\/rulesets\/(\d+)$/, ([, id]) => found(world.rulesets.find((ruleset) => ruleset.id === Number(id)))],
    [/^GET (?:.*)\/issue-types$/, () => [200, world.types]],
    [/^GET (?:.*)\/contents\/\.github\/groundwork\/config\.json$/, () => [200, world.config]],
    [/^GET (?:.*)\/labels\/(.+)$/, ([, name]) => found(world.labels.map((name) => ({ name })).find((item) => item.name === decodeURIComponent(name)))],
    [/^GET (?:.*)\/issues$/, (_, body, query) => [200, world.issues.filter(({ state = 'open' }) => [state, 'all'].includes(query.get('state') ?? 'open'))]],
    [/^POST (?:.*)\/issues$/, (_, { type, labels, ...issue }) => create(world.issues, { ...issue, number: world.issues.length + 5, user: { login: AGENT },
      state: 'open', state_reason: null, type: type ? { name: type } : null, labels: labels.map((name) => ({ name })) })],
    [/^GET (?:.*)\/issues\/\d+\/comments$/, () => [200, world.comments]],
    [/^POST (?:.*)\/issues\/\d+\/comments$/, (_, { body }) => create(world.comments, { user: { login: AGENT }, body })],
    [/^GET (?:.*)\/git\/ref\/(.+)$/, ([, ref]) => found(refOf(world.refs[ref]))],
    [/^POST (?:.*)\/git\/refs$/, (_, { ref, sha }) => (ref.includes('tags/') && !world.letsTagsThrough ? RULE : [201, refOf(world.refs[ref.slice(5)] = sha)])],
  ];
  const answer = (method, { pathname: route, searchParams }, body) => {
    const key = `${method} ${route}`;
    const own = world.answers[`${key} ${body?.ref ?? ''}`.trim()];
    if (own) return own;
    const [pattern, handle] = routes.find(([candidate]) => candidate.test(key)) ?? assert.fail(`no route for ${key}`);
    return handle(pattern.exec(key), body, searchParams);
  };
  const fetchImpl = async (url, { method, body }) => {
    const [route, json] = [new URL(url), body && JSON.parse(body)];
    const isWrite = method !== 'GET' && route.pathname !== '/graphql';
    if (isWrite) world.writes.push(`${method} ${route.pathname.replace(BASE, '')} ${json.ref ?? json.title ?? json.body.split('\n')[0]}`);
    const [status, data] = answer(method, route, json);
    return new Response(data === undefined ? null : JSON.stringify(data), { status });
  };
  world.run = (names) => runDrill({ target: TARGET, names }, { client: createClient({ env: {}, token: 't', fetchImpl }), root }, LATER_STEPS);
  return world;
}

const ISSUE_WRITES = ['POST /issues chore: add groundwork-drill.txt', 'POST /issues chore: remove groundwork-drill.txt'];
const [TAG_WRITE, REFUSAL] = [`POST /git/refs refs/${TAG}`, 'A repository rule refused to create the tag `v0.0.0-groundwork-drill`.'];
const stepOf = (text, number) => new RegExp(`^${number} .*(?:\n  .*)*`, 'm').exec(text)[0];
const record = (step, text, login = AGENT) => ({ user: { login }, body: `<!-- groundwork:drill ${step} -->\n${text}` });
const refuses = async (change, pattern) => {
  const world = github(change);
  await assert.rejects(world.run(), pattern);
  assert.deepEqual(world.writes, []);
};

describe('gw drill', () => {
  test('#605 a refused merge is for want of Gate only when it names Gate or expects every check of main', () => {
    const many = (count) => `Repository rule violations found\n\n${count} required status checks are expected.`;
    for (const [message, checks] of [['Required status check "Gate" is expected.', 4], [many('1 OF 1'), 1], [many('3 of 3'), 3], [many('4 of 4'), 4]])
      assert.ok(isForWantOfGate(message, checks), message);
    const others = [[many('2 of 3'), 3], [many('2 of 3'), 2], [many('2 of 2'), 3], [many('4 of 4'), 3], [many('13 of 3'), 3], ['3 of 3 required status checks have failed.', 3], ['Required status check "Gate" is failing.', 1], [null, 3], [[many('3 of 3')], 3]];
    for (const [message, checks] of others) assert.ok(!isForWantOfGate(message, checks), `${message} ${checks}`);
  });

  test('a first run proves steps 1 and 2 and never says passed; a second one reads it back and writes nothing', async () => {
    const world = github();
    const { text, isDone } = await world.run();
    assert.equal(text, `gw drill acme/shop
1 issues: proven: #5 adds groundwork-drill.txt, #6 removes it
2 tag: proven: a repository rule refused to create the tag v0.0.0-groundwork-drill
${LATER}not passed, missing: ${MISSING_LATER}\n`);
    assert.deepEqual([isDone, world.writes], [false, [...ISSUE_WRITES, TAG_WRITE, 'POST /issues/5/comments <!-- groundwork:drill tag -->']]);
    assert.deepEqual(world.refs, { 'heads/main': MAIN });
    for (const { type, labels, body } of world.issues) {
      assert.deepEqual([type, labels, validateIssueSyntax({ type: 'Chore', body }).errors], [{ name: 'Chore' }, [{ name: 'size:S' }], []]);
    }
    world.writes = [];
    for (const issue of world.issues) issue.state = 'closed';
    const again = await world.run();
    const earlier = 'an earlier run was refused the tag v0.0.0-groundwork-drill by a repository rule, and such a rule is in force now';
    assert.equal(again.text, text.replace('a repository rule refused to create the tag v0.0.0-groundwork-drill', earlier));
    // The record counts only while the live rule holds.
    world.rulesets[0] = tagRuleset({ enforcement: 'disabled' });
    await assert.rejects(world.run(), /not proven that the agent App cannot create/);
    assert.deepEqual([again.isDone, world.writes], [false, []]);
  });

  test('nothing is written with another token or before the rules are seen to hold', async () => {
    await refuses({ login: 'owner' }, /belongs to owner, not to wimdotgg-agent\[bot\]/);
    await refuses({ main: [] }, /main does not require Gate .*; import/);
    await refuses({ rulesets: BRANCHES }, /it is not proven that the agent App cannot create .*; import/);
  });

  test('a read that is denied or malformed refuses before any write', async () => {
    const reads = ['rulesets/1', 'labels/size%3AS', 'issue-types', 'issues', 'git/ref/heads/main'];
    for (const read of reads) await refuses({ answers: { [`GET ${BASE}/${read}`]: [403, { message: 'no\u001b' }] } }, /wrote nothing.*403 no\\u001b"; check/);
    for (const [read, data = [{}]] of [['rulesets/1'], ['issue-types'], ['issues'], ['git/ref/heads/main', {}]]) await refuses({ answers: { [`GET ${BASE}/${read}`]: [200, data] } }, /wrote nothing/);
    await refuses({ refs: {} }, /the project has no branch main/);
    for (const config of [{ encoding: 'none', content: '' }, configFile(['Chore']), configFile({ 0: 'Chore', x: 5 }), { ...configFile({ 0: 'Chore' }), encoding: 'x' }])
      await refuses({ types: [], labels: ['size:S', '0'], config }, /config\.json of the project cannot be read/);
  });

  test('#605 an answer that lacks a part, has a wrong type or uses an unknown word never becomes a proof', async () => {
    const world = { types: [], labels: ['size:S', 'chore'], config: configFile({ chore: 'Chore' }) };
    const made = github(world);
    await made.run();
    const { issues: [add, remove], comments: [good] } = made;
    const broken = (item, wrong) => Object.entries(wrong).flatMap(([key, value]) => [{ ...item, [key]: undefined }, { ...item, [key]: value }]);
    const badIssues = [...broken(add, { number: '5', user: {}, body: 5, state: 'done', state_reason: 'lost', type: 'Chore', labels: [...add.labels, {}] }), { ...add, pull_request: 0 }];
    const answers = (route, ...answer) => ({ answers: { [route.replace(' ', ` ${BASE}/`)]: answer } });
    const rows = [[1, { issues: [remove], ...answers('POST issues', 201, { ...add, user: { login: 'someone' } }) }], [1, { issues: [add, { ...remove, number: add.number }] }],
      ...badIssues.flatMap((issue) => [[1, { issues: [issue, remove] }], [1, { issues: [remove], ...answers('POST issues', 201, issue) }]]),
      [1, answers('POST issues', 201, add)], [1, answers('GET labels/size%3AS', 200, { name: ['size:S'] })],
      ...[null, ...broken(good, { user: {}, body: [good.body] })].map((comment) => [2, { comments: [good, comment] }]),
      ...[null, {}, RULE[1].message, { message: [RULE[1].message] }].map((data) => [2, answers(`POST git/refs refs/${TAG}`, 422, data)]),
    ];
    for (const [step, change] of rows) {
      const outcome = await github({ ...world, ...change }).run().then(({ text }) => stepOf(text, step), ({ message }) => message);
      assert.match(outcome, /^\d .*: not proven: |wrote nothing|has no label/, JSON.stringify(change));
    }
  });

  test('without native types the one label for Chore stands in, and a missing label refuses', async () => {
    const world = github({ types: [{ name: 'Chore', is_enabled: false }], labels: ['size:S', 'a/b'], config: configFile({ 'a/b': 'Chore', bug: 'Bug' }) });
    assert.match((await world.run()).text, /^1 issues: proven/m);
    assert.deepEqual(world.issues.map(({ type, labels }) => [type, labels.map(({ name }) => name)]), Array(2).fill([null, ['size:S', 'a/b']]));
    await refuses({ labels: [] }, /no label "size:S"; run `node scripts\/gw\.mjs on acme\/shop --create-labels`/);
    await refuses({ types: [], config: configFile({ 'kind/chore': 'Chore' }) }, /no label "kind\/chore"; create it/);
    for (const map of [undefined, {}, { a: 'Chore', b: 'Chore' }]) await refuses({ types: [], config: configFile(map) }, /no issue type Chore, and .* maps [02] labels to it; map exactly one/);
  });

  test('an issue is taken over only from the agent App by its marker, and counts only as one small Chore in good order', async () => {
    const made = github();
    await made.run();
    const [add, remove] = made.issues;
    const others = [{ ...add, number: 1, user: { login: 'x' } }, { ...add, number: 2, pull_request: {} }, { ...add, number: 3, body: `setup\n${add.body}` }];
    const world = github({ issues: [...others, add] });
    assert.match((await world.run()).text, /#5 adds .*, #9 removes it/);
    assert.deepEqual(world.writes.slice(0, 1), [ISSUE_WRITES[1]]);
    const dropped = { ...add, state: 'closed', state_reason: 'not_planned' };
    const cases = [
      [/: #5 does not have the type Chore: set it; then rerun$/, [{ ...add, type: null }, remove]],
      [/: #6 no longer has the text that the drill gave it: restore it from its edit history;/, [add, { ...remove, body: remove.body.replace('made this', 'edited this') }]],
      [/: #5 was closed as not planned: reopen it; #6 lacks the label size:S: add it; then rerun$/, [dropped, { ...remove, labels: [] }]],
      [/: #5, #7 have the same marker: the owner closes the extra ones as not planned;/, [add, remove, { ...add, number: 7 }]],
    ];
    for (const [pattern, issues] of cases) {
      const { run, writes } = github({ issues });
      assert.match(stepOf((await run()).text, 1), new RegExp(`^1 issues: not proven${pattern.source}`));
      assert.equal(writes[0], TAG_WRITE);
    }
    const settled = github({ issues: [dropped, { ...remove, body: remove.body.replaceAll('\n', '\r\n') }, { ...add, number: 7 }, { ...dropped, number: 8, state_reason: 'duplicate' }] });
    assert.match((await settled.run()).text, /^1 issues: proven: #7 adds .*, #6 removes it$/m);
    const denied = github({ answers: { [`POST ${BASE}/issues`]: [403, { message: 'no\u001b' }] } });
    assert.match((await denied.run()).text, /1 issues: not proven: .*403 no\\u001b"; rerun\n2 tag: not proven: needs step 1\n/);
    assert.deepEqual(denied.writes, ISSUE_WRITES.slice(0, 1));
  });

  test('a tag that exists stays FAILED with the live ruleset named, and only a refusal by a rule is proven', async () => {
    const world = github({ letsTagsThrough: true });
    const wayBack = /"groundwork-release-tag-creation" to Disabled at https:\/\/github\.com\/acme\/shop\/settings\/rules, .* runs Look again/;
    for (const how of ['was created', 'exists']) {
      const step = stepOf((await world.run()).text, 2);
      assert.match(step, new RegExp(`FAILED: the tag v0\\.0\\.0-groundwork-drill ${how}.*tag workflow .* may have started.*"groundwork-release-tag-immutability" has to be Disabled`));
      assert.match(step, wayBack);
    }
    assert.equal(world.writes.filter((write) => write === TAG_WRITE).length, 1);
    assert.match(stepOf((await github({ refs: { ...world.refs }, comments: [record('tag', REFUSAL)] }).run()).text, 2), /FAILED/);
    for (const answer of [[422, { message: 'Reference already exists' }], [403, { message: 'Resource\u001b' }], [500, {}], [200, RULE[1]], [202, RULE[1]]]) {
      const { text } = await github({ answers: { [`POST ${BASE}/git/refs refs/${TAG}`]: answer } }).run();
      assert.match(stepOf(text, 2), new RegExp(`^2 tag: not proven: .*${answer[0]}`));
      assert.ok(text.endsWith(`not passed, missing: 2 tag, ${MISSING_LATER}\n`) && !text.includes('\u001b'));
    }
    const unread = github({ answers: { [`GET ${BASE}/git/ref/${TAG}`]: [403, {}] }, comments: [record('tag', REFUSAL)] });
    assert.match(stepOf((await unread.run()).text, 2), /not proven/);
    assert.ok(!unread.writes.includes(TAG_WRITE));
    // A record of somebody else or in other words proves nothing: the rule is tried again.
    const foreign = github({ comments: [record('tag', 'No rule refused the tag.'), record('tag', REFUSAL, 'someone')] });
    await foreign.run();
    assert.ok(foreign.writes.includes(TAG_WRITE));
  });

  test('#419 the refusal without a reason counts only word for word, while the live rule binds the agent App and the tag is absent after it', async () => {
    const [post, get] = [`POST ${BASE}/git/refs refs/${TAG}`, `GET ${BASE}/git/ref/${TAG}`];
    const CONCLUDED = 'GitHub refused the tag `v0.0.0-groundwork-drill` and named no rule: that a rule did it is concluded from the live ruleset.';
    const world = github({ answers: { [post]: BARE } });
    const said = [stepOf((await world.run()).text, 2), stepOf((await world.run()).text, 2)];
    assert.deepEqual(said.map((step) => /^2 tag: proven: .*named no rule.* concluded from the live ruleset/.test(step)), [true, true], said.join());
    assert.deepEqual([world.comments.map(({ body }) => body.split('\n')[1]), world.writes.filter((write) => write === TAG_WRITE).length], [[CONCLUDED], 1]);
    const others = [[403, BARE[1]], [409, BARE[1]], [500, BARE[1]], ...['Reference update failed.', 'reference update failed', ' Reference update failed', '', null, undefined, [BARE[1].message]].map((message) => [422, { message }]), [422, BARE[1].message]];
    // The tag is absent before the attempt; after it only a clear 404 says so.
    const after = (answer) => { let reads = 0; return { [post]: BARE, get [get]() { return reads++ === 0 ? [404, {}] : answer; } }; };
    const unproven = [...others.map((answer) => ({ [post]: answer })), ...[[403, {}], [500, {}], [200, {}], [200, { object: { sha: 7 } }]].map(after)];
    for (const answers of unproven) {
      const doubtful = github({ answers });
      assert.match(stepOf((await doubtful.run()).text, 2), /^2 tag: not proven: /);
      assert.deepEqual(doubtful.comments, []);
    }
    assert.match(stepOf((await github({ answers: after([200, { object: { sha: MAIN } }]) }).run()).text, 2), /^2 tag: FAILED: the tag .* is there although GitHub refused it/);
    for (const change of [{ current_user_can_bypass: undefined }, { current_user_can_bypass: 'always' }, { enforcement: 'evaluate' }, { conditions: { ref_name: { include: ['refs/tags/x*'], exclude: [] } } }])
      await refuses({ answers: { [post]: BARE }, rulesets: [tagRuleset(change), LOCKED_TAGS, ...BRANCHES], comments: [record('tag', CONCLUDED)] }, /it is not proven that the agent App cannot create/);
  });

  test('#605 only a ruleset with the prefix and a name of this run is named to Disabled, any other stays on', async () => {
    const world = github({ letsTagsThrough: true, rulesets: [tagRuleset({ name: 'groundwork-old' }), LOCKED_TAGS, { ...LOCKED_TAGS, id: 3, name: 'shop "tags"' }, ...BRANCHES] });
    const step = stepOf((await world.run()).text, 2);
    assert.match(step, /tag, for which "groundwork-release-tag-immutability" has to be Disabled for that moment and for which the project's own "shop \\"tags\\"" has to allow it\n/);
    assert.match(step, /\n {2}way back: the owner sets no ruleset to Disabled, repairs [^\n]*\n {2}not named, because [^\n]* another --name of gw on: "groundwork-old"$/);
    assert.match(stepOf((await world.run(['release-tag-creation=groundwork-old'])).text, 2), /way back: the owner sets "groundwork-old" to Disabled at https:[^\n]*$/);
    // Before the first read: with a foreign token the run would refuse for that instead.
    for (const [pair, pattern] of [['x=a', /--name got "x"/], ['main=-a', /--name cannot use "-a"/]]) await assert.rejects(github({ login: 'owner' }).run([pair]), pattern);
  });
});
