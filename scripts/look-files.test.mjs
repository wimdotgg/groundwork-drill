import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createFixtureClient } from './lib/github.mjs';
import { inspectFiles } from './look-files.mjs';
import { readOnly } from './look-read.mjs';

const BASE = '/repos/octo/demo';
const CHECK = '.github/workflows/check.yml';
const OTHER = '.github/workflows/other.yml';
const FORGED = 'sk_live_made_up_value';
const ok = (data) => ({ status: 200, data, headers: {} });
const refused = (status) => ({ status, data: { message: 'Forbidden' }, headers: {} });
const encoded = (text) => ok({ encoding: 'base64', content: Buffer.from(text).toString('base64') });
const tree = (paths, truncated = false) => ok({ truncated, tree: paths.map((path) => ({ path, type: 'blob' })) });
const job = (step) => `jobs:\n  ship:\n    steps:\n      - ${step}`;
const workflow = (trigger, jobs = job('run: vercel --prod')) => `${trigger}\n${jobs}\n`;
const branches = (list) => `on:\n  push:\n    branches: ${list}`;
const call = (path) => `jobs:\n  a:\n    uses: ${path}`;

// `files` maps a path to workflow text, or to the answer its contents request gets.
async function inspect(files, options = {}) {
  const paths = Object.keys(files);
  const routes = {
    [`GET ${BASE}/git/trees/main?recursive=1`]: options.tree ?? tree(paths),
    ...Object.fromEntries(paths.map((path) => [`GET ${BASE}/contents/${path}?ref=main`, typeof files[path] === 'string' ? encoded(files[path]) : files[path]])),
  };
  const client = createFixtureClient(routes, { onCall: (call) => options.calls?.push(`${call.method} ${call.path.split('?')[0]}`) });
  return inspectFiles({ read: readOnly(client), target: 'octo/demo', repo: { default_branch: 'main', has_pages: false, ...options.repo } });
}

const one = (text) => inspect({ [CHECK]: text });
const lines = ({ findings }) => findings.map(({ blocks, what }) => `${blocks ? 'BLOCK' : 'note'} ${what}`).sort();
const fields = ({ unreadable }) => unreadable.map(({ field }) => field).sort();
const deploy = (path = CHECK) => `BLOCK deploy workflow "${path}" runs on a push to "main"`;
const plain = (path = CHECK) => `note push workflow "${path}" does not look like a deploy`;

test('every deploy hint blocks, whole: a plain word, the workflow name or path, and any environment key under jobs', async () => {
  const steps = ['run: npm run publish', 'run: wrangler up', 'run: vercel --prod', 'run: rsync -a . host:/srv', 'run: ssh host ./go.sh', 'run: flyctl up',
    'run: make deploy_prod', 'run: echo "a \\" # vercel" # "', 'uses: peaceiris/actions-gh-pages@v4', 'uses: docker/build-push-action@v6'];
  const jobs = [...steps.map((step) => job(step)), 'jobs:\n  release-please: {environment: prod}', 'jobs:\n  a:\n    "environment": prod'];
  for (const body of jobs) assert.deepEqual(lines(await one(workflow('on: push', body))), [deploy()], body);
  assert.deepEqual((await one(workflow('on: push'))).findings, [{ blocks: true, what: `deploy workflow "${CHECK}" runs on a push to "main"`,
    why: 'branch code can deploy before the fixed release gate', by: 'owner', next: 'start it from a published release instead, then rerun Look' }]);
  assert.deepEqual(lines(await one(workflow('name: Deploy\non: push', job('run: echo')))), [deploy()]);
  const path = '.github/workflows/deploy.yml';
  assert.deepEqual(lines(await inspect({ [path]: workflow('on: push', job('run: echo')) })), [deploy(path)]);
});

test('a step that only builds, checks or fetches is neither a deploy nor a release', async () => {
  const steps = ['run: echo ok # deploy to production', 'run: git tag --list', 'run: git tag -l "v*"', 'run: git fetch origin tag v1',
    'run: dotnet publish -c Release', 'uses: EnricoMi/publish-unit-test-result-action@v2', 'run: git config url.a.insteadOf ssh://git@github.com/',
    'uses: webfactory/ssh-agent@v0', 'uses: actions/checkout@v4\n        with:\n          ssh-key: k', 'run: mkdir -p ~/.ssh'];
  for (const step of steps) assert.deepEqual(lines(await one(workflow('on: push', job(step)))), [plain()], step);
  const starter = await one(workflow('name: Docker Image CI\non:\n  push:\n    branches: [ "main" ]', job('run: docker build . --tag my-image:$(date +%s)')));
  assert.deepEqual([lines(starter), fields(starter)], [[plain()], []]);
});

