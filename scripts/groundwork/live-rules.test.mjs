import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { GitHubError, createFixtureClient } from '../lib/github.mjs';
import { requireOnRules } from './live-rules.mjs';

const [BASE, KEEPER, HOSTILE] = ['/repos/acme/shop', 77, 'shop "tags"\u001b[2J'];
const [MAIN, LIST, DETAIL] = ['rules/branches/main?per_page=100', 'rulesets?includes_parents=true&per_page=100', 'rulesets/1'].map((route) => `GET ${BASE}/${route}`);

// Every part that GitHub sent for the drill repository on 2026-12-28, but for links, dates and node ids. The list lacks the last three of a tag ruleset.
const gateRule = (check = {}, strict = true) => ({ type: 'required_status_checks', ruleset_id: 3, parameters: { do_not_enforce_on_create: false,
  strict_required_status_checks_policy: strict, required_status_checks: [{ context: 'Gate', integration_id: KEEPER, ...check }] } });
const pullRule = (...methods) => ({ type: 'pull_request', ruleset_id: 3, parameters: { required_approving_review_count: 0, allowed_merge_methods: methods } });
const tagRuleset = (change = {}) => ({ id: 1, name: HOSTILE, target: 'tag', source_type: 'Repository', source: 'acme/shop', enforcement: 'active',
  conditions: { ref_name: { exclude: [], include: ['refs/tags/v*'] } }, rules: [{ type: 'creation' }], current_user_can_bypass: 'never', ...change });
const branchRuleset = (change = {}) => ({ id: 10, name: 'groundwork-main', target: 'branch', enforcement: 'active', current_user_can_bypass: 'never', ...change });
const refNames = (include, exclude) => ({ conditions: { ref_name: { include, exclude } } });
const GOOD_MAIN = [{ type: 'deletion', ruleset_id: 3, ruleset_source: 'acme/shop', ruleset_source_type: 'Repository' }, gateRule(), pullRule('squash')];
const ok = (data) => ({ status: 200, data });
const withPart = (answer, [key, ...rest], value) => Object.assign(structuredClone(answer), { [key]: rest.length > 0 ? withPart(answer[key], rest, value) : value });

/** `answers` replaces single routes. Only the details of tag rulesets and of `branches` are there, so reading another one fails. */
function check({ main = GOOD_MAIN, rulesets = [tagRuleset()], branches = [branchRuleset()], answers = {} } = {}) {
  const details = [...rulesets.filter(({ target }) => target === 'tag'), ...branches].map((ruleset) => [`GET ${BASE}/rulesets/${ruleset.id}`, ok(ruleset)]);
  const summaries = [...branches, ...rulesets].map(({ conditions, rules, current_user_can_bypass, ...summary }) => summary);
  const client = createFixtureClient({ [MAIN]: ok(main), [LIST]: ok(summaries), ...Object.fromEntries(details), ...answers });
  return requireOnRules({ client, base: BASE, keeperId: KEEPER, branchNames: ['groundwork-main'] });
}

