import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { commitsInView } from '../lib/approval-view.mjs';
import { evaluateApprovals } from './approvals.mjs';
import { findCleanUpdates } from './clean-update.mjs';

const ORDINARY = /ordinary commit/;
const DIFFERENT = /files differ from the merge that Gate computes/;
const CONFLICT = /conflict/;
const NOT_ON_BASE = /second parent is not on the base branch/;
const TIME = /time limit/;

const lines = (first, last) => ({ 'file.txt': [first, 2, 3, 4, 5, 6, 7, 8, last, ''].join('\n') });
const MAIN_2 = { 'main.txt': 'two\n' };
const EVIL = { '.gitattributes': '* merge=evil filter=evil\n' };
const CHILD = { 'child.txt': 'child\n' };
const EXTRA = { 'extra.txt': 'extra\n' };

/** name -> [parents, files]; the expected merge results are written out by hand. */
const COMMITS = {
  root: [[], lines(1, 9)],
  main1: [['root'], lines('main', 9)],
  main: [['main1'], { ...lines('main', 9), ...MAIN_2 }],
  release: [['root'], { ...lines(1, 9), 'release.txt': 'release\n' }],
  side: [['main1'], { ...lines('main', 9), 'side.txt': 'side\n' }],
  work: [['root'], lines(1, 'work')],
  update1: [['work', 'main1'], lines('main', 'work')],
  update2: [['update1', 'main'], { ...lines('main', 'work'), ...MAIN_2 }],
  hidden: [['work', 'main1'], lines('main', 'work ')],
  overHidden: [['hidden', 'main'], { ...lines('main', 'work '), ...MAIN_2 }],
  clash: [['root'], lines('work', 9)],
  solved: [['clash', 'main1'], lines('main and work', 9)],
  ours: [['work', 'main1'], lines(1, 'work')],
  unionWork: [['root'], { ...lines('work', 9), '.gitattributes': 'file.txt merge=union\n' }],
  union: [['unionWork', 'main1'], { ...lines('work\nmain', 9), '.gitattributes': 'file.txt merge=union\n' }],
  foreign: [['work', 'side'], { ...lines('main', 'work'), 'side.txt': 'side\n' }],
  onRelease: [['work', 'release'], { ...lines(1, 'work'), 'release.txt': 'release\n' }],
  empty: [['update1'], lines('main', 'work')],
  rewritten: [['root'], lines(1, 'work')],
  updateRewritten: [['rewritten', 'main1'], lines('main', 'work')],
  octopus: [['work', 'main1', 'main'], { ...lines('main', 'work'), ...MAIN_2 }],
  swapped: [['main1', 'work'], lines('main', 'work')],
  orphan: [[], { 'orphan.txt': 'orphan\n' }],
  unrelated: [['orphan', 'main1'], { ...lines('main', 9), 'orphan.txt': 'orphan\n' }],
  overUnrelated: [['unrelated', 'main'], { ...lines('main', 9), 'orphan.txt': 'orphan\n', ...MAIN_2 }],
  evilWork: [['root'], { ...lines(1, 'work'), ...EVIL }],
  evil: [['evilWork', 'main1'], { ...lines('main', 'work'), ...EVIL }],
  // work is the epic head, update1 the sync branch that merged main1 into it, and sync the merge of that branch into the epic.
  sync: [['work', 'update1'], lines('main', 'work')],
  squashedSync: [['work'], lines('main', 'work')],
  directAfterSync: [['sync', 'main'], { ...lines('main', 'work'), ...MAIN_2 }],
  secondSync: [['sync', 'directAfterSync'], { ...lines('main', 'work'), ...MAIN_2 }],
  extraInMerge: [['work', 'update1'], { ...lines('main', 'work'), ...EXTRA }],
  extraSync: [['work', 'main1'], { ...lines('main', 'work'), ...EXTRA }],
  extraInBoth: [['work', 'extraSync'], { ...lines('main', 'work'), ...EXTRA }],
  extraInSync: [['work', 'extraSync'], lines('main', 'work')],
  committedAfter: [['update1'], { ...lines('main', 'work'), ...EXTRA }],
  extraAfter: [['work', 'committedAfter'], { ...lines('main', 'work'), ...EXTRA }],
  emptyAfter: [['work', 'empty'], lines('main', 'work')],
  committedBefore: [['work'], { ...lines(1, 'work'), ...EXTRA }],
  mergedChild: [['work', 'committedBefore'], { ...lines(1, 'work'), ...EXTRA }],
  syncOverExtra: [['committedBefore', 'main1'], { ...lines('main', 'work'), ...EXTRA }],
  extraBefore: [['work', 'syncOverExtra'], { ...lines('main', 'work'), ...EXTRA }],
  emptyWork: [['work'], lines(1, 'work')],
  syncOverEmpty: [['emptyWork', 'main1'], lines('main', 'work')],
  emptyBefore: [['work', 'syncOverEmpty'], lines('main', 'work')],
  syncOfSide: [['work', 'foreign'], { ...lines('main', 'work'), 'side.txt': 'side\n' }],
  nested: [['work', 'sync'], lines('main', 'work')],
  chained: [['work', 'update2'], { ...lines('main', 'work'), ...MAIN_2 }],
  child: [['work'], { ...lines(1, 'work'), ...CHILD }],
  syncWithChild: [['update1', 'child'], { ...lines('main', 'work'), ...CHILD }],
  updatedFromEpic: [['child', 'syncWithChild'], { ...lines('main', 'work'), ...CHILD }],
  olderHead: [['child', 'update1'], { ...lines('main', 'work'), ...CHILD }],
  olderHeadSameFiles: [['emptyWork', 'update1'], lines('main', 'work')],
  threeParentSync: [['work', 'main1', 'side'], lines('main', 'work')],
  octopusSync: [['work', 'threeParentSync'], lines('main', 'work')],
  octopusMerge: [['work', 'update1', 'main1'], lines('main', 'work')],
  swappedSync: [['work', 'swapped'], lines('main', 'work')],
  swappedMerge: [['update1', 'work'], lines('main', 'work')],
  solvedInBoth: [['clash', 'solved'], lines('main and work', 9)],
  oursInBoth: [['work', 'ours'], lines(1, 'work')],
  unrelatedInBoth: [['orphan', 'unrelated'], { ...lines('main', 9), 'orphan.txt': 'orphan\n' }],
  childSync: [['child', 'main1'], { ...lines('main', 'work'), ...CHILD }],
  syncAfterChild: [['child', 'childSync'], { ...lines('main', 'work'), ...CHILD }],
};

