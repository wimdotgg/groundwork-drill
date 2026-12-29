# Probe records

## Purpose

Probe records preserve observed platform behavior, evidence, fallbacks, and cleanup. Unit tests do not prove GitHub entitlements, event delivery, or token isolation. Use disposable resources and follow the [full probe rules](../07-live-probes.md#owner-sitting-pattern-and-probe-rules).

## Record template

Copy this table for each probe. Use `none` or `not applicable` with a reason where a field does not apply.

| Field | Record |
|---|---|
| Probe ID | |
| UTC time | |
| Actor and session kind | |
| Repository owner, visibility and plan | |
| Base and workflow SHAs | |
| Non-secret App IDs | |
| Exact action | |
| Expected result | |
| Observed result | |
| Run and PR URLs | |
| Fallback | |
| Cleanup state | |

Never record a secret value, machine path, personal name, or email address. Refer to `the owner` where a person matters.

## Safety stops

Stop at once when:

- an unexpected owner identity appears in agent hands;
- a secret value appears in a log;
- a write lands outside the disposable fixture; or
- a merge breaks traceability, passing checks, or non-agent exceptions.

Only the owner creates or deletes repositories and revokes or deletes credentials. Never probe `groundwork`, `wianvdm/winzelle-projects`, or PR `#333`.

## Failed probes

Record the failure and its outcome in the probe file. Add one dated line to the Epic's `## Decisions`. Write the fallback into every affected task's acceptance criteria, or park the dependent stage. Owner repair and rerun needs no criterion change. Keep the probe issue open with `needs-decision` until every probe has a result and every failure has an outcome.

## One sitting in short form

1. **Prepare:** the agent writes the complete runbook on the task branch and checkpoints it.
2. **Ask once:** the agent posts the goal, step count, checklist, cleanup note, and both closing lines in one issue comment. It applies `needs-decision` to the issue and releases the claim for a decision.
3. **Name the ask:** the issue title states the sitting and step count.
4. **Run together:** the owner opens a session. The session removes the label, takes over, and guides each step without releasing between steps. It checkpoints after each probe.
5. **Record:** the session writes every result and fallback, then marks the PR ready when the task is done.

See [Context part 07](../07-live-probes.md#prepare-one-sitting-record) for the exact comment, commands, lease rules, and closure conditions.