test('a trigger that the reader cannot prove harmless counts as a push', async () => {
  const reached = ['name: no trigger', '{"on": "push"}', 'on: "push"', 'on: &t push', 'on:\n- push', 'on:\n  [push]', 'on: [*events, pull_request]',
    'on: [pull_request, "pu\\x73h"]', 'on: {pull_request: {},\npush: {}}', 'on: {pull_request: {branches: [release]}, push: {}}',
    'on: {workflow_dispatch: {inputs: {\nname: {}}}, push: {}}', 'on: {\n  push:\n    , pull_request: {\n    branches: [release]\n    , types: [opened]}}',
    'on:\n  workflow_dispatch:\n    inputs:\n      push:\n        tags: x\n  push:', '"on":\r\n\tpush:\r\n\t\tbranches: [ma*]',
    'on:\n  workflow_dispatch:\n    inputs:\n      a:\n        description: "two\nlines"\n  push:', 'on: deployment',
    'on:\n  pull_request:\n    types: [closed]', 'on:\n  push:\n    branches-ignore: [main]', 'on:\n  push:\n    tags: [v1]\n    branches:\n    - main',
    'on:\n  push:\n    tags: [v1]\n    !!str branches: [main]', 'on:\n  push:\n    branches:\n      - release\n      -\n        main',
    ...['["mainx?"]', '["[a-z]ain"]', '["**", "!main"]', '["release", "!dev"]', '[!!str main]', '[release candidate]'].map(branches)];
  for (const trigger of reached) assert.ok(lines(await one(workflow(trigger))).includes(deploy()), trigger);
  const filtered = ['on: pull_request', 'on: pull_request_review', '\uFEFFon: pull_request', 'on: pull_request\nenv:\n  A: |\n    on: push',
    'on:\n  push:\n    tags: ["v*"]', 'on:\n  push:\n    branches:\n    - release\n    paths: [a]', 'on:\n  push:\n    branches : [release/*, dev]',
    'on:\n  release:\n    types: [published]'];
  for (const trigger of filtered) assert.ok(!lines(await one(workflow(trigger))).includes(deploy()), trigger);
});

test('called and workflow_run workflows are named, with or without a deploy hint', async () => {
  const result = await inspect({
    [CHECK]: workflow('on: push', `${call('./.github/workflows/local.yml')}\n  b:\n    uses: Octo/Demo/.github/workflows/own.yml@main`),
    '.github/workflows/local.yml': workflow('on: workflow_call', call('./.github/workflows/nested.yml')),
    '.github/workflows/nested.yml': workflow('on: workflow_call'), '.github/workflows/own.yml': workflow('on: workflow_call', job('run: git push')),
    '.github/workflows/run.yml': workflow('on: workflow_run', job('run: npx semantic-release')), '.github/workflows/idle.yml': workflow('on: workflow_call'),
  });
  assert.deepEqual(lines(result), ['BLOCK deploy workflow ".github/workflows/nested.yml" runs on a push to "main"',
    'BLOCK direct-push release workflow ".github/workflows/own.yml"', 'BLOCK direct-push release workflow ".github/workflows/run.yml"',
    plain(), plain('.github/workflows/local.yml'), plain('.github/workflows/own.yml'), plain('.github/workflows/run.yml')]);
  assert.deepEqual(result.unreadable, []);
});

test('code that a push runs and Look never reads is unreadable', async () => {
  const calls = ['o/s/.github/workflows/ship.yml@v1', './.github/actions/ship', 'octo/demo/actions/ship@main', '*ship', 'octo/demo/.github/workflows/x.yml@v1'];
  for (const uses of calls) assert.deepEqual(fields(await one(workflow('on: push', job(`uses: ${uses}`)))), [`called code of workflow "${CHECK}"`], uses);
  assert.deepEqual(fields(await one(workflow('on: push', job('uses: actions/checkout@v4')))), []);
  assert.deepEqual(fields(await one(workflow('on: pull_request', job('uses: ./.github/actions/ship')))), []);
});