let folder, remoteUrl, temporary, commits;

const data = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`;

function importStream() {
  const names = Object.keys(COMMITS);
  const mark = (name) => `:${names.indexOf(name) + 1}`;
  return names.map((name) => {
    const [parents, files] = COMMITS[name];
    return [
      `commit refs/heads/${name}\nmark ${mark(name)}\ncommitter Test <test@example.invalid> 1 +0000\n${data(name)}`,
      ...parents.map((parent, index) => `${index === 0 ? 'from' : 'merge'} ${mark(parent)}\n`), 'deleteall\n',
      ...Object.entries(files).map(([file, text]) => `M 100644 inline ${file}\n${data(text)}`), '\n',
    ].join('');
  }).join('');
}

before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'clean-update-test-'));
  remoteUrl = path.join(folder, 'remote');
  temporary = path.join(folder, 'temporary');
  await mkdir(temporary);
  Object.assign(process.env, { TMPDIR: temporary, TEMP: temporary });
  execFileSync('git', ['init', '--quiet', '--bare', remoteUrl]);
  const git = (args, input = '') => execFileSync('git', args, { cwd: remoteUrl, encoding: 'utf8', input });
  git(['fast-import', '--quiet'], importStream());
  const branches = git(['for-each-ref', '--format=%(refname:lstrip=2) %(objectname)']).trim().split('\n').map((line) => line.split(' '));
  commits = { ...Object.fromEntries(branches), blob: git(['rev-parse', 'main:file.txt']).trim(), absent: 'f'.repeat(40) };
});

after(async () => {
  const leftBehind = await readdir(temporary);
  await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  assert.deepEqual(leftBehind, []);
});

const find = (head, overrides) => findCleanUpdates({ remoteUrl, headSha: commits[head], baseRef: 'main', ...overrides });

/** Each case is [head, counted commits or null, commit that ends the chain, reason, input overrides]. */
async function check(cases) {
  await Promise.all(cases.map(async ([head, from, stop, reason, overrides]) => {
    const result = await find(head, overrides);
    assert.deepEqual(result.from, from && from.map((name) => commits[name]), `${head}: ${JSON.stringify(result)}`);
    assert.equal(result.stop.commit, commits[stop], head);
    assert.match(result.stop.reason, reason, head);
  }));
}

// AC10 changes process.env, so it stays outside this group.
describe('clean updates', { concurrency: 4 }, () => {
  test('AC1 clean merges of the base count, back to the first ordinary commit', () => check([
    ['update2', ['update1', 'work'], 'work', ORDINARY],
    ['update1', ['work'], 'work', ORDINARY],
  ]));

  test('AC2 AC3 AC4 AC5 hidden edits, hand-solved conflicts, dropped base changes and conflicts hidden by merge=union do not count', () => check([
    ['hidden', [], 'hidden', DIFFERENT],
    ['overHidden', ['hidden'], 'hidden', DIFFERENT],
    ['solved', [], 'solved', CONFLICT],
    ['ours', [], 'ours', DIFFERENT],
    ['union', [], 'union', CONFLICT],
  ]));

  test('AC6 AC7 AC8 a second parent off the current base, ordinary or empty commits, rewritten history, three or swapped parents end the chain', () => check([
    ['foreign', [], 'foreign', NOT_ON_BASE],
    ['update1', [], 'update1', NOT_ON_BASE, { baseRef: 'release' }],
    ['onRelease', ['work'], 'work', ORDINARY, { baseRef: 'release' }],
    ['work', [], 'work', ORDINARY],
    ['empty', [], 'empty', ORDINARY],
    ['updateRewritten', ['rewritten'], 'rewritten', ORDINARY],
    ['octopus', [], 'octopus', /3 parents/],
    ['swapped', [], 'swapped', NOT_ON_BASE],
  ]));

  test('a merged sync branch that holds only the merge of the base into the previous head counts', () => check([
    // main1 is no longer the tip of main, only on it; the owner's base branch vouches for it either way, as in a direct merge.
    ['sync', ['work'], 'work', ORDINARY],
    ['secondSync', ['sync', 'work'], 'work', ORDINARY],
    ['directAfterSync', ['sync', 'work'], 'work', ORDINARY],
  ]));

  test('files smuggled into the merge of a sync branch, into the branch, or into both do not count', () => check([
    ['extraInMerge', [], 'extraInMerge', NOT_ON_BASE],
    ['extraInSync', [], 'extraInSync', NOT_ON_BASE],
    ['extraInBoth', [], 'extraInBoth', DIFFERENT],
    ['solvedInBoth', [], 'solvedInBoth', CONFLICT],
    ['oursInBoth', [], 'oursInBoth', DIFFERENT],
    ['unrelatedInBoth', null, 'unrelatedInBoth', /git merge-tree failed.*unrelated histories/],
  ]));

  test('a sync branch with another commit, or without a commit of the current base, ends the chain', () => check([
    ['mergedChild', [], 'mergedChild', NOT_ON_BASE],
    ['extraAfter', [], 'extraAfter', NOT_ON_BASE],
    ['emptyAfter', [], 'emptyAfter', NOT_ON_BASE],
    ['extraBefore', [], 'extraBefore', NOT_ON_BASE],
    ['emptyBefore', [], 'emptyBefore', NOT_ON_BASE],
    ['syncOfSide', [], 'syncOfSide', NOT_ON_BASE],
    ['squashedSync', [], 'squashedSync', ORDINARY],
    // release stands for a main that was rewritten without main1.
    ['sync', [], 'sync', NOT_ON_BASE, { baseRef: 'release' }],
  ]));

  test('a sync branch over another sync, from another head, or with three or swapped parents ends the chain', () => check([
    ['nested', [], 'nested', NOT_ON_BASE],
    ['chained', [], 'chained', NOT_ON_BASE],
    ['updatedFromEpic', [], 'updatedFromEpic', NOT_ON_BASE],
    ['olderHead', [], 'olderHead', NOT_ON_BASE],
    ['olderHeadSameFiles', [], 'olderHeadSameFiles', NOT_ON_BASE],
    ['octopusSync', [], 'octopusSync', NOT_ON_BASE],
    ['octopusMerge', [], 'octopusMerge', /3 parents/],
    ['swappedSync', [], 'swappedSync', NOT_ON_BASE],
    ['swappedMerge', [], 'swappedMerge', NOT_ON_BASE],
  ]));

  test('an owner approval outlives a clean sync only, although GitHub moves its commit_id to the new head', async () => {
    const conclusion = async (head, { pushes, approved, givenFor }) => {
      const { from } = await find(head);
      const arrivals = pushes.map((name, hour) => ({ after: commits[name], time: Date.UTC(2026, 0, 1, hour) }));
      const submittedAt = new Date(Date.UTC(2026, 0, 1, pushes.indexOf(approved), 30)).toISOString();
      const review = { author: 'owner', state: 'APPROVED', commitId: commits[head], submittedAt };
      const view = givenFor ? [commits[givenFor]] : commitsInView(review, arrivals);
      return evaluateApprovals({
        pr: { author: 'agent[bot]' }, prUrl: 'https://github.com/o/r/pull/1', headSha: commits[head], owner: 'owner', agent: 'agent[bot]',
        needed: [{ kind: 'protected', item: 'AGENTS.md' }], baseChangedAt: null, cleanBaseUpdateFrom: from, reviews: [{ ...review, givenFor: view }],
      }).conclusion;
    };
    const cases = [
      ['sync', { pushes: ['work', 'sync'], approved: 'work' }, 'pass'],
      ['sync', { pushes: ['work', 'sync'], approved: 'sync' }, 'pass'],
      ['syncAfterChild', { pushes: ['work', 'child', 'syncAfterChild'], approved: 'child' }, 'pass'],
      ['syncAfterChild', { pushes: ['work', 'child', 'syncAfterChild'], approved: 'work' }, 'fail'],
      // update1 is on the sync branch and was never a head of the PR.
      ['sync', { pushes: ['work', 'sync'], approved: 'work', givenFor: 'update1' }, 'fail'],
      ['extraInBoth', { pushes: ['work', 'extraInBoth'], approved: 'work' }, 'fail'],
      ['extraInSync', { pushes: ['work', 'extraInSync'], approved: 'work' }, 'fail'],
    ];
    await Promise.all(cases.map(async ([head, facts, expected]) => {
      assert.equal(await conclusion(head, facts), expected, `${head}: ${JSON.stringify(facts)}`);
    }));
  });

  test('AC9 a failed read or fetch, an error below a clean update and every limit give "not computed"', async () => {
    const token = 'secret-token';
    const secretUrl = `${token}/${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
    await check([
      ['update2', null, 'update2', /git fetch failed/, { remoteUrl: path.join(folder, 'absent') }],
      ['update2', null, 'update2', /git fetch failed/, { baseRef: 'absent' }],
      ['update2', null, 'update2', /git fetch failed: fatal: '\[redacted\]\/\[redacted\]'/, { token, remoteUrl: secretUrl }],
      ['overUnrelated', null, 'unrelated', /git merge-tree failed.*unrelated histories/],
      ['update2', null, 'work', /limit of 2 commits/, { limits: { commits: 2 } }],
      ['update2', ['update1', 'work'], 'work', ORDINARY, { limits: { commits: 3 } }],
      ['update2', null, 'update2', /size limit of 10 bytes/, { limits: { bytes: 10 } }],
      ['update2', null, 'update2', TIME, { limits: { totalMs: 1 } }],
      ['update2', null, 'update2', TIME, { limits: { commandMs: 1 } }],
      ['update2', null, 'update2', /not a positive whole number/, { limits: { bytes: NaN } }],
      ['absent', null, 'absent', /git fetch failed/],
      ['blob', null, 'blob', /not a commit/],
    ]);
  });

  test('AC9 a head or base that is no SHA or branch name is refused before Git runs', async () => {
    for (const input of [undefined, null]) {
      assert.deepEqual(await findCleanUpdates(input), { from: null, stop: { commit: 'undefined', reason: 'the head is not a full commit SHA' } });
    }
    for (const headSha of [undefined, '', 'main', '--upload-pack=x', 'a'.repeat(39), `${'a'.repeat(40)}\n`]) {
      assert.match((await find('work', { headSha })).stop.reason, /not a full commit SHA/);
    }
    // As in `git check-ref-format --branch`.
    const refused = ['', '-x', 'HEAD', '@{-1}', '.a', 'a/.b', 'a..b', 'a//b', '/a', 'a/', 'a.', 'a.lock', 'a.lock/b', 'a b', 'a:b', 'a*', 'a?', 'a[', 'a\\b', 'a^', 'a~1'];
    for (const baseRef of refused) assert.match((await find('work', { baseRef })).stop.reason, /not a valid branch name/, baseRef);
    await check([['work', null, 'work', /git fetch failed/, { baseRef: 'é.locks/a@b/@' }]]);
  });
});

