# Workflow

The flow for humans. Rules and contracts live in [spec.md](spec.md); this page shows where you step in.

## Lifecycle

Owner gates are the dark boxes.

```mermaid
flowchart TD
  G([Owner delegates a goal]):::gate --> P[Planner opens epic, sub-issues and plan PR]
  P --> A{{Owner approves the plan/E PR}}:::gate
  A --> PM[Squash plan/E into epic/E]
  PM --> L[Planner opens draft epic/E landing PR]
  L --> N[Workers: next.mjs, then claim.mjs]
  N --> D[Draft PR on issue/N]
  D --> C[Checkpoints, checks and advisory review]
  C --> R[Ready for review]
  R -->|main with protected paths| PP{{Owner approves}}:::gate
  PP --> Q[Merge on green Gate]
  R -->|main without protected paths| Q
  R -->|epic/E child| CM[Green checks; squash]
  CM --> CH[release --merged: close task and hand over]
  CH -->|more children| N
  CH -->|all children merged| SY[Sync main into epic/E; mark landing ready]
  SY --> LR[Second-agent review of the landing head]
  LR --> PP
  Q --> S[Squash merge]
  S --> H[Handover: State section, issue closes]
  S --> RP[release-please PR]
  RP --> M{{Owner merges release PR}}:::gate
  M --> T[Release App tags v*]
  T --> AP{{Owner approves production}}:::gate
  AP --> DP[Deploy]
  DP --> SM[Smoke]
  SM -->|fails| RB[Rollback]
  SM -->|passes| OK([Live])
  D -. needs-decision .-> ND{{Owner answers}}:::gate
  ND -.-> N

  classDef gate fill:#1f2937,stroke:#f59e0b,color:#ffffff,stroke-width:2px
```

## The worker scripts

