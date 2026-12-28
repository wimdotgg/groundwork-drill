// The scheduled sweep (spec 7.2): main.mjs and post.mjs run for every open PR, as if its signal had just arrived.
// observe.mjs refuses a missing result and hands over only a verdict that differs from the posted one.
import { appendFile as appendFileDefault } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient as createClientDefault, repoFromEnv } from '../lib/github.mjs';
import { run as drift } from './drift.mjs';
import { isText } from './facts.mjs';
import { parseMode, renderCrash, run as runJudge } from './main.mjs';
import { judgeForSweep } from './observe.mjs';
import { run as runPost } from './post.mjs';
import { pullsAtHead, readOpenPulls } from './read-pr.mjs';

const JUDGED_BASE = /^(main|epic\/\d+)$/;
const MAX_HEADS = 256; // GitHub's limit for one matrix; a longer list fails the whole run.

/** Both commands take the PR from the payload of a finished signal; the sweep has only its head. */
const atHead = (command) => (input) => {
  const payload = { workflow_run: { head_sha: input.env.HEAD_SHA, event: 'pull_request', head_branch: null } };
  return command({ ...input, readFile: async () => JSON.stringify(payload) });
};
// The posted result is compared here and not in plan: only inside this job does the concurrency group keep an event judgement out.
const judge = ({ evaluators, ...input }) => runJudge({ ...input, evaluators: { ...evaluators, judgePull: judgeForSweep(evaluators?.judgePull) } });
const COMMANDS = { plan, judge: atHead(judge), post: atHead(runPost), drift };
const listed = (pulls) => pulls.map((pull) => `#${pull.number}`).join(', ') || 'none';

async function plan({ env, appendFile = appendFileDefault, createClient = createClientDefault, stdout }) {
  const openPulls = await readOpenPulls(createClient({ env }), repoFromEnv(env));
  const unread = openPulls.filter((pull) => !isText(pull.base?.ref));
  if (unread.length > 0) throw new Error(`GitHub named no base for ${listed(unread)}`);
  const judged = openPulls.filter((pull) => JUDGED_BASE.test(pull.base.ref));
  // Only a trusted account can create a branch here, so a flood of fork PRs never pushes these out.
  const isOwn = (pull) => pull.head.repo?.full_name === env.GITHUB_REPOSITORY;
  const shas = [...new Set(judged.toSorted((a, b) => isOwn(b) - isOwn(a)).map((pull) => pull.head.sha))];
  const heads = shas.slice(0, MAX_HEADS).map((sha) => ({ sha, pulls: pullsAtHead(judged, sha).map((pull) => pull.number) }));
  const skipped = listed(openPulls.filter((pull) => !judged.includes(pull)));
  stdout(`To judge: ${listed(judged)}\nSkipped, the base is neither main nor epic/<number>: ${skipped}\n`);
  if (shas.length > MAX_HEADS) stdout(`::warning::${shas.length - MAX_HEADS} heads are left out of this sweep; their event judgements still run.\n`);
  // An empty matrix is an error on GitHub, so the output stays unset and the sweep job is skipped.
  const headsLine = heads.length > 0 ? `heads=${JSON.stringify(heads)}\n` : '';
  await appendFile(env.GITHUB_OUTPUT, `${headsLine}mode=${env.GATE_MODE}\n`);
  return 0;
}

export async function run(name, { stdout = (text) => process.stdout.write(text), ...input }) {
  if (parseMode(input.env.GATE_MODE) === 'off') {
    stdout('Gate is off: GATE_MODE is unset.\n');
    return 0;
  }
  if (!Object.hasOwn(COMMANDS, name)) throw new Error(`the sweep takes one of ${Object.keys(COMMANDS).join(', ')}`);
  return COMMANDS[name]({ ...input, stdout });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await run(process.argv[2], { env: process.env });
  } catch (error) {
    process.stderr.write(renderCrash(error, process.env));
    process.exitCode = 1;
  }
}