test('AC9 the size is checked again after a fetch that ends before the first live check', async (t) => {
  t.mock.method(globalThis, 'setInterval', () => undefined);
  await check([['update2', null, 'update2', /size limit of 10 bytes/, { limits: { bytes: 10 } }]]);
});

test('AC10 a merge driver and a filter from the PR never start, though the Git configuration of the machine defines them', async (t) => {
  const environment = { ...process.env };
  t.after(() => { process.env = environment; });
  const marker = path.join(folder, 'marker').replaceAll('\\', '/');
  const command = `"echo started >> '${marker}'"`;
  const home = path.join(folder, 'home');
  const configuration = path.join(home, '.config', 'git', 'config');
  await mkdir(path.dirname(configuration), { recursive: true });
  await writeFile(configuration, `[merge]\n default = evil\n renormalize = true\n[merge "evil"]\n driver = ${command}\n`
    + `[filter "evil"]\n clean = ${command}\n smudge = ${command}\n`);
  const channels = [{ HOME: home, XDG_CONFIG_HOME: undefined }, { XDG_CONFIG_HOME: path.join(home, '.config') }, { GIT_CONFIG_GLOBAL: configuration }];
  for (const channel of channels) {
    process.env = { ...environment, ...channel };
    await check([['evil', ['evilWork'], 'evilWork', ORDINARY]]);
    await assert.rejects(access(marker), { code: 'ENOENT' }, Object.keys(channel)[0]);
  }
});