test('tag-only and direct-push releases block; release-please is compatible and still named', async () => {
  for (const step of ['run: gh release create v1', 'uses: ncipollo/release-action@v1', 'run: npm publish'])
    assert.deepEqual(lines(await one(workflow('on:\n  push:\n    tags: ["v*"]', job(step)))), [`BLOCK tag-only release workflow "${CHECK}"`], step);
  const pushes = ['run: git push origin HEAD', 'run: git -C dist push', 'run: git tag v1', 'uses: a/github-push-action@v1', 'uses: a/add-and-commit@v9',
    'run: npx release-it', 'run: npx lerna version', 'run: gh api repos/o/r/releases', 'run: await github.rest.repos.createRelease({})'];
  for (const step of pushes) assert.ok(lines(await one(workflow('on: push', job(step)))).includes(`BLOCK direct-push release workflow "${CHECK}"`), step);
  assert.deepEqual(lines(await one(workflow('on:\n  workflow_dispatch:\n    inputs:\n      tags:\n        type: string'))), []);
  assert.deepEqual(lines(await one(workflow('on: push', job('uses: googleapis/release-please-action@v4\n      - run: vercel --prod')))), [deploy()]);
});

test("the kit's own workflows raise no blocker, and its release-please workflow is compatible", async () => {
  const files = ['failure-alert', 'release-please', 'deploy', 'admin-run'].map((name) => `.github/workflows/${name}.yml`);
  const result = await inspect(Object.fromEntries(files.map((path) => [path, readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')])));
  assert.deepEqual(lines(result), [plain(files[0]), plain(files[1]), `note release-please workflow "${files[1]}" is compatible`]);
  assert.deepEqual(fields(result), [`deployment by workflow "${files[1]}"`]);
  assert.match(result.unreadable[0].next, /does not deploy, and releases only through a checked pull request; Look keeps this line$/);
  assert.ok(result.findings.some(({ next }) => next === 'leave its release and tag steps as they are'));
});

test('denied and incomplete answers are unreadable and never silence the other source', async () => {
  const files = { [CHECK]: workflow('on: push') };
  for (const content of [refused(403), refused(404), ok({ encoding: 'none', content: '' })]) {
    const result = await inspect({ [CHECK]: content });
    assert.deepEqual([lines(result), fields(result)], [[], [`workflow content "${CHECK}"`]]);
    assert.equal(result.unreadable[0].next, `open https://github.com/octo/demo/actions and verify "${CHECK}", then rerun Look`);
  }
  for (const answer of [refused(403), ok({}), tree([CHECK], true)]) {
    const result = await inspect(files, { tree: answer });
    assert.deepEqual([lines(result), fields(result)], [[], ['workflow files']]);
  }
  assert.deepEqual(await inspect(files, { tree: refused(409) }), { findings: [], unreadable: [], sections: [] });
  await assert.rejects(inspect(files, { tree: refused(500) }), { field: 'workflow files' });
  await assert.rejects(inspect({ [CHECK]: refused(500) }), { field: `workflow content "${CHECK}"` });
});

test('GitHub Pages is unreadable unless it is off, and only workflow files and the tree are read', async () => {
  const calls = [];
  const published = await inspect({ [CHECK]: workflow('on: pull_request') }, { calls, repo: { has_pages: true } });
  assert.deepEqual([lines(published), published.unreadable], [[], [{ field: 'GitHub Pages', by: 'owner',
    reason: 'Look cannot tell whether a push to the default branch publishes the site',
    next: 'open https://github.com/octo/demo/settings/pages and check the source' }]]);
  assert.deepEqual(calls, [`GET ${BASE}/git/trees/main`, `GET ${BASE}/contents/${CHECK}`]);
  assert.deepEqual(fields(await inspect({}, { repo: { has_pages: undefined } })), ['GitHub Pages']);
});

test('no workflow text reaches a finding or an unreadable entry', async () => {
  const shared = job(`uses: org/${FORGED}/.github/workflows/x.yml@v1\n        name: ${FORGED}`);
  for (const [trigger, entries] of [[`on: [push, "${FORGED}"]`, 2], [`on: ${FORGED}`, 0]]) {
    const result = await one(workflow(trigger, shared));
    assert.equal(result.findings.length + result.unreadable.length, entries);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(FORGED));
  }
});

test('a workflow that a reached one dispatches is reached too', async () => {
  for (const [step, trigger] of [['run: gh workflow run x.yml && gh workflow run "$NEXT"', 'on: workflow_dispatch'],
    ['run: gh workflow run other.yml', 'on: workflow_dispatch'],
    ['run: gh api repos/o/r/dispatches -f a=b', 'on: repository_dispatch'], ['uses: peter-evans/repository-dispatch@v3', 'on: repository_dispatch']]) {
    const result = await inspect({ [CHECK]: workflow('on: push', job(step)), [OTHER]: workflow(trigger) });
    assert.ok(lines(result).includes(deploy(OTHER)), step);
  }
  const named = { [CHECK]: workflow('on: push', job('run: gh workflow run ship.yml')), [OTHER]: workflow('on: workflow_dispatch') };
  assert.deepEqual(lines(await inspect(named)), [plain()]);
});

test('access that a deploy would need, without a plain deploy word, is unreadable', async () => {
  const unsure = [`deployment by workflow "${CHECK}"`];
  const bodies = [job('run: helm upgrade api . --set key=$' + '{{ secrets.AZURE }}'), job('run: echo $' + '{{ toJSON(secrets) }}'),
    'permissions:\n  packages: write\njobs:\n  a:\n    steps:\n      - run: docker push acme/api', 'jobs:\n  a:\n    secrets: inherit',
    'permissions: write-all\njobs: {}', 'jobs:\n  a:\n    runs-on: [linux, prod]',
    'permissions:\n  contents: write\njobs:\n  a:\n    if: github.actor != "release-please[bot]"',
    'jobs:\n  a:\n    runs-on:\n      group: prod', 'jobs:\n  a:\n    runs-on:\n      - prod',
    job('run: docker push ghcr.io/o/r $' + '{{ secrets.GITHUB_TOKEN }}'),
    'jobs:\n  a:\n    permissions: {}\n  b:\n    steps:\n      - run: docker push ghcr.io/o/r $' + '{{ github.token }}'];
  for (const body of bodies) assert.deepEqual(fields(await one(workflow('on: push', body))), unsure, body);
  const quiet = ['permissions:\n  contents: read\njobs:\n  a:\n    runs-on: $' + '{{ matrix.os }}\n'
    + '    steps:\n      - run: gh pr list $' + '{{ secrets.GITHUB_TOKEN }}', job('run: vercel $' + '{{ secrets.KEY }}'),
    'permissions:\n  contents: write\njobs:\n  a:\n    uses: googleapis/release-please-action@v4'];
  for (const body of quiet) assert.deepEqual(fields(await one(workflow('on: push', body))), [], body);
  const tagged = await one(workflow('on:\n  push:\n    tags: [v1]', bodies[0]));
  assert.deepEqual(fields(tagged), unsure);
  assert.match(tagged.unreadable[0].next, /Look keeps this line$/);
});

test('what a tag workflow calls is judged as tag-only, and each unreadable call is named once', async () => {
  const result = await inspect({
    [CHECK]: workflow('on: push', call('./.github/workflows/other.yml')),
    '.github/workflows/tag.yml': workflow('on:\n  push:\n    tags: [v1]', call('./.github/workflows/other.yml')),
    [OTHER]: workflow('on: workflow_call', `${call('org/x/.github/workflows/y.yml@v1')}\n  b:\n    environment: prod`),
  });
  assert.ok(lines(result).includes(`BLOCK tag-only release workflow "${OTHER}"`));
  assert.deepEqual(fields(result), [`called code of workflow "${OTHER}"`]);
});

test('a very long line of each costly shape is read in time', async () => {
  for (const piece of [' #', 'git ', 'gh api ', '$' + '{{']) {
    const started = process.cpuUsage();
    await one(workflow('on: push', job(`run: ${piece.repeat(Math.ceil(120_000 / piece.length))}`)));
    // Processor time, so a busy computer cannot fail this: about 0.7 s when bounded, over 3 s when not.
    assert.ok(process.cpuUsage(started).user < 2_500_000, piece);
  }
});

test('only event keys of a plain `on:` mapping name a follow-up event', async () => {
  const dispatch = 'on:\n  workflow_dispatch:\n    inputs:\n      id:\n        description: >-\n          The last deployment to restore.';
  for (const trigger of [dispatch, `"on":\n${dispatch.slice(4)}`]) assert.deepEqual(lines(await one(workflow(trigger))), [], trigger);
  const reached = [`${dispatch}\n  deployment:`, `${dispatch}\n  deployment_status:`, 'on:\n  "deployment": {}', 'on: [workflow_dispatch, deployment]',
    'on:\n    workflow_dispatch:\n  deployment:', 'on:\n  - deployment', 'on:\n  workflow_dispatch:\n  ? deployment', 'on:\n  !!str deployment:',
    'on:\n\tworkflow_dispatch:\n\t\tx: deployment', 'on:\nworkflow_dispatch:\n  x: deployment', 'on: {workflow_dispatch: {}, deployment: {}}'];
  for (const trigger of reached) assert.ok(lines(await one(workflow(trigger))).includes(deploy()), trigger);
});

test('`deployment: false` is no deploy hint, and nothing else about environments changes', async () => {
  const release = (line) => `jobs:\n  release-please:\n    environment:\n      name: release\n      ${line}\n    steps:\n`
    + '      - uses: googleapis/release-please-action@v5';
  const compatible = `note release-please workflow "${CHECK}" is compatible`;
  const flow = 'jobs:\n  a:\n    environment: {name: release, deployment: false}\n    steps:\n      - uses: googleapis/release-please-action@v5';
  for (const body of [release('deployment: false'), release('"deployment": \'false\''), release('deployment: "false"'), flow])
    assert.deepEqual(lines(await one(workflow('on: push', body))), [plain(), compatible], body);
  const caught = [release('deployment: true'), release('deployment: falsely'), release('deployment: false-not'),
    `permissions: {}\n${release('deployment: true')}`,
    `${release('deployment: false')}\n      - run: vercel --prod`, job('run: make deployment:false'),
    'jobs:\n  a:\n    environment:\n      name: prod\n      deployment: false'];
  for (const body of caught) assert.ok(lines(await one(workflow('on: push', body))).includes(deploy()), body);
});

const guarded = (script, top = 'permissions:\n  contents: read') => workflow(`on: push\n${top}`, `jobs:\n  a:\n    steps:\n      - run: |\n          ${script}`);
const unsure = [`deployment by workflow "${CHECK}"`];

test('a deploy word in a workflow that shows no access is neither a blocker nor cleared', async () => {
  const scripts = ['echo "A deploy failed; check the run."', 'if [ "$NAME" = "Deploy production" ]; then exit 0; fi',
    'echo "x" && vercel --prod', 'echo "deploy" | sh', 'printf "%s" "$(vercel --prod)"', 'echo "vercel --prod" >go.sh && sh go.sh'];
  const bodies = ['jobs:\n  deploy:\n    steps: []', job('name: Deploy'), job('uses: a/deploy-action@v1')];
  for (const text of [...scripts.map((script) => guarded(script)), ...bodies.map((body) => workflow('on: push\npermissions: {}', body))]) {
    const result = await one(text);
    assert.deepEqual([lines(result), fields(result)], [[plain()], unsure], text);
  }
  const [{ reason, next }] = (await one(guarded('vercel --prod'))).unreadable;
  assert.equal(reason, 'Look cannot tell whether it deploys: a word in it names a deploy, but the file shows no access to make one');
  assert.equal(next, `check by hand that "${CHECK}" neither deploys nor releases; Look keeps this line`);
  const tagged = (step) => one(workflow('on:\n  push:\n    tags: [v1]\npermissions: {}', job(step)));
  const published = await tagged('run: npm publish');
  assert.deepEqual([lines(published), fields(published)], [[], unsure]);
  assert.deepEqual(lines(await tagged('run: gh release create v1 && vercel')), [`BLOCK tag-only release workflow "${CHECK}"`]);
});

test('a deploy word stays a blocker with access, an environment or no top-level permissions key', async () => {
  const message = 'echo "A deploy failed"';
  const blocked = [guarded(message, 'env: {}'), guarded(message, 'permissions: write-all'), guarded(`${message} $\{{ secrets.KEY }}`),
    guarded(`${message}\n    runs-on: self-hosted`), guarded(`${message}\n    environment: prod`),
    guarded(`vercel --prod\n      - uses: googleapis/release-please-action@v5`, 'permissions:\n  contents: write'),
    workflow('on: push', `jobs:\n  a:\n    permissions: {}\n    steps:\n      - run: ${message}`)];
  for (const text of blocked) {
    const result = await one(text);
    assert.deepEqual([lines(result), fields(result)], [[deploy()], []], text);
  }
});
