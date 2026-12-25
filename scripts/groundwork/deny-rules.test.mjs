import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const RULE_PREFIX = 'Bash(';
const WRAPPER = 'node scripts/agent/token.mjs exec -- ';
const PROTECTED_PATHS = ['rulesets', 'environments', 'secrets'];
const settings = JSON.parse(readFileSync(new URL('../../.claude/settings.json', import.meta.url), 'utf8'));
const denyRules = settings.permissions.deny;
const HOOK_COMMAND = 'node scripts/agent/token.mjs exec -- node scripts/agent/checkpoint.mjs --auto';

// This is a control for the shipped patterns, not Claude Code's exact matcher.
function matches(rule, command) {
  if (!rule.startsWith(RULE_PREFIX) || !rule.endsWith(')')) return false;
  const glob = rule.slice(RULE_PREFIX.length, -1);
  const literal = (part) => part.replace(/[\\^$.|?+()[\]{}]/g, '\\$&');
  const pattern = glob.split('*').map(literal).join('[\\s\\S]*');
  return new RegExp(`^${pattern}$`).test(command);
}

const denied = (command) => denyRules.some((rule) => matches(rule, command));

function apiCommands(path, flag) {
  const endpoint = `repos/acme/widgets/${path}/1`;
  return [
    `${WRAPPER}gh api ${flag} value ${endpoint}`,
    `${WRAPPER}gh api ${endpoint} ${flag} value`,
    `${WRAPPER}gh api --hostname example.test ${flag} value ${endpoint}`,
  ];
}

function assertDenied(commands) {
  for (const command of commands) {
    assert.equal(denied(command), true, command);
  }
}

test('Stop and PreCompact run only the automatic checkpoint and bare writes stay denied', () => {
  for (const event of ['Stop', 'PreCompact']) {
    const hooks = settings.hooks[event].flatMap((entry) => entry.hooks);
    assert.deepEqual(hooks.map((hook) => hook.command), [HOOK_COMMAND]);
  }
  for (const rule of ['Bash(gh)', 'Bash(gh *)', 'Bash(git push*)']) assert.ok(denyRules.includes(rule), rule);
});

test('clustered API input flags are denied around protected paths', () => {
  const results = PROTECTED_PATHS.flatMap((path) => ['-if', '-iF'].map((flag) => ({
    name: `${flag} ${path}`,
    denied: apiCommands(path, flag).every(denied),
  })));
  const message = results.map(({ name, denied: isDenied }) => `${name}: denied=${isDenied}`).join('\n');
  assert.equal(results.every(({ denied: isDenied }) => isDenied), true, message);
});

test('existing API write flags stay denied around protected paths', () => {
  const flags = ['-f', '-F', '--field', '--raw-field', '--input', '-X', '--method', '-iX'];
  for (const path of PROTECTED_PATHS) {
    for (const flag of flags) assertDenied(apiCommands(path, flag));
  }
});

test('dangerous push forms and bare GitHub commands stay denied', () => {
  assertDenied([
    `${WRAPPER}git push origin issue/376 --force`,
    `${WRAPPER}git push origin issue/376 -f`,
    `${WRAPPER}git push origin +issue/376:issue/376`,
    `${WRAPPER}git push origin main`,
    `${WRAPPER}git push origin HEAD:main`,
    `${WRAPPER}git push origin HEAD:refs/heads/main`,
    'gh pr view 376',
    'git push origin issue/376',
  ]);
});

test('allowed API reads stay allowed', () => {
  for (const path of PROTECTED_PATHS) {
    const endpoint = `repos/acme/widgets/${path}/1`;
    for (const suffix of ['', ' --jq .id', ' --paginate', ' -i']) {
      const command = `${WRAPPER}gh api ${endpoint}${suffix}`;
      assert.equal(denied(command), false, command);
    }
  }
});

test('allowed wrapped workflow commands stay allowed', () => {
  const commands = [
    'git push origin MAIN_SHA:refs/heads/epic/339',
    'gh pr create --head epic/339 --base main',
    'git push origin issue/376',
    'git push -u origin issue/376',
    'git push origin origin/main:refs/heads/epic/50',
    'gh pr view 376',
    'gh pr ready 376',
    'gh pr merge 53 --squash',
    'gh pr merge 52 --squash --match-head-commit SHA',
    'gh pr merge 54 --merge',
    'gh pr merge 55 --auto --squash',
    'gh pr checks 376',
    'gh issue view 376',
    'gh issue edit 376 --add-label needs-decision',
    'gh issue close 376 --reason completed',
    'node scripts/agent/release.mjs 376 --merged --session test',
  ];
  for (const command of commands) {
    const wrapped = `${WRAPPER}${command}`;
    assert.equal(denied(wrapped), false, wrapped);
  }
});
