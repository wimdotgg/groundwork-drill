# Overhaul context

These files are the canonical record of the owner-approved groundwork overhaul from baseline commit `ea45538` (`v0.11.1`) to the target workflow.
The 12 stages (`S0` through `S6D`) and 105 tasks, six of them not planned, end with the additive conversion of `wianvdm/winzelle-projects` and retirement of the legacy admin runner, using free GitHub tiers and public repositories.

## Authority order

1. **Owner decisions (`## Decisions` in the Epic and [Context part 01](01-goal-and-decisions.md)):** dated owner answers win over any earlier recommendation or design text.
2. **Repository behavior (`docs/spec.md` and live code):** once a stage merges its changes, `docs/spec.md` and the codebase win over historical design notes where they differ.
3. **Context parts 00 to 09:** carry the full design, stage contracts, live probe procedures, defect dispositions, and platform facts so any session on any device can resume without local files.

Since 2026-12-23 every task collects on `epic/334`. Two landings put the work on `main`: `#426` and `#440`. Where a part names `main` or a stage branch as a task's target, read `epic/334`. The epic body has the full rule.

## Documents and records

| Part | Title | Repository path | Contents |
|---|---|---|---|
| 00 | Context part 00: Index | [README.md](README.md) | Purpose, authority order, document index, entry point, and update rules |
| 01 | Context part 01: Goal and decisions | [01-goal-and-decisions.md](01-goal-and-decisions.md) | Owner goals, fixed principles P1 to P8 (traceability, guidance, autonomy, any-session intake, atomic epics, tunable strictness, easy adoption, zero cost), agreed answers, and dated owner decisions |
| 02 | Context part 02: Target workflow | [02-target-workflow.md](02-target-workflow.md) | One-page workflow overview, owner waiting points, settled design questions Q1 to Q7 (repo visibility, release scope, broken-Gate recovery, epic approvals, second-agent review, approval timing, two vs. three Apps), effort comparison against baseline, and the two-App keeper model |
| 03 | Context part 03: Decision trees: intake to stuck work | [03-decision-trees-build.md](03-decision-trees-build.md) | Decision trees T1 to T7 covering session intake, sizing, branch claims, checks and merge, explicit approvals, epic landing, and stalled work |
| 04 | Context part 04: Decision trees: change to settings drift | [04-decision-trees-change.md](04-decision-trees-change.md) | Decision trees T8 to T13 covering splits and reverts, parallel work, outsiders and dependency bots, releases, new and converted setup, and settings drift |
| 05 | Context part 05: Checks, settings and scenarios | [05-checks-settings-scenarios.md](05-checks-settings-scenarios.md) | Failed-check guidance contract, configurable and fixed settings, all 66 traced scenarios, and how each principle is enforced |
| 06 | Context part 06: Stages and changeover | [06-stages-and-changeover.md](06-stages-and-changeover.md) | Stage structure (`S0` to `S6D`), Epic criteria (`E1` to `E10`), stage locks, rule-transition bridges, full 105-task index (six not planned), changeover rules, finish/stop procedures, and baseline module verdicts |
| 07 | Context part 07: Live probes | [07-live-probes.md](07-live-probes.md) | Local baseline checks, owner sitting pattern, safety rules, and all 19 live platform probes (`A1` to `A19`) plus Stage 6 verification runs with verbatim workflows, commands, pass/fail criteria, and fallbacks |
| 08 | Context part 08: Defects and dispositions | [08-defects-and-dispositions.md](08-defects-and-dispositions.md) | All 22 reviewed defects (`K1`, `K2`, `C1` to `C12`, `SS-1` to `SS-8`), PR `#333` recovery runbook, `K2` event-policy runbook, old-review issues `RE1` to `RE12`, potential issues `Q1` to `Q14`, deletion candidates, and unproven baseline items |
| 09 | Context part 09: Platform facts and rejected ideas | [09-platform-facts-and-rejected-ideas.md](09-platform-facts-and-rejected-ideas.md) | Vendor-documented GitHub and harness platform facts (`B1-1a` to `B2-6`), free-tier limits, unproven assumptions summary, design choices, review history, and rejected ideas |
| — | Stage log | [log.md](log.md) | Dated entries from every stage gate and closing task |
| — | Probe records | `probes/` | Written by probe tasks (`local.md`, `stage-2.md`, `stage-4-apps.md`, `stage-4-approvals.md`, `stage-5.md`, `stage-6.md`) |
| — | Conversion records | `conversion/` | Written during Stage 6 (`look.md`, `rehearsal.md`, `decisions.md`, `install.md`, `on.md`) |

