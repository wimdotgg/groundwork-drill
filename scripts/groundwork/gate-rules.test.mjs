import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GitHubError, createFixtureClient } from '../lib/github.mjs';
import { SettingsError, loadDesiredState } from '../lib/settings.mjs';
import { rulesetsFor } from './gate-rules.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { rulesets: SHIPPED } = await loadDesiredState({ root: ROOT });
const KEEPER = 'acme-release';
const requiredIn = (rulesets, wanted) => rulesets.find(({ name }) => name === wanted).rules.find(({ type }) => type === 'required_status_checks').parameters;
const KEEPER_ID = requiredIn(SHIPPED, 'main').required_status_checks[0].integration_id;
const REPO = '/repos/acme/widget';
const APP = `GET /apps/${KEEPER}`;
const LIVE = `GET ${REPO}/rulesets?includes_parents=false&per_page=100`;
const PULLS = `GET ${REPO}/pulls?direction=desc&per_page=30&sort=updated&state=all`;
const checksKey = (sha) => `GET ${REPO}/commits/${sha}/check-runs?filter=all&per_page=100`;
const OLD_CHECKS = ['Check', 'PR metadata', 'pr-size'].map((context) => ({ context, integration_id: 15368 }));

const ok = (data) => ({ status: 200, data });
const pull = (sha, ref = 'main') => ({ head: { sha }, base: { ref } });
const checks = ({ title = 'passed', name = 'Gate', slug = KEEPER, state = { status: 'completed' } } = {}) => ok({ check_runs: [{ id: 1, name, ...state, app: { slug }, output: { title, summary: 'Gate' } }] });
const requiring = (context, integrationId = KEEPER_ID, enforcement = 'active') => ({
  enforcement,
  rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context, integration_id: integrationId }] } }],
});

async function decide(routes, rulesets = SHIPPED) {
  const calls = [];
  const client = createFixtureClient({ [APP]: ok({ id: KEEPER_ID }), [LIVE]: ok([]), [PULLS]: ok([]), ...routes },
    { onCall: ({ method, path: called }) => calls.push(`${method} ${called}`) });
  try {
    return { ...await rulesetsFor({ client, repoRef: { owner: 'acme', repo: 'widget' }, config: { apps: { release: KEEPER } }, rulesets }), calls };
  } catch (error) {
    return { error, calls };
  }
}

test('#564: without a required Gate check the rulesets come back as they are, with no request', async () => {
  const plain = [{ name: 'main', ...requiring('Check') }, { name: 'epic-branches', ...requiring('Gate (shadow)') }, { name: 'tags' }];
  const { rulesets, notice, calls } = await decide({}, plain);
  assert.equal(rulesets, plain);
  assert.deepEqual([notice, calls], [null, []]);
});

test('#564 AC1: without a pass only the required checks change, and the notice names rulesets, reason and next step', async () => {
  const before = structuredClone(SHIPPED);
  const { rulesets, notice } = await decide({});
  const expected = structuredClone(SHIPPED);
  for (const name of ['main', 'epic-branches']) requiredIn(expected, name).required_status_checks = OLD_CHECKS;
  assert.deepEqual(rulesets, expected);
  assert.deepEqual(SHIPPED, before);
  for (const part of ['epic-branches, main', 'acme/widget (0 read)', '"Gate sweep: owner only" in docs/setup.md', 'run `apply-settings` again']) assert.ok(notice.includes(part), notice);
  assert.ok(!notice.includes('\n'));
});

test('#564 AC1: refused, waiting, shadow and foreign checks do not count', async () => {
  const refusedLater = ok({ check_runs: [{ ...checks({ title: 'refused' }).data.check_runs[0], id: 2 }, ...checks().data.check_runs] });
  const blocked = ok({ check_runs: [{ ...checks().data.check_runs[0], id: 0, status: 'in_progress' }, ...checks().data.check_runs] });
  for (const answer of [blocked, checks({ state: {} }), checks({ title: 'refused' }), refusedLater, checks({ title: 'waiting for project checks' }), checks({ name: 'Gate (shadow)' }), checks({ slug: 'github-actions' })]) {
    const { notice } = await decide({ [PULLS]: ok([pull('a1'), pull('b2')]), [checksKey('a1')]: answer, [checksKey('b2')]: answer });
    assert.match(String(notice), /keep the old checks.* \(2 read\)/, JSON.stringify(answer));
  }
});

test('#564 AC2: the first pass, on main or on an epic branch, applies the files and stops the reading', async () => {
  for (const [name, ref] of [['Gate', 'main'], ['Gate (epic)', 'epic/7']]) {
    const { rulesets, notice, calls } = await decide({
      [PULLS]: ok([pull('a1'), pull('b2', ref), pull('c3')]), [checksKey('a1')]: checks({ title: 'refused' }), [checksKey('b2')]: checks({ name }),
    });
    assert.deepEqual([rulesets, notice], [SHIPPED, null], name);
    assert.deepEqual(calls, [APP, LIVE, PULLS, checksKey('a1'), checksKey('b2')], name);
  }
});

test('#564 AC2: a live ruleset that requires Gate decides without a look at pull requests', async () => {
  for (const context of ['Gate', 'Gate (epic)']) {
    const { rulesets, notice, calls } = await decide({
      [LIVE]: ok([{ id: 4 }, { id: 5 }]), [`GET ${REPO}/rulesets/4`]: ok(requiring('Check')), [`GET ${REPO}/rulesets/5`]: ok(requiring(context)),
    });
    assert.deepEqual([rulesets, notice, calls.includes(PULLS)], [SHIPPED, null, false], context);
  }
});

test('#564 AC2: a live rule that requires Gate from another App, or that is not enforced, does not count', async () => {
  for (const live of [requiring('Gate', 15368), requiring('Gate', KEEPER_ID, 'disabled'), requiring('Gate', KEEPER_ID, 'evaluate')]) {
    const { notice, calls } = await decide({ [LIVE]: ok([{ id: 4 }]), [`GET ${REPO}/rulesets/4`]: ok(live) });
    assert.match(String(notice), /keep the old checks/, live.enforcement);
    assert.ok(calls.includes(PULLS), live.enforcement);
  }
});

test('#564 AC3: another App in either file stops the run before anything else is read', async () => {
  for (const name of ['main', 'epic-branches']) {
    const rulesets = structuredClone(SHIPPED);
    requiredIn(rulesets, name).required_status_checks[0].integration_id = 77;
    const { error, calls } = await decide({}, rulesets);
    assert.ok(error instanceof SettingsError);
    assert.equal(error.message, `rulesets/${name}.json requires Gate from App 77, the keeper is App ${KEEPER_ID}: put ${KEEPER_ID} in rulesets/epic-branches.json and rulesets/main.json`);
    assert.deepEqual(calls, [APP]);
  }
});

test('#564: a failed read stops the run and is never a yes or a no', async () => {
  const live = `GET ${REPO}/rulesets/4`;
  const failing = { [LIVE]: {}, [live]: { [LIVE]: ok([{ id: 4 }]) }, [PULLS]: {}, [checksKey('a1')]: { [PULLS]: ok([pull('a1')]) } };
  for (const [key, routes] of Object.entries(failing)) {
    for (const status of [403, 404]) {
      const { error } = await decide({ ...routes, [key]: { status, data: { message: 'no' } } });
      assert.ok(error instanceof GitHubError && error.status === status, `${key} ${status}`);
    }
  }
  assert.ok((await decide({ [APP]: { status: 404, data: {} } })).error instanceof SettingsError);
});