describe('live rules of On', () => {
  test('the names of the rulesets that hold the release tags come back as they are on GitHub', async () => {
    const rulesets = [tagRuleset(), tagRuleset({ id: 2, name: 'fixed', rules: [{ type: 'deletion' }, { type: 'update' }, { type: 'non_fast_forward' }] }),
      { id: 3, name: 'main', target: 'branch' }, tagRuleset({ id: 5, name: 'off', enforcement: 'disabled' }), tagRuleset({ id: 6, name: 'open', current_user_can_bypass: 'always' }),
      tagRuleset({ id: 4, name: 'all tags', rules: [{ type: 'creation' }, { type: 'deletion' }], ...refNames(['~ALL'], []) })];
    assert.deepEqual(await check({ rulesets }), { checks: 1, creation: [HOSTILE, 'all tags'], deletion: ['fixed', 'all tags'] });
    const more = [gateRule({}, false), gateRule({ context: 'Check' }), ...[1, undefined, 2, 1].map((app) => gateRule({ context: 'ci', integration_id: app }, false))];
    assert.deepEqual(await check({ main: [...GOOD_MAIN, ...more] }), { checks: 5, creation: [HOSTILE], deletion: [] });
  });

  test('a main that lets something else than a squashed pull request with the Gate of the keeper through refuses', async () => {
    for (const rule of [gateRule({ integration_id: 15368 }), gateRule({ context: 'Check' }), gateRule({}, false)])
      await assert.rejects(check({ main: [rule, pullRule('squash')] }), /^Error: main does not require Gate from the keeper's App 77 on an up to date branch; import/);
    for (const rule of [pullRule('squash', 'merge'), pullRule('merge'), pullRule()])
      await assert.rejects(check({ main: [gateRule(), rule] }), /^Error: main does not require a pull request with squash as its only merge method; import/);
  });

  test('a tag rule that does not keep the agent App from every v* tag refuses, without a word of the project', async () => {
    const loose = [{ enforcement: 'evaluate' }, { enforcement: 'disabled' }, { target: 'branch' }, { rules: [{ type: 'update' }] }, { rules: [] },
      refNames([], []), refNames(['refs/tags/x*'], []), refNames(['refs/tags/v*'], ['refs/tags/v0*'])];
    const message = 'it is not proven that the agent App cannot create refs/tags/v*; import the rulesets of `gw on` first, then rerun';
    for (const rulesets of [[], ...loose.map((change) => [tagRuleset(change)])]) await assert.rejects(check({ rulesets }), { message });
    for (const bypass of ['always', 'exempt', 'unknown', undefined])
      await assert.rejects(check({ rulesets: [tagRuleset({ id: 8, current_user_can_bypass: bypass }), tagRuleset({ id: 9, rules: [{ type: 'deletion' }] })] }),
        /cannot create refs\/tags\/v\*; run this as the agent App, take it off the bypass list of ruleset 8, or import the rulesets/);
  });

  test('#419 a branch ruleset of On counts only when it is active and GitHub says that the agent App can never bypass it', async () => {
    await check({ branches: [branchRuleset({ name: 'Groundwork-Main' })] });
    const loose = [...['always', 'pull_requests_only', 'exempt', 'unknown', '', null, undefined].map((bypass) => ({ current_user_can_bypass: bypass })),
      { enforcement: 'evaluate' }, { enforcement: 'disabled' }, { target: 'tag' }, { name: 'main' }];
    const refused = /^Error: it is not proven that ruleset groundwork-main binds the agent App; run this as the agent App/;
    for (const branches of [[], ...loose.map((change) => [branchRuleset(change)]), [branchRuleset(), branchRuleset({ id: 11, current_user_can_bypass: 'always' })]])
      await assert.rejects(check({ branches }), refused, JSON.stringify(branches));
    const route = `GET ${BASE}/rulesets/10`;
    for (const data of [null, {}, [branchRuleset()], ...[{ id: 9 }, { target: 'tag' }, { target: undefined }, { name: 'main' }, { name: 7 }].map(branchRuleset)]) await assert.rejects(check({ answers: { [route]: ok(data) } }), refused);
    await assert.rejects(check({ answers: { [route]: { status: 403, data: { message: 'no' } } } }), { name: 'GitHubError', status: 403 });
  });

  test('every part that the check relies on refuses when it is missing, of a wrong type or unknown, alone and beside good rules', async () => {
    const [STRICT, CHECKS, NAMES] = ['parameters.strict_required_status_checks_policy', 'parameters.required_status_checks', 'conditions.ref_name'];
    const rows = [[gateRule(), ['type', 'parameters', STRICT, CHECKS, `${CHECKS}.0`, `${CHECKS}.0.context`]], [pullRule('squash'), ['parameters', 'parameters.allowed_merge_methods', 'parameters.allowed_merge_methods.0']],
      [tagRuleset(), ['id', 'name', 'target', 'enforcement', 'conditions', NAMES, `${NAMES}.include`, `${NAMES}.include.0`, `${NAMES}.exclude`, `${NAMES}.exclude.0`, 'rules', 'rules.0', 'rules.0.type', 'current_user_can_bypass']]];
    const words = [...[null, 'x'].map((app) => [gateRule(), `${CHECKS}.0.integration_id`, app]), [pullRule('squash'), 'parameters.allowed_merge_methods.0', 'x'], [tagRuleset(), 'enforcement', 'x'], [tagRuleset(), 'target', 'x']];
    for (const [good, part, value] of [...words, ...rows.flatMap(([one, parts]) => parts.flatMap((path) => [undefined, null, 1.5, {}, ''].map((bad) => [one, path, bad])))]) {
      const bad = withPart(good, part.split('.'), value);
      const inputs = good.target ? [[], [tagRuleset({ id: 2 })]].map((others) => ({ rulesets: [tagRuleset(), ...others], answers: { [DETAIL]: ok(bad) } }))
        : [GOOD_MAIN.map((rule) => (rule.type === good.type ? bad : rule)), [...GOOD_MAIN, bad]].map((main) => ({ main }));
      for (const input of inputs) await assert.rejects(check(input), (error) => error instanceof GitHubError || /import the rulesets/.test(error.message), `${part}: ${JSON.stringify(value)}`);
    }
  });

  test('an answer that is denied, no list or about another ruleset is an error of GitHub', async () => {
    for (const route of [MAIN, LIST, DETAIL]) await assert.rejects(check({ answers: { [route]: { status: 403, data: { message: 'no' } } } }), { name: 'GitHubError', status: 403 });
    const lists = ['id', 'name', 'target'].map((part) => [LIST, [withPart(tagRuleset(), [part], undefined), tagRuleset({ id: 2 })]]);
    for (const [route, data] of [[MAIN, {}], [MAIN, [...GOOD_MAIN, null]], [LIST, {}], [LIST, [null]], [DETAIL, null], [DETAIL, tagRuleset({ id: 9 })], ...lists])
      await assert.rejects(check({ rulesets: [tagRuleset(), tagRuleset({ id: 2 })], answers: { [route]: ok(data) } }), GitHubError);
  });
});