Bootstrap does not copy `docs/overhaul/` into generated projects.

## Start here

The epic body (issue #334) is the briefing. Read it and your one task issue first. Open another part only when this table says your task needs it.

| Part | Read it when | File |
|---|---|---|
| 0 | you need the index of all parts and records | [README.md](README.md) |
| 1 | a decision or its reason is unclear | [01-goal-and-decisions.md](01-goal-and-decisions.md) |
| 2 | you need the target workflow in full, or the two-App model | [02-target-workflow.md](02-target-workflow.md) |
| 3 | your task implements intake, claims, checks, approvals or epic landing | [03-decision-trees-build.md](03-decision-trees-build.md) |
| 4 | your task implements reverts, parallel work, outsiders, releases, setup or drift | [04-decision-trees-change.md](04-decision-trees-change.md) |
| 5 | you write a check message or a setting | [05-checks-settings-scenarios.md](05-checks-settings-scenarios.md) |
| 6 | a stage changes a rule (`B` codes), or you land or close a stage. Longest part: search it, do not read it through | [06-stages-and-changeover.md](06-stages-and-changeover.md) |
| 7 | your task is a probe (`A` codes) | [07-live-probes.md](07-live-probes.md) |
| 8 | your task repairs a defect (`K`, `C`, `SS`, `RE` codes) or touches PR #333 | [08-defects-and-dispositions.md](08-defects-and-dispositions.md) |
| 9 | you rely on how GitHub or a harness behaves, or want to revive a rejected idea | [09-platform-facts-and-rejected-ideas.md](09-platform-facts-and-rejected-ideas.md) |

## Sync with the task's base

Before a claim, a fresh session runs `git fetch origin && git switch --detach origin/epic/334`. Every worker runs `git fetch origin` and `git merge origin/epic/334` before claim, resume, or ready. Never rebase.

Scripts and rules always run from a checkout of `origin/epic/334`.

## Sessions without the agent App key

A session without the agent App key can read the public Epic and `docs/overhaul/` files in a browser, but cannot claim, comment, or push. It stops with the setup page link and does not fall back to the owner's login.

## How to change these documents later

- **Owner decisions:** an owner decision changes only when the owner explicitly states a new decision. Record a dated line in the Epic's `## Decisions` section and update `docs/overhaul/01-goal-and-decisions.md` in the next PR.
- **Stage progress:** every stage gate and closing task appends a dated entry to `docs/overhaul/log.md` covering task re-checks, upcoming owner steps, and the seven end-of-stage invariant answers.
- **Probe and conversion results:** probe tasks write full results (without secret values) in `docs/overhaul/probes/<stage>.md` and add any fallback line to the Epic's `## Decisions` and affected task acceptance criteria. Stage 6 tasks write `winzelle-projects` verification and cutover records in `docs/overhaul/conversion/`.
- **Spec updates vs. design history:** as stages merge, `docs/spec.md` becomes authoritative for shipped behavior. Keep `02` through `09` as the overhaul record unless a task's outcome explicitly requires updating them (such as `S6D-F`, the final task, updating `README.md` and `log.md` at completion).
- **Formatting and public hygiene:** keep plain, short sentences, neutral descriptions of any gap, UTC timestamps ending in `Z`, and zero local machine paths, email addresses, or unexplained shorthand codes.