A worker session runs these as `node scripts/agent/token.mjs exec -- node scripts/agent/<name>.mjs` on Node 24+. Every GitHub call, reads included, goes through `node scripts/agent/token.mjs exec -- `, so GitHub sees the agent App and never your login. A bare `gh` or `gh.exe` is denied outright. Stage 1a (#349, #350, #351) changes diagnostics, makes `next` skip blocked tasks from the list payload, and adds the `release --decision` refusal for an issue without `needs-decision`; acceptance, branch targets, required checks and owner permissions remain unchanged.

For chat intake, reuse an issue with `node scripts/gw.mjs start --issue N`, or validate and create a draft from `.github/groundwork/templates/` with `node scripts/gw.mjs start --type <Feature|Bug|Chore|Spike> --size <S|M> --title <title> --body-file <path>`. Both paths print the claim command; run it before editing. A standalone parentless Feature, Bug, Chore or Spike may leave `## Serves` empty and needs exactly one of `size:S` or `size:M`; a child names `E` criteria of its nearest Epic.

`pr-size` treats Epic pair branches differently once `PR metadata` accepts their contract:

| PR | What counts toward 400 lines and 20 files |
|---|---|
| `epic/E` landing | No cap; the summary still reports its non-excluded line and file totals |
| `sync/E` | Only the non-`main` delta, including conflict resolutions; `size-exception` does not lift the cap |
| Ordinary, child and `plan/E` | The normal non-excluded file list; an owner `size-exception` can turn overages into warnings |

A pair with contract errors stays on the ordinary rule, and its summary names those errors.

Claude Code alone has the `PreToolUse` edit guard: it refuses tracked-file edits and new non-ignored files unless their checkout is on `issue/N`, `epic/N`, `plan/N` or `sync/N`. A refusal names the branch and next commands. Other harnesses follow the written intake rule without that hook.

| Step | Command | Does |
|---|---|---|
| Pick | `next` | Next ready task or takeover candidate, with the reason for every skipped one |
| Take | `claim N --session <id> --agent <model>/<harness>` | Claim commit, `issue/N`, pointer comment, draft PR; or a takeover of an expired or released draft |
| Brief | `resume N --session <id>` | Bounded briefing for a takeover or a revived worker; no writes |
| Save | `checkpoint --session <id>` | Push, rewrite the PR `## State`, post the journal comment. The `Stop` and `PreCompact` hooks run `checkpoint --auto`, which pushes, and also rewrites State and posts the journal when `.artifacts/checkpoint.json` exists |
| Hand back | `release N --decision --session <id>` | Comment the question and options on the issue, apply `needs-decision` to the issue, then release: draft again, released marker. The command exits 1 and changes nothing without the issue label; a PR label does not count |
| Close out | `release N --merged --session <id>` | After a merge to `main`, posts the handover. Chained after a child squash into `epic/E`, closes the task as completed and posts the handover |

Marking ready, enqueueing to `main` (`gh pr ready`, `gh pr merge N --auto --squash`) and merging a child to `epic/E` (the spec 7.1 chain) all run through the wrapper. The session id is the harness session id, so the hooks match the PR footer. Subagents share their parent's id and fire no hooks; parallel workers are separate top-level sessions. Exit 3 from `resume`, `checkpoint` or `release --decision` means the PR footer names another session: stop. When `release --decision` prints an Agent-footer repair command instead, repair the PR body as directed and rerun. Exit 3 from `claim` means held or not ready: run `next` again. Details in [6.3, 6.4](spec.md) and [13](spec.md).

Planner and reviewer sessions use two more scripts, driven by the `groundwork-planner` and `groundwork-reviewer` skills:

| Role | Command | Does |
|---|---|---|
| Planner | `plan-lint N [--post]` | Lints the epic's plan and prints lane width; `--post` creates or updates the one report comment. `plan-lint.yml` posts it on epic events too |
| Planner | `plan-lint N --close` | Checks the epic against the close list (4.5) before you close it; writes nothing |
| Reviewer | `review-queue` | Ready PRs to the default branch, Dependabot included, whose second-agent review does not count under Gate's rule, and reviewed Dependabot minor and patch PRs to enqueue. A review counts with a `Reviewer:` line first or last, on the current head or before clean base updates that Gate recomputed. Release PRs and PRs into `epic/E` are absent. It does not exclude your own session |

Sections: planning [6.2](spec.md), worker loop [6.3](spec.md), PR contract [7](spec.md), CI [8](spec.md), rulesets [9](spec.md), releases [11](spec.md).

## Your touchpoints

- Approve Epic plans: read the open `plan/E` PR and approve it once it reads right. With your approval its merge authorizes the children; standalone tasks need no plan. While `PR metadata` is a required check (here until #389, in a project until its own switch to Gate), also apply the `accepted` label to the Epic, because that check asks for it. An Epic in `legacyEpics` (here #334) has no plan file: its `accepted` label is the approval.
- Answer `needs-decision` issues. The agent stops and waits (6.6).
- Approve PRs to `main` that touch protected paths (CODEOWNERS, 9.4), and review those changes at each Epic landing.
- Approve admin runs in the browser or the GitHub mobile app (section 12).
- Merge release PRs (section 11). They touch the manifest, so they need your approval too.
- Approve each production deploy (the `production` environment, 10.1). A failed smoke rolls back to the previous release and the run still fails; the release notes carry the deploy record.
- Approve kit updates: `kit-update` PRs touch `.github/`, so they need your approval. An update that would delete kit files is refused until the project has finished its own switch to Gate ("Gate in a project" in [setup](setup.md)); after that, `--allow-deletions` lets it delete the listed files (`kit-update.mjs` in [13.1](spec.md)).

Other PRs to `main` merge on a green Gate. Children into `epic/E` merge on green checks alone, with review threads resolved.

**Without a session,** once its lane is named, the sweep brings an approved green PR up to date and merges it, syncs and merges an approved landing, opens the Chore issue of a Dependabot PR and merges it, and publishes an approved release. **Left to a session or to you:** every review and approval, a conflict (one comment says `say: continue #N`), a red or missing check, an open review thread, and a full sweep by hand where no event starts one, for example for a PR in conflict.

Gate, one check that will replace `Check`, `PR metadata` and `pr-size`, is built, was drilled in the drill repository ([#396](https://github.com/wimdotgg/groundwork/issues/396)) and is off here. It judges only when the repository variable `GATE_MODE` is `shadow` or `active`; in `shadow` it reports and can neither allow nor block a merge. No session sets that variable: you switch Gate on in [#389](https://github.com/wimdotgg/groundwork/issues/389), after the landing [#426](https://github.com/wimdotgg/groundwork/issues/426), along the [runbook](overhaul/cutover-gate.md). [#397](https://github.com/wimdotgg/groundwork/issues/397) then removes the three old jobs and the protected-label automation. The project's own checks stay: Gate reads their names from `checks.required` and passes only when each has passed.

When Gate refuses a PR, its comment says what is wrong and the next step. When it refuses PRs that follow the rules and a rerun does not help, use "Broken Gate" in the runbook. Contract: [spec 7.2](spec.md#72-gate).

## Your inbox

`node scripts/gw.mjs status` tells any session what can continue, what died and what waits for you, with the age and the next step of each item ([6.9](spec.md)).

`node scripts/agent/token.mjs exec -- node scripts/human/inbox.mjs` lists only what waits for you: Epics whose plan needs a step, `needs-decision` issues, PRs on protected paths awaiting your approval, the release PR, pending `production` and `admin` approvals, alert issues, orphaned claims. `--json` prints the sections. A section the App cannot read prints `unreadable` (403 or 404). It prints links; you act in the browser.

## Admin tiers

| Tier | Scope | Your action |
|---|---|---|
| 0 | Normal work, agent App | none |
| 1 | Settings as code (`settings.json`, `labels.json`, `rulesets/*.json`) | Approve the PR, then the `admin` run |
| 2 | One-off ops: `bootstrap`, `bootstrap-pass2`, issue types, `selftest`, `script`, cleanup | Read the run summary, approve the `admin` run. The run name carries op, target and args; `check` runs at the end of each bootstrap |
| 3 | Apps, billing, org ownership, secret values, App private key rotation (agent, admin, release) | You, in the browser |

Detail in [section 12](spec.md).

## What agents never do

Force-push or rebase, push to `main`, bypass checks, change rulesets or secrets, or merge their own protected-path changes to `main` without your approval. The full list is in [AGENTS.md](../AGENTS.md); the enforcement is in [sections 9 and 17](spec.md).
