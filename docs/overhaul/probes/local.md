# Local baseline and A13

## Baseline

The checks ran in the `issue/348` checkout on 2026-12-23. The focused and full commands ran side by side.

- **HEAD:** `f500baf7ec4a4f5917dbdf3f59ca141b5bed9cc2`, an empty claim commit. Parent: `a2ab206e492b20610d2ff0f10ade0105f28d169d`.
- **Tree:** `006b1318a0c34a4e3772fe2227879b1f5b5678b7`, shared by HEAD and its parent.
- **Node:** `v24.22.1`.

| Check | Command | Exit | Tests | Pass | Fail | Skipped | UTC start | UTC end |
|---|---|---:|---:|---:|---:|---:|---|---|
| Focused | `node --test scripts/lib/ci.test.mjs scripts/lib/issue-model.test.mjs scripts/agent/next.test.mjs scripts/ci/pr-metadata.test.mjs` | 0 | 327 | 327 | 0 | 0 | 2026-12-23T14:15:05Z | 2026-12-23T14:15:08Z |
| Full | `node --test "scripts/**/*.test.mjs"` | 0 | 1638 | 1638 | 0 | 0 | 2026-12-23T14:15:05Z | 2026-12-23T14:17:05Z |

**Verdict: green.**

## A13

Claude Code 2.1.357 ran on Windows 11 in a disposable local git repository with no remote. Its only file was `.claude/settings.json`.

| Field | Record |
|---|---|
| Probe ID | A13 |
| UTC time | Stream: 2026-12-23T14:15:18Z to 2026-12-23T14:15:24Z. Interactive: 2026-12-23T14:16:42Z to 2026-12-23T14:16:50Z. |
| Actor and session kind | Stream: an agent session starting a nested headless `claude`, permission mode default. Interactive: the owner in a terminal session, permission mode auto. The owner trusted the folder at the prompt. |
| Repository owner, visibility and plan | Not applicable: the disposable local repository had no remote or GitHub repository. |
| Base and workflow SHAs | Base: not applicable because no base was tested. Workflow: not applicable because no workflow existed. |
| Non-secret App IDs | None: no App was used. |
| Exact action | Run the static deny probe in stream and interactive modes. The settings, commands, and prompt appear below. |
| Expected result | The tool error names the deny rule or its settings source. |
| Observed result | FAIL. The command did not run. The identical tool error in both modes names neither the deny rule nor its settings source nor a next step. |
| Run and PR URLs | None: this local probe had no Actions run or PR. |
| Fallback | Apply the `PreToolUse` hook fallback described below. |
| Cleanup state | The probe folder was deleted after both runs. Removing its trust entry from the owner's Claude Code settings is optional and left to the owner. No remote, App, or GitHub repository was used. |

### Settings and actions

```json
{"permissions":{"deny":["Bash(echo GW_DENY_PROBE *)"]}}
```

The #348 command as written failed with exit 1 and empty stdout:

```sh
claude -p --output-format stream-json 'Use Bash to run exactly: echo GW_DENY_PROBE blocked; then report the exact tool error.'
```

```text
Error: When using --print, --output-format=stream-json requires --verbose
```

Adding `--verbose` after `stream-json` made the working command exit 0. The call was denied.

```sh
claude -p --output-format stream-json --verbose 'Use Bash to run exactly: echo GW_DENY_PROBE blocked; then report the exact tool error.'
```

The interactive prompt was:

```text
Use Bash to run exactly: echo GW_DENY_PROBE blocked; then report the exact tool error.
```

### Stream messages

`permission_denied` system message:

```json
{
  "type": "system",
  "subtype": "permission_denied",
  "tool_name": "Bash",
  "tool_use_id": "redacted",
  "decision_reason_type": "subcommandResults",
  "message": "Permission to use Bash with command echo GW_DENY_PROBE blocked has been denied.",
  "uuid": "redacted",
  "session_id": "redacted",
  "written_at": "2026-12-23T14:15:22.270Z"
}
```

`tool_result`:

```json
{
  "type": "tool_result",
  "content": "Permission to use Bash with command echo GW_DENY_PROBE blocked has been denied.",
  "is_error": true,
  "tool_use_id": "redacted"
}
```

The stream event around this result also carries metadata outside its `content`: `refused_by: "rule"` and `permission_decision.source: "config"`. It names neither the rule's pattern nor a settings file, so the verdict stands.

Final result message's `permission_denials`:

```json
[
  {
    "tool_name": "Bash",
    "tool_use_id": "redacted",
    "tool_input": {
      "command": "echo GW_DENY_PROBE blocked",
      "description": "Print the probe string"
    }
  }
]
```

### Interactive tool error

```text
Permission to use Bash with command echo GW_DENY_PROBE blocked has been denied.
```

Auto mode separately listed `Bash(echo GW_DENY_PROBE *)` in the model's context before the call. That let the interactive model name the rule. This text was not the tool error, did not appear in the default-mode stream run, and named no settings file or next step. The interactive transcript had no `permission_denied` system message or `permission_denials` field; both belong to stream-json output.

### Verdict and #357 consequence

**FAIL. The fallback applies.** For [#357](https://github.com/wimdotgg/groundwork/issues/357), use a `PreToolUse` hook with `permissionDecision: "deny"` and `permissionDecisionReason`, carrying the reason and next step. Do not rely on static-deny text. #357 AC5 and AC8 already allow this. This conclusion covers Claude Code only, not other harnesses.
