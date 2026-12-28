# Context part 06: Stages and changeover
This document defines the 12 approved overhaul stages (`S0` through `S6D`), the 105 tasks (six not planned), stage locks, transition bridges (`B1` through `B35`), changeover rules, stop/finish procedures, and baseline module disposition agreed on 2026-12-22.

## Approved scope and epic shape

The owner approved the entire overhaul plan (`S0` through `S6D`) on 2026-12-22: **1 Epic, 12 stage issues, and 95 tasks (108 issues total)**, now 105 tasks and 118 issues since #464, #467, #477, #480, #481, #484, #485, #488, #489 and #491 (2026-12-25T21:59Z). Six tasks are not planned. Depth 3 is allowed because the Epic has more than 12 tasks.

The collecting branch is `epic/334`. The task tables below are historical, including their `Lands on` and `Blocked by` columns: every task collects on `epic/334` except `#426`, which lands on `main` before the conversion, and `#440`, which lands on `main` at the end. Live issues give current blockers and scope. `epic/339`, `epic/340`, `epic/342`, `epic/343` and `epic/344` in the tables below were planned and never created.
`S2-8` (#368), `S3-LD` (#378), `S4A-6` (#386), `S5-LD` (#407), `S6A-LD` (#417) and `S6D-10` (#439) are not planned. Their rows record the replaced plan; do not claim them or create another collecting branch. The id `S4A-6` is used twice: without a number it means #386, and the Bug `S4A-6` (#480) is always named with its number.
`S0-3` (#442, claim base) joins stage 0; `S4A-LD` (#389) moved to 6B as `S6B-A`, the live activation; `S4B-9` (#397) moved to 6D after #389.

**Identifier legend:** `S0`–`S6D` name the 12 stages (and `<stage>-<n>`, `<stage>-G` gate, `<stage>-P` probe, `<stage>-LD` landing, `<stage>-C` closing, `<stage>-F` final task); stage branches were dropped on 2026-12-23. `E1`–`E10` are this Epic's success criteria; `B1`–`B35` are rule-transition bridges; `A1`–`A19` are live platform probes (Context part 07); `D1`–`D5` and `Q1`–`Q7` are owner roadmap decisions and design questions (Context parts 01 and 02); `K1`–`K2`, `C1`–`C12`, and `SS-1`–`SS-8` are baseline defects, and `RE1`–`RE12` are baseline review issues (Context part 08); `D7` is the current spec decision requiring PRs to target `main`.

- **Stage issue type:** `Feature` (from `.github/groundwork/templates/feature.md`), never `Epic` (`next` stops walking at nested Epics, and `inbox` would list every stage under epics awaiting acceptance). No `size:*` label goes on a stage issue.
- **Task types:** `Feature`, `Bug`, `Chore` or `Spike`. `release --merged` accepts a standalone Spike or one with any Epic ancestor; it requires the Spike's decision record and appends the dated `## Decisions` line only when a nearest Epic exists.
- **Stage order:** `S0 -> S1A -> S1B -> S2 -> S3 -> S4A -> S4B -> S5 -> S6A -> S6B -> S6C -> S6D`.
- **Stage closing:** the session that merges the closing task runs `node scripts/agent/token.mjs exec -- gh issue close <stage> --reason completed` right after `release.mjs --merged`. The next gate verifies it and closes it if missed. The closing task gets one second-agent review of the stage's whole diff before it merges. Never close a stage issue early (`next` skips children of closed issues). `#427` is the exception: its PR merge closes stage 6B, but `#427` stays open until its release is published.

### Epic criteria (`E1` to `E10`)

| ID | Outcome | Stages |
|---|---|---|
| `E1` | Every block states what failed, why, and the next step where the agent reads it | `S1A` |
| `E2` | A plain request gets an issue before implementation; a small standalone issue merges without a wrapper epic | `S1B` |
| `E3` | An epic collects its children on `epic/N` and lands on `main` as one squash | `S2` |
| `E4` | The reviewed defects are repaired and PR `#333` has an outcome | `S1B` (`S1B-K2`), `S3`, `S6B` (`#389`) |
| `E5` | One trusted `Gate` check decides merges to `main`, including a second agent's review of the current head; children merge on checks alone | `S4A`, `S4B`, `S6B` (`#389`), `S6D` (`S4B-9`, `#397`) |
| `E6` | Approved work finishes without an open session | `S5` |
| `E7` | Any public repository can be checked read-only and adopted additively, with two Apps and visible drift | `S6A`, `S6B` |
| `E8` | `wianvdm/winzelle-projects` runs on groundwork; no existing issue, label, ruleset, or deploy changed without the owner's per-item decision | `S6C` |
| `E9` | The admin runner and the transitional rules of this epic are retired | `S6D` |
| `E10` | Any session on any device can resume from the epic, and the repository works after every stage | All gates, closings, `S0`, `S6D-F` |

### Key order and structure moves

Compared with earlier drafts, the contract places work where dependencies and safety require it:

| Move | Reason |
|---|---|
| Live probes move into the stage they validate (`S2-P`, `S4A-P1`, `S4A-P2`, `S5-P`, `S6B-P`) | Avoids ~21 manual owner steps before the first code relief (`S0-1`, `S0-2`, `S1A-1`); parking a stage parks its probes |
| `A13` (static deny check) placed in `S0-2` | Local workspace check; no owner step required |
| `A16` (identity per session kind) placed in `S2-P` | Shares the disposable test App created for `A2`; does not delay `S1B` |
| `A19` (ruleset import) placed in `S4A-P2` | First needed for the `Gate` rulesets |
| `K2` (`protected-labels` event policy as code) moved from `S3` into `S1B-K2` | Owner selected policy-as-code; must land before the first live settings apply (`#389`) so sync does not overwrite manual policy |
| `S1A-3` (`next` skips blocked tasks from list payload) added early | Prevents ~1,000 API calls per `next` run across an 89-task epic |
| Five stage landings and their support tasks added (`S2-8`, `S2-9`, `S4A-6`, five `-LD` tasks) | One owner review per stage from stage 3 where safe; stages 3, 4A, 5, 6A and 6B were to collect build tasks on `epic/<stage>`. Dropped 2026-12-23: every task collects on `epic/334` |
| `S1B-H` (Claude Code pre-edit hook) approved by owner | Normal task in `S1B`, Claude Code only |
| `S4` split into `S4A` (build `Gate` off by default) and `S4B` (cutover and delete old jobs/labels) | Respects the 12-child parent limit and isolates cutover risk |
| `S6` organized in four stages (`S6A`, `S6B`, `S6C`, `S6D`) | Covers Look/additive install, two-App drift/migrations, `winzelle-projects` conversion, and admin-runner retirement |
| Opening gate absorbed into opening probe/rehearsal for `S2`, `S4A`, `S5`, `S6B`, `S6C` | Removes five pure-ceremony gate issues (`S2-G`, `S4A-G`, `S5-G`, `S6B-G`, `S6C-G`); `S2-P`, `S4A-P1`, `S5-P`, `S6B-P`, and `S6C-1` run the gate re-check first |
| Early Look (`S6A-L`) runs immediately after `S6A-2` | Target repository facts shape `S6A-3` through `S6A-6` |
| Final bridge removal (`S6D-F`) placed inside `S6D` | The epic has 12 stage slots (`S0`..`S6D`); no 13th stage is possible |

## Stage locks

```
stage:        <prev>-C -> <stage>-G (or opening probe/rehearsal) -> build tasks -> <stage>-C
```

- Dependency links sit on tasks only (never on stage issues). Every task holds a direct open blocker in the chain.
- `S0-2` acts as the gate for `S1A`.
- **Landing lock:** only `#426` and `#440` target `main`. `#389` follows `#426` and its sync; `#427` follows `#389`; `#440` follows `#438`. Every other task targets `epic/334`, and the next stage's first task stays blocked by the prior `-C`.
- **Gate duties** (`S1B-1`, `S3-1`, `S4B-A`, `S6A-1`, `S6D-G`, plus the gate check inside `S2-P`, `S4A-P1`, `S5-P`, `S6B-P`, `S6C-1`): append a dated entry to `docs/overhaul/log.md` (`S4B-A`: to its record `docs/overhaul/gates/stage-4b.md`) verifying that (1) the prior stage issue closed `completed` and answered the 7 invariant questions, (2) every task in the entering stage was re-checked against current `epic/334` (Touches, line estimate, acceptance criteria, blockers), (3) every applicable bridge `B1`..`B35` is an acceptance criterion on its carrying task, (4) `plan-lint <epic>` passes, (5) upcoming owner steps and entry conditions are listed, and (6) one dated line is added to the Epic's `## Decisions` after merge.
- **Closed-blocker rule:** closing a blocker (`completed` or `not planned`) unlocks dependent tasks (`issue-model.mjs`), so probe tasks stay open with `needs-decision` until every probe has a result or fallback.

## Transition bridges (`B1` to `B35`)

CI validators run from the PR base commit, so a PR is judged by existing base rules until the new rules merge. These 35 bridges ensure no task of this Epic becomes unclaimable or unmergeable mid-flight:

| ID | Rule changing | Changed by | Risk to open Epic tasks | Bridge | Carried by |
|---|---|---|---|---|---|
| `B1` | `accepted` on ancestor Epic | `S4B-10`, `Gate` | Readiness switches to merged `plan/E` PR; this Epic has none | Config key `legacyEpics: [<epic>]`; open listed Epics still use valid `accepted` label | `S4A-1`, `S4A-3`, `S4B-10`, `S6D-F` |
| `B2` | `accepted` label in `labels.json` | `S4B-9` (#397) | `apply-settings` deletes undeclared labels | Keep `accepted` in `labels.json` and `labelActors` until `S6D-F` | `S4B-11`, `S6D-F` |
| `B3` | Label validity | `S4B-9` (#397) | None (`validLabels` reads timeline actors) | Keep `validLabels` | `S4B-11` |
| `B4` | `Serves` parent check | `S1B-1`, `S1B-3` | Checking `Serves` against direct parent fails on depth-3 stage `Feature` | Check `Serves` against nearest ancestor of type `Epic` | `S1B-3` |
| `B5` | Standalone tasks in `next` | `S1B-3` | Wider candidate list could offer stage grouping issues | Issues with sub-issues are never offered or claimable | `S1B-3` |
| `B6` | Branch base in `claim` | `S2-2` | Hardcoding `epic/<parent>` would break this Epic | Use the existing `epic/E` of the nearest Epic ancestor; otherwise `main`. This epic uses `epic/334`. | `S2-2` |
| `B7` | Allowed PR base | `S2-3`, `S2-9`, `S4A-3` | Requiring `epic/E` base would reject this Epic's PRs | With `epic/E` present, children target it; only landing tasks target `main` | `S2-3`, `S2-9`, `S4A-3` |
| `B8` | Plan file and landing PR | `S2-1`, `S2-3`, `S2-9` | Could demand `docs/plans/E.md` on non-epic PRs | Epic plan rules apply only to `epic/E`; only `#426` and `#440` land on `main`, as `issue/426` and `issue/440`; a listed legacy Epic's landing needs no plan file because the Epic's `accepted` label, later `legacyEpics`, is its plan approval | `S2-3`, `S2-9` |
| `B9` | Protected `/docs/plans/` | `S2-1` | Putting Epic logs there would require owner review on every gate | Keep overhaul logs and records in `docs/overhaul/` | `S0-1`, `S2-1` |
| `B10` | Required check names | `S4B-8`, `S4B-A`, `S4B-9` | Removing old jobs or requiring `Gate` out of order blocks all PRs | Merge the rulesets into `epic/334` -> drill them in the drill repository (`S4B-A`) -> land (`#426`) -> switch on here (`#389`) -> delete the old jobs (`S4B-9`). No other PR is open into `epic/334` from `#426` until `#389` closes | `S4B-A` |
| `B11` | `Gate` fault after cutover | `S4B-A` onward | Broken `Gate` blocks its own repair PR | `Q3 = A`: owner temporarily disables ruleset for one recorded repair PR | `S4B-A` |
| `B12` | Merge queue retirement | `S5-3` | Docs/skills still say "enqueue" | Keep `gh pr merge --auto --squash` (arms auto-merge without queue); update docs in same PR | `S5-3`, `S5-C` |
| `B13` | Up-to-date `main` branches | `S5-3` | Advancing `main` invalidates reviews (`dismiss_stale_reviews_on_push`) | `S4A-Q1` encodes `A7` clean-update behavior and whether a landing approval survives a sync after `S5-C`; if `A7` fails, request approval again | `S4A-Q1`, `S5-3` |
| `B14` | Reviewer line | `S4A-Q1`, `S4B-Q2` | Misread line blocks merge after cutover | Keep exact `Reviewer: <model>/<harness> · session <id>` and current-head rule; drill before apply | `S4A-Q1`, `S4B-A` |
| `B15` | PR size limits (400 lines) | `S2-4`, `S2-9`, `S4A-4` | `S0-1`, `S4B-9`, `S6D-1`..`S6D-3` exceed 400 lines; a landing contains the whole epic | `S0-1` and `#426` use owner exceptions on the pull request. Later oversized tasks and `#440` use Gate exceptions | `S2-9`, `S4A-4`, `S4B-A` |
| `B16` | Test/fixture deletions | `S4A-4` | `S4B-9`, `S6D-1`..`S6D-3` delete tests/fixtures | `Gate` recorded integrity exception naming deleted files before owner review; landing integrity is judged from `main` over the whole epic | `S4A-4`, `S4B-A` |
| `B17` | `size:S`, `size:M` | `S5-1` | Renaming strands open tasks | Preserve `size:S` and `size:M` names and semantics | `S5-1` |
| `B18` | Titles and issue headings | `S1B-1`, `S1B-2`, `S2-1`, `S4A-3` | Adding required headings marks open issues `needs-format` | Only relax; `REQUIRED_HEADINGS`, `TITLE_TYPES`, and State fields gain nothing while Epic is open | `S1B-1`, `S4A-3` |
| `B19` | Config keys | `S4A-1`, `S5-1`, `S6B-3`, `S6D-8`, `S6D-F` | Unknown/missing key breaks config loader | `S4A-1` accepts old and new; keys leave config before loader; `accounts.agent` never changes; `S6D-8` removes `apps.admin` and `app:admin` together; `S6D-F` removes `legacyEpics` from config and loader | `S4A-1`, `S6B-3`, `S6D-8`, `S6D-F` |
| `B20` | Settings keys | `S4B-8`, `S6B-1`, `S6B-3` | `settings-plan` reads PR settings with base loader | Land loader support one PR before new key (`S6B-1` before `S6B-3`) | `S6B-1` |
| `B21` | Scripts run from worktree | `S2-2`, `S2-5`, `S4B-10`, `S6D-1` | Stale worktree uses old claim/check scripts | Always `git fetch`, then merge `origin/epic/334`, before claim/resume/ready | `S0-1`, all gates |
| `B22` | `next` API call load | Epic size (105 tasks, 6 not planned) | ~11 calls per task risks API budget without retry | `S1A-3` skips blocked tasks from list payload; until then use `claim N` from the Epic | `S1A-3` |
| `B23` | `release --decision` | `S1A-2` | Never checks/sets `needs-decision` label | Refuse with next step if issue lacks `needs-decision` | `S1A-2` |
| `B24` | Actions policy (`K2`) | `S1B-K2`, `S2-C` | Full settings sync could overwrite manual policy | Policy-as-code lands in `S1B-K2` before the `S2-C` drill import and the live apply in `#389`; read back after each | `S1B-K2`, `S2-C` |
| `B25` | Edit hook (`S1B-H`) | `S1B-H` | Could block workers or probe notes | Allow on `issue/N`, `epic/N`, `plan/N`, `sync/N`, ignored paths, and outside repo; fail open with warning | `S1B-H` |
| `B26` | Deny rules and hooks | `S3-6`, `S3-7` | New deny pattern could match epic commands | Test section 7 `gh` commands against updated rules | `S3-6` |
| `B27` | Dependabot rules | `S3-2`, `S4A-3`, `S5-4` | Affects PR `#333` only | Explicit `#333` recovery path in `#389` after `#426` | `S3-2`, `#389` |
| `B28` | Release flow | `S2-7`, `S5-5` | A stage must not hold a release before any behaviour reaches `main` | Hold from `#426` until `#427` | Every stage closing task |
| `B29` | `plan-lint` overlap check | `S2-5` | Stricter Touches check (`SS-1`) could flag this Epic | Run updated `plan-lint` on this Epic and adjust Touches in `S2-5` if needed | `S2-5` |
| `B30` | Stale-work rules | `S5-1` | Locked future tasks sit open for weeks | Stale checks apply to claimed drafts and ready PRs only | `S5-1` |
| `B31` | Settings applies | `S6D-1`..`S6D-3` | No later task can run the admin runner | Last admin apply is in `#389`; `S6D-8`/`S6D-F` need no admin apply | `#389` |
| `B32` | `apply-settings` in `6B`/`6C` | `S6B-3` | Migrated keys break runner while projects still use it | Keep `apply-settings` and `check` tests green on migrated files until `S6D-3` | `S6B-3` |
| `B33` | Stage branches | `S2-8`, `S2-9`, `S4A-6`, `S5-3` | An open task loses its valid base, or the sweep updates a landing head directly | Both bases pass for tasks of a label-accepted Epic; any PR to `main` with head `epic/N` gets `sync/N`, never a direct head update; removed by `S6D-10`, then resolver and Gate pair rule by `S6D-F`. Dropped 2026-12-23 with the stage branches | `S2-9`, `S4A-6`, `S5-3`, `S6D-10`, `S6D-F` |
| `B34` | Landing lock | `S2-9`, `S4A-6` | A landing closes while sibling work remains open | `-LD` follows the branch tasks; `-C` follows `-LD`; the next stage follows `-C`; a landing closes only an open, unblocked leaf that blocks every other open stage task. Dropped 2026-12-23 with the stage branches | Every `-LD`, `S2-9`, `S4A-6` |
| `B35` | Landing PR lifecycle | `S2-8`, `S2-9` | A landing is drafted, leased, or lost after a branch child merges | Landing PR is ready with no lease; `claim` and `release --decision` print the next step without changing it; `resolve-thread` accepts it; branch children close through `release --merged` and are not offered while open. Dropped 2026-12-23 with the stage branches | `S2-8` |

## Stage breakdown and 105-task index (6 not planned)

Line numbers in `Touches` (`X*` expands to `X.mjs` and `X.test.mjs`) are estimated changed lines; `!` marks PRs exceeding 400 lines that require an exception.

### Stage 0 (`S0`): Prove first (3 tasks)

**Goal:** Commit the overhaul context documents (`S0-1`), base claims on the nearest Epic branch (`S0-3`), and verify the local baseline plus the local `A13` deny probe (`S0-2`). `S0-2` serves as the entry gate for `S1A`.

| ID | Task | Type, size | Lines | Blocked by | Touches | Source | Lands on |
|---|---|---|---|---|---|---|---|
| `S0-1` | Commit the overhaul context documents | Chore M | 1900! | none | `docs/overhaul/README.md`, `01-goal-and-decisions.md`..`09-platform-facts-and-rejected-ideas.md`, `docs/overhaul/log.md` | Epic context | `main` |
| `S0-2` | Local baseline and probe kit (closes `S0`, gate for `S1A`) | Chore M | 250 | `S0-1` | `docs/overhaul/probes/README.md`, `docs/overhaul/probes/local.md`, `docs/overhaul/log.md` | Stage 0 local baseline; `A13` | `main` |

- **Owner steps:** apply `size-exception` on the `S0-1` pull request, not its issue, after the session requests it with one PR comment and accept the Epic. **Back-out:** revert `S0-1`, `S0-3` and `S0-2`; repository code on `main` is unchanged.

### Stage 1a (`S1A`): See why it stopped (4 tasks)

**Goal:** Print validator reasons in job logs (`E1`), improve agent recovery diagnostics (`SS-5`, `SS-6`), and reduce `next` API calls (`B22`).

| ID | Task | Type, size | Lines | Blocked by | Touches | Source | Lands on |
|---|---|---|---|---|---|---|---|
| `S1A-1` | Print validator reasons in the job log | Bug M | 180 | `S0-2` | `scripts/lib/ci*`, `docs/spec.md` | 1a PR 1; `RE4` | `main` |
| `S1A-2` | Recovery diagnostics; refuse `release --decision` without label | Bug M | 330 | `S0-2` | `scripts/agent/checkpoint*`, `resume*`, `release*`, `resolve-thread*` | 1a PR 2; `SS-5`, `SS-6`, `B23` | `main` |
| `S1A-3` | `next` skips blocked tasks from the list payload | Chore S | 130 | `S0-2` | `scripts/agent/next*` | `B22` | `main` |
| `S1A-C` | Stage 1a evidence (closes `S1A`) | Chore S | 80 | `S1A-1`, `S1A-2`, `S1A-3` | `docs/spec.md`, `docs/workflow.md`, `docs/overhaul/log.md` | 1a PR 3 | `main` |

- **Owner steps:** none; children merge on checks alone. No settings apply needed. **Back-out:** revert `S1A-C` and diagnostic PRs; exits and summaries revert cleanly.

### Stage 1b (`S1B`): Chat makes the issue (7 tasks)

**Goal:** Support parentless standalone tasks (`E2`), fix PR-only `needs-decision` (`SS-2`), ship `gw start` (`S1B-4`) and the Claude Code pre-edit hook (`S1B-H`), and codify the `protected-labels` event policy (`S1B-K2`).

| ID | Task | Type, size | Lines | Blocked by | Touches | Source | Lands on |
|---|---|---|---|---|---|---|---|
| `S1B-1` | Entry gate and standalone body syntax | Feature M | 320 | `S1A-C` | `scripts/lib/issue-model*`, `scripts/ci/issue-format*`, `docs/overhaul/log.md` | Gate; 1b PR 1 | `main` |
| `S1B-2` | Explain standalone and child `Serves` in both template sets | Chore M | 160 | `S1B-1` | `.github/groundwork/templates/{feature,bug,chore,spike}.md`, `.github/ISSUE_TEMPLATE/{feature,bug,chore,spike}.yml`, `scripts/lib/templates.test.mjs` | 1b PR 2 | `main` |
| `S1B-3` | Standalone tasks become claimable and mergeable | Feature M | 400 | `S1B-2` | `scripts/agent/next*`, `scripts/ci/pr-metadata*`, `scripts/ci/fixtures/pr-metadata.json`, `scripts/lib/issue-model*`, `docs/spec.md`, `AGENTS.md` | 1b PR 3; `SS-2`, `RE3` | `main` |
| `S1B-4` | `gw start` | Feature M | 310 | `S1B-3` | `scripts/gw*`, `scripts/kit-update*`, `AGENTS.md`, `README.md` | 1b `gw start` PR | `main` |
| `S1B-H` | Claude Code hook: no first edit without an issue | Feature M | 250 | `S1B-4` | `scripts/agent/edit-guard*`, `.claude/settings.json`, `AGENTS.md` | Approved 2026-12-22 | `main` |
| `S1B-K2` | `protected-labels` event policy as code | Bug M | 390 | `S1B-3` | `.github/groundwork/settings.json`, `scripts/lib/settings*`, `scripts/groundwork/apply-settings*`, `scripts/groundwork/check.test.mjs`, `scripts/owner/setup*`, `docs/setup.md`, `docs/spec.md` | `K2` (`D1 = A`); moved from Stage 3 | `main` |
| `S1B-C` | Stage 1b evidence (closes `S1B`) | Chore S | 120 | `S1B-H`, `S1B-K2` | `docs/spec.md`, `docs/workflow.md`, `README.md`, `docs/overhaul/log.md` | 1b PR 4 | `main` |

- **Owner steps:** create the drill repository, a disposable public repository whose `main` is a copy of `epic/334`. No child approvals; children merge on checks alone. **Back-out:** revert `S1B-3` and dependents together; existing standalone issues stay open as data while accepted-Epic work continues.

### Stage 2 (`S2`): Whole epics on today's checks (10 tasks)

**Goal:** Add `epic/N`, `plan/N`, `sync/N`, child base selection, explicit child close, aggregate Epic size exemption, and `epic/*` ruleset (`E3`). Absorbs gate check into `S2-P`.

| ID | Task | Type, size | Lines | Blocked by | Touches | Source | Lands on |
|---|---|---|---|---|---|---|---|
| `S2-P` | Stage 2 gate and live probes (one owner sitting) | Chore M | 300 | `S1B-C` | `docs/overhaul/probes/stage-2.md`, `docs/overhaul/log.md` | Gate + `A1` `A2` `A3` `A4` `A5` `A11` `A14` `A16` | `main` |
| `S2-1` | Epic contract and plan file | Chore M | 300 | `S2-P` | `docs/spec.md`, `AGENTS.md`, `.github/pull_request_template.md`, `.github/CODEOWNERS`, `docs/plans/README.md` | 2 PR 1 | `main` |
| `S2-2` | Branch and base selection | Feature M | 380 | `S2-1` | `scripts/agent/claim*`, `scripts/agent/next*`, `scripts/lib/issue-model*` | 2 PR 2 | `main` |
| `S2-3` | Branch pairs and plan content | Feature M | 400 | `S2-2` | `scripts/ci/pr-metadata*`, `scripts/ci/fixtures/pr-metadata.json`, `scripts/lib/issue-model*`, `docs/spec.md` | 2 PR 3 | `main` |
| `S2-4` | Epic and sync size | Feature M | 240 | `S2-3` | `scripts/ci/pr-size*`, `docs/spec.md`, `docs/workflow.md` | 2 PR 4 | `main` |
| `S2-5` | Plan and child lifecycle | Feature M | 400 | `S2-2` | `scripts/agent/plan-lint*`, `release*`, `checkpoint*`, `resume*` | 2 PR 5; `SS-1` | `main` |
| `S2-6` | Epic rules and combined checks | Feature M | 360 | `S2-4` | `.github/groundwork/rulesets/epic-branches.json`, `.github/groundwork/settings.json`, `.github/workflows/ci.yml`, `scripts/kit-update*`, `scripts/lib/settings*`, `docs/setup.md` | 2 PR 6 | `main` |
| `S2-7` | Landing, sync, and release unit | Feature M | 400 | `S2-5`, `S2-6` | `scripts/ci/pr-metadata*`, `scripts/agent/release*`, `.github/workflows/release-please.yml`, `docs/spec.md` | 2 PR 7 | `main` |
| `S2-8` | Collect a grouping issue's tasks on its own branch | Feature M | 380 | `S2-7` | `scripts/lib/issue-model*`, `claim*`, `release*`, `next*`, `review-queue*` | Stage-branch support | `main` |
| `S2-9` | Validate and size a grouping issue's landing | Feature M | 305 | `S2-8` | `scripts/ci/pr-metadata*`, `pr-size*`, `fixtures/pr-metadata.json`, `resolve-thread*`, `docs/spec.md`, `AGENTS.md` | Stage-branch support | `main` |
| `S2-C` | Settings apply, read-back, ordinary and stage-branch drills (closes `S2`) | Chore M | 180 | `S2-9` | `docs/spec.md`, `docs/workflow.md`, `README.md`, `docs/overhaul/log.md` | 2 PR 8 | `main` |

- **Interim trade-off (`D5 = A`, accepted by owner):** Until Stage 4 introduces keeper Gate, `epic/*` workflows run from the epic head and `.github/` changes rely on the owner's landing review.
- **Owner steps:** sitting for `S2-P` (disposable repos + two test Apps, 7 steps). No child approvals; the closing task gets one second-agent review of the whole stage. In `S2-C`, in the drill repository, export rulesets, run `check`, import `main.json` and `epic-branches.json`, set repository options by hand, read back `allow_merge_commit: true`, squash-only `main`, `epic/*` and K2, and accept and close the classic drill Epic after its one-squash landing. The live apply is in `#389`. **Back-out:** stop creating new `epic/*` branches. Before `#426`, ask the owner whether to land merged work or discard `epic/334`; after landing, revert its one squash. Restore exported rulesets/settings and revert code in reverse.

### Stage 3 (`S3`): Defect repairs (11 tasks)

**Goal:** Repair all accepted baseline defects (`K1`, `C1`, `C2`, `C5`, `C8`, `SS-3`, `SS-4`, `SS-8`, `RE11`, `RE12`) and record PR `#333` as waiting for `#426` and recovery in `#389` (`E4`).

| ID | Task | Type, size | Lines | Blocked by | Touches | Source | Lands on |
|---|---|---|---|---|---|---|---|
| `S3-1` | Entry gate and repair contracts; creates `epic/339` before enqueue | Chore S | 160 | `S2-C` | `docs/spec.md`, `docs/overhaul/log.md` | Gate; 3 PR 1 | `main` |
| `S3-2` | Dependabot evidence from commit trailers | Bug M | 280 | `S3-1` | `scripts/ci/pr-metadata*`, `scripts/ci/fixtures/pr-metadata.json`, `scripts/agent/review-queue*` | 3 PR 2; `K1` | `epic/339` |
| `S3-3` | `test-integrity` repairs | Bug M | 280 | `S3-1` | `scripts/ci/test-integrity*`, `scripts/ci/fixtures/test-integrity.json` | 3 PR 3; `C1`, `C8` | `epic/339` |
| `S3-4` | Unclosed comments and invalid hotspots | Bug M | 180 | `S3-1` | `scripts/lib/markdown*`, `scripts/lib/config*` | 3 PR 4; `C2`, `C5` | `epic/339` |
| `S3-5` | Orphan branches behind fork refs | Bug S | 100 | `S3-1` | `scripts/human/inbox*` | 3 PR 5; `SS-3` | `epic/339` |
| `S3-6` | Clustered flags, Git Bash commands, setup wording | Bug S | 120 | `S3-1` | `.claude/settings.json`, `scripts/groundwork/deny-rules.test.mjs`, `README.md`, `docs/setup.md`, `docs/adopt.md`, `docs/spec.md` | 3 PR 6; `SS-4`, `SS-8`, `RE12` | `epic/339` |
| `S3-7` | Fresh-clone hooks skip with a next step | Bug M | 180 | `S3-2`, `S3-3`, `S3-4`, `S3-5`, `S3-6`, `S3-8`, `S3-9` | `scripts/agent/token*`, `scripts/agent/checkpoint*`, `.claude/settings.json`, `docs/setup.md` | 3 PR 7; `RE11` | `epic/339` |
| `S3-8` | fix(settings): keep kit-updated projects without event policies green (S3-8) | Bug S | - | #371 | `scripts/lib/settings.test.mjs`, `scripts/owner/setup.test.mjs` | #464 | `epic/334` |
| `S3-9` | fix(agent): close five gaps in the epic-branch scripts (S3-9) | Bug M | 250 | `S3-2`, `S3-6` | `scripts/agent/next*`, `scripts/agent/resolve-thread*`, `scripts/ci/pr-metadata*`, `scripts/ci/fixtures/pr-metadata.json`, `docs/spec.md` | #467 | `epic/334` |
| `S3-10` | fix(agent): repair eight findings of the stage 3 review (S3-10) | Bug M | 360 | - | `scripts/agent/token.test.mjs`, `scripts/groundwork/deny-rules.test.mjs`, `scripts/agent/claim.mjs`, `scripts/agent/claim.test.mjs`, `scripts/agent/checkpoint.test.mjs`, `scripts/agent/release.mjs`, `scripts/agent/release.test.mjs`, `scripts/lib/issue-model.mjs`, `scripts/lib/issue-model.test.mjs`, `scripts/lib/markdown.mjs`, `scripts/lib/markdown.test.mjs`, `scripts/ci/test-integrity.mjs`, `scripts/ci/test-integrity.test.mjs` | #477 | `epic/334` |
| `S3-LD` | Land stage 3 on `main` | Chore S | 0 | `S3-7` | none of its own; lands `epic/339` | Stage landing | `main` |
| `S3-C` | Stage 3 evidence and `#333` recovery (closes `S3`) | Chore S | 100 | `S3-LD`, `S3-10` | `docs/spec.md`, `docs/adopt.md`, `docs/overhaul/log.md` | 3 PR 8; PR `#333` | `main` |

- **Owner steps:** no stage approval or PR `#333` recovery here. The owner reviews this stage at `#426`; `#389` recovers PR `#333` after that landing. **Back-out:** before `#426`, revert child squashes on `epic/334` in reverse. After `#426`, revert the landing squash on `main`; rolling back its K1 repair restores the PR `#333` block until re-applied.

### Stage 4A (`S4A`): Build Gate beside today's checks (11 tasks)

**Goal:** Build the keeper `Gate` evaluators and trusted `workflow_run` workflows (`E5`), off by default unless `GATE_MODE` is `shadow` or `active`. Includes `S4A-Q1` (second-agent review on `main` PRs including Dependabot PRs, not release PRs). Absorbs gate check into `S4A-P1`.

| ID | Task | Type, size | Lines | Blocked by | Touches | Source | Lands on |
|---|---|---|---|---|---|---|---|
| `S4A-P1` | Stage 4A gate; Judge, Apps, and secrets probes | Chore M | 300 | `S3-C` | `docs/overhaul/probes/stage-4-apps.md`, `docs/overhaul/log.md` | Gate + `A6` `A12` `A17` (lists open Epics for `legacyEpics`) | `main` |
| `S4A-P2` | Approval reuse and ruleset import probes; creates `epic/340` before enqueue | Chore M | 250 | `S4A-P1` | `docs/overhaul/probes/stage-4-approvals.md` | `A7` `A9` `A19` | `main` |
| `S4A-1` | `Gate` contract, compatible config, `legacyEpics` key | Feature M | 380 | `S4A-P2` | `docs/spec.md`, `AGENTS.md`, `docs/workflow.md`, `.github/groundwork/config.json`, `.github/CODEOWNERS`, `scripts/lib/config*` | 4 PR 1; `B1` | `epic/340` |
| `S4A-2` | Guidance and trace evaluator | Feature M | 400 | `S4A-1` | `scripts/gate/guidance*`, `scripts/gate/evaluate*` | 4 PR 2 | `epic/340` |
| `S4A-3` | Metadata migration | Feature M | 400 | `S4A-1` | `scripts/gate/metadata*`, `scripts/ci/pr-metadata*`, `scripts/ci/fixtures/pr-metadata.json`, `docs/spec.md` | 4 PR 3 | `epic/340` |
| `S4A-4` | Checks, approvals, integrity, and size | Feature M | 400 | `S4A-2`, `S4A-3` | `scripts/gate/approvals*`, `scripts/gate/checks*`, `scripts/ci/fixtures/gate.json`, `scripts/ci/pr-size.test.mjs`, `scripts/ci/test-integrity.test.mjs` | 4 PR 4 | `epic/340` |
| `S4A-6` | Judge stage landings for label-accepted epics | Feature S | 220 | `S4A-4` | `scripts/gate/metadata*`, `checks*`, `scripts/ci/fixtures/gate.json`, `docs/spec.md` | Stage landing support | `epic/340` |
| `S4A-Q1` | Second-agent review evidence in `Gate` | Feature M | 180 | `S4A-4` | `scripts/gate/review*` | `Q5 = B` PR a (Dependabot yes, release no; config supports both) | `epic/340` |
| `S4A-5` | Trusted workflows and CLI, off by default | Feature M | 400 | `S4A-Q1`, `S4A-6` | `scripts/gate/main*`, `.github/workflows/gate-signal.yml`, `.github/workflows/gate.yml`, `scripts/ci/fixtures/pr-metadata.json`, `docs/spec.md` | 4 PR 5 | `epic/340` |
| `S4A-6` | fix(agent): apply the footer rule and close gaps in the agent scripts (S4A-6) (#480) | Bug M | - | none | `scripts/agent/claim*`, `release*`, `review-queue*`, `checkpoint*`, `resolve-thread*`, `scripts/lib/issue-model*`, `markdown*` | #480 | `epic/334` |
| `S4A-3b` | feat(gate): refuse incomplete landings and hidden release notes (S4A-3b) (#481) | Feature M | 300 | #383 | `scripts/gate/landing*` | #481 | `epic/334` |
| `S4A-LD` | Land stage 4A on `main` | Chore S | 0 | `S4A-5` | none of its own; lands `epic/340` | Stage landing | `main` |
| `S4A-C` | Stage 4A evidence (closes `S4A`) | Chore S | 80 | `S4A-LD` | `docs/workflow.md`, `docs/overhaul/log.md` | Closing | `main` |

- **Owner steps:** probe sittings for `S4A-P1` and `S4A-P2`; review this stage at `#426`. Children merge on checks alone with no separate child `CODEOWNERS` approvals. Old checks still decide until `#389`. **Back-out:** before `#426`, revert child squashes on `epic/334` in reverse. After `#426`, revert the landing squash on `main`; `GATE_MODE` remains unset and the old checks still decide until `#389`.

### Stage 4B (`S4B`): Switch to Gate (11 tasks)

**Goal:** Enable keeper sweep shadow, drill the cutover to `Gate` (`S4B-8` -> `S4B-A`), switch readiness to approved `plan/E` PRs (`S4B-10`), and add Gate kit paths and guarded deletions (`S4B-11`). All tasks target `epic/334`. `S4B-9` (#397) removes the old checks and label automation in 6D after `#389`.

| ID | Task | Type, size | Lines | Blocked by | Touches | Source | Lands on |
|---|---|---|---|---|---|---|---|
| `S4B-G` | Stage 4B gate (#391), not planned: `S4B-A` (#396) writes the gate record, `S5-P` (#401) widens the release App | Chore S | 0 | none | none | Gate | none |
| `S4A-3c` | feat(gate): judge legacy epics and grouping issues in Gate (S4A-3c) (#484); built with stage 4A | Feature M | 315 | #382, #384 | `scripts/gate/metadata*`, `scripts/ci/pr-metadata.mjs`, `docs/spec.md` | #484 | `epic/334` |
| `S4A-4b` | feat(gate): add Gate owner approvals (S4A-4b) (#485); built with stage 4A | Feature S | 178 | #381, #383 | `scripts/gate/approvals*`, `scripts/ci/fixtures/gate-approvals.json` | #485 | `epic/334` |
| `S4B-6` | Keeper setup and shadow | Feature M | 360 | `S4A-5` | `.github/groundwork/settings.json`, `docs/setup.md`, `scripts/gate/sweep*`, `.github/workflows/gate-sweep.yml`, `scripts/ci/fixtures/gate-sweep.json` | 4 PR 6 | `main` |
| `S4B-7` | Missing-result recovery and status | Feature M | 360 | `S4B-6` | `scripts/human/inbox*`, `scripts/gate/sweep*`, `docs/spec.md` | 4 PR 7 | `main` |
| `S4B-Q2` | Reviewer role and queue under `Gate` | Feature S | 120 | `S4B-7` | `scripts/agent/review-queue*`, `.claude/skills/groundwork-reviewer/SKILL.md`, `AGENTS.md` | `Q5 = B` PR b | `main` |
| `S4B-8` | Shadow record, then rulesets and settings (old jobs still run) | Chore M | 260 | `S4B-Q2` | `docs/overhaul/log.md`, `.github/groundwork/rulesets/main.json`, `epic-branches.json`, `.github/groundwork/settings.json`, `.github/groundwork/config.json`, `docs/setup.md`, `docs/spec.md` | 4 PR 8 | `main` |
| `S4B-A` | Gate record, owner apply, read-back, and drill | Chore S | 80 | `S4B-8` | `docs/overhaul/cutover-gate.md`, `docs/overhaul/gates/stage-4b.md` | Cutover step b | `main` |
| `S4B-9` | Remove old validator jobs | Chore M | 240 | `S4B-A` | `.github/workflows/ci.yml`, `.github/workflows/pr-metadata.yml`, `docs/spec.md`, `docs/workflow.md` | 4 PR 9 | `main` |
| `S4B-10` | Plan-based readiness and ranking | Feature M | 320 | `S4B-9` | `scripts/lib/issue-model*`, `scripts/agent/next*`, `scripts/human/inbox*` | 4 PR 10; `B1` | `main` |
| `S4B-11` | Delete label automation and fixture, remove event policy, guard kit deletions | Chore M | 1110! | `S4B-10` | `.github/workflows/protected-labels.yml`, `.github/groundwork/settings.json`, `scripts/ci/protected-labels*`, `scripts/ci/fixtures/protected-labels.json`, `scripts/kit-update*`, `docs/spec.md` | 4 PR 11+12; `C7`, `C10` | `main` |
| `S4B-C` | Stage 4 integration and drill (closes `S4B`) | Chore M | 200 | `S4B-11` | `docs/spec.md`, `docs/setup.md`, `docs/workflow.md`, `docs/overhaul/log.md` | 4 PR 13 | `main` |

- **Cutover sequence:** After `S4B-6` merges, the drill repository runs the sweep in `shadow`, with the mode written in its own copy. `S4B-8` records the clean shadow run before it changes a ruleset file. `S4B-A` writes the gate record, then performs the manual import, read-back, and `main` and `epic/*` drills, and writes the runbook for `#389`. A `GITHUB_TOKEN` stand-in posts Gate there: the owner widens the release App into the keeper App in `S5-P` (#401). No live apply happens here; `#389` repeats the cutover after `#426`.
- **Owner-label transition at `#389`:** `accepted` moves to `plan/E` review (kept for `legacyEpics` via `B1`/`B2`); `priority:*` moves to plan ordering and owner hotfix review; `size-exception`, `no-issue`, and `integrity-exception` are replaced by `Gate` current-head owner review and pre-judged dependency/release issues.
- **Back-out:** revert child squashes on `epic/334` in reverse. No live ruleset, setting or label machinery changes here, so there is nothing live to restore.

### Stage 5 (`S5`): Finish work without a session (7 tasks)

**Goal:** Enable `gw status`, keeper branch updates and unarmed merges, merge-queue retirement, dependency automation, and keeper releases (`E6`) on `epic/334`. Absorbs gate check into `S5-P`. Live activation is in `#389`.

| ID | Task | Type, size | Lines | Blocked by | Touches | Source | Lands on |
|---|---|---|---|---|---|---|---|
| `S5-P` | Stage 5 gate; Sweep and keeper release probes; creates `epic/342` before enqueue | Chore M | 250 | `S4B-C` | `docs/overhaul/probes/stage-5.md`, `docs/overhaul/log.md` | Gate + `A8` `A10` | `main` |
| `S5-1` | Status and stale-work contract | Feature M | 320 | `S5-P` | `docs/spec.md`, `AGENTS.md`, `.github/groundwork/config.json`, `scripts/lib/config*` | 5 PR 1; `RE8` | `epic/342` |
| `S5-2` | `gw status` | Feature M | 380 | `S5-1` | `scripts/gw*`, `scripts/human/inbox*`, `README.md`, `scripts/kit-update*` | 5 PR 2; `RE5` | `epic/342` |
| `S5-3` | Sweep updates, merges, queue retirement; opens `sync/N` for every `epic/N` landing | Feature M | 400 | `S5-1` | `scripts/gate/sweep*`, `scripts/gate/main*`, `.github/workflows/gate-sweep.yml`, `.github/groundwork/rulesets/main.json`, `docs/spec.md` | 5 PR 3; `B33` | `epic/342` |
| `S5-4` | Dependency update automation | Feature M | 330 | `S5-3` | `scripts/gate/main*`, `scripts/agent/review-queue*`, `docs/spec.md` | 5 PR 4 | `epic/342` |
| `S5-5` | Keeper releases, first-push security | Feature M | 360 | `S5-4` | `.github/workflows/release-please.yml`, `.github/workflows/reusable-security.yml`, `scripts/groundwork/bootstrap-tree.test.mjs`, `docs/spec.md` | 5 PR 5; `C12` | `epic/342` |
| `S5-LD` | Land stage 5 on `main` | Chore S | 0 | `S5-2`, `S5-5` | none of its own; lands `epic/342` | Stage landing | `main` |
| `S5-C` | Lane activation, drill, evidence (closes `S5`) | Chore M | 220 | `S5-LD` | `docs/spec.md`, `docs/setup.md`, `docs/workflow.md`, `README.md`, `docs/overhaul/log.md` | 5 PR 6 | `main` |

- **Owner steps:** sitting for `S5-P`; in `S5-C`, import the queue-free `main` ruleset with strict updates in the drill repository and drill each sweep lane one at a time. No landing approval or live lane activation happens here; `#389` performs the live steps. **Back-out:** revert child squashes on `epic/334` in reverse. No live settings are applied here; the live rollback belongs to `#389`.

### Stage 6A (`S6A`): Look and additive install (11 tasks)

**Goal:** Build read-only `Look`, run Early Look on `wianvdm/winzelle-projects` (`S6A-L`), support personal-account label-mapped issue types through one resolver (`S6A-3`, `S6A-7`), authenticate Apps through repository installation lookup (`S6A-8`), add adoption issue baselines (`S6A-4`), and build additive install and `On` rules (`E7`).

| ID | Task | Type, size | Lines | Blocked by | Touches | Source | Lands on |
|---|---|---|---|---|---|---|---|
| `S6A-1` | Entry gate, target re-read, and Look/On/additive-adoption contract; creates `epic/343` before enqueue | Chore M | 300 | `S5-C` | `docs/adopt.md`, `docs/setup.md`, `docs/spec.md`, `docs/overhaul/log.md` | Gate; 6A | `main` |
| `S6A-2` | Read-only Look | Feature M | 400 | `S6A-1` | `scripts/look*` | 6A; `RE10` | `epic/343` |
| `S6A-2b` | feat(look): inspect workflows and colliding files (S6A-2b) (#489) | Feature M | 400 | #410, #491 | `scripts/look-files*`, `scripts/look*` | #489 | `epic/334` |
| `S6A-L` | Early Look run on `winzelle-projects`; separate-session review of `scripts/look.mjs` first | Chore S | 150 | `S6A-2` | `docs/overhaul/conversion/look.md` | Target pre-check | `epic/343` |
| `S6A-3` | Shared native-type-first issue-type resolver | Feature M | 350 | `S6A-L` | `scripts/lib/issue-model*`, `scripts/agent/next*`, `scripts/lib/config*`, `.github/groundwork/config.json` | Personal-account fallback | `epic/343` |
| `S6A-7` | Move remaining issue-type readers and adoption rules to the resolver | Feature M | 300 | `S6A-3` | `scripts/agent/claim*`, `plan-lint*`, `release*`, `scripts/human/inbox*`, `scripts/ci/issue-format*`, `AGENTS.md` | Found by the final review | `epic/343` |
| `S6A-4` | Existing issues stay out until picked up; no Epic ancestor means standalone | Feature M | 400 | `S6A-7` | `scripts/lib/issue-model*`, `scripts/agent/next*`, `scripts/lib/adoption*`, `scripts/ci/issue-format*`, `scripts/gate/metadata*` | Owner additive constraint | `epic/343` |
| `S6A-5` | Install PR with per-file decisions | Feature M | 400 | `S6A-4` | `scripts/lib/adoption*`, `scripts/gw*`, `scripts/groundwork/bootstrap-tree*` | 6A | `epic/343` |
| `S6A-6` | Additive On rules, open-PR links, drill | Feature M | 380 | `S6A-5` | `.github/groundwork/on/ruleset.json`, `.github/groundwork/settings.json`, `scripts/gw*`, `scripts/lib/adoption*` | 6A; `RE9` | `epic/343` |
| `S6A-LD` | Land stage 6A on `main` | Chore S | 0 | `S6A-6` | none of its own; lands `epic/343` | Stage landing | `main` |
| `S6A-8` | Resolve App installation through the repository | Feature S | 120 | `S6A-LD` | `scripts/agent/token*`, `.github/CODEOWNERS` | Handles credentials; owner approval and second-agent review on `main` | `main` |
| `S6A-C` | Stage 6A evidence and fresh-template Look/On/drill without admin runner (closes `S6A`) | Chore M | 150 | `S6A-8` | `docs/adopt.md`, `docs/setup.md`, `docs/spec.md`, `docs/overhaul/log.md` | 6A closing | `main` |

- **Owner steps:** the fresh-template sitting in `S6A-C`; no separate protected-path approvals on children. `S6A-8` gets second-agent review before merging into `epic/334`. `S6A-L` uses a separate comment review of the exact Look commit and never the owner's login. The owner reviews this stage at `#426`. **Back-out:** revert child squashes on `epic/334` in reverse; `S6A-8` reverts separately if needed. Existing repositories and the external target remain unaffected.

### Stage 6B (`S6B`): Two Apps, drift, and migrations (11 tasks)

**Goal:** Move ruleset exporter into `scripts/lib/settings*`, fix drift comparison defects (`C3`, `C4`, `C6`), migrate `teamAccess` and dead limits, fix `kit-update` exclusions (`SS-7`), and add keeper drift checks (`E7`). Absorbs gate check into `S6B-P`.

| ID | Task | Type, size | Lines | Blocked by | Touches | Source | Lands on |
|---|---|---|---|---|---|---|---|
| `S6B-P` | Stage 6B gate; Keeper reads and pinned action probes | Chore M | 250 | `S6A-C` | `docs/overhaul/probes/stage-6.md`, `docs/overhaul/log.md` | Gate + `A15` `A18` | `main` |
| `S6A-2a` | feat(look): list issues, pull requests and colliding names (S6A-2a) (#491); built with stage 6A | Feature M | 380 | #410 | `scripts/look-lists*`, `scripts/look*` | #491 | `epic/334` |
| `S6B-1` | Move ruleset exporter; loader accepts both key sets; creates `epic/344` before enqueue | Chore M | 250 | `S6B-P` | `scripts/lib/settings*`, `scripts/groundwork/bootstrap-repo*` | 6B (`B20`) | `main` |
| `S6B-2` | Truthful drift comparison | Bug M | 300 | `S6B-1` | `scripts/lib/settings*`, `scripts/ci/settings-plan*` | 6B; `C3`, `C4`, `C6` | `epic/344` |
| `S6B-3` | Migrate `teamAccess` and dead limits | Feature M | 250 | `S6B-2` | `scripts/lib/config*`, `.github/groundwork/config.json`, `.github/groundwork/settings.json` | 6B (`B19`, `B32`) | `epic/344` |
| `S6B-4` | Kit exclusions and guarded deletions | Bug M | 250 | `S6B-1` | `scripts/kit-update*` | 6B; `SS-7` | `epic/344` |
| `S6B-4b` | fix(kit): handle tracked and ignored exclusions in kit-update (S6B-4b) (#488) | Bug M | - | #424 | `scripts/kit-update*` | #488 | `epic/334` |
| `S6B-5` | Keeper drift report, owner import | Feature M | 380 | `S6B-3` | `scripts/gate/sweep*`, `scripts/ci/settings-plan*`, `scripts/ci/fixtures/settings-plan.json`, `.github/workflows/ci.yml` | 6B | `epic/344` |
| `S6B-LD` | Land stage 6B on `main` | Chore S | 0 | `S6B-4`, `S6B-5` | none of its own; lands `epic/344` | Stage landing | `main` |
| `S6B-C` | Stage 6B evidence (closes `S6B`) | Chore M | 200 | `S6B-LD` | `docs/setup.md`, `docs/adopt.md`, `docs/overhaul/log.md` | 6B closing | `main` |

- **Owner steps:** probe sitting for `S6B-P`; review and approve the landing in `#426`, then run the activation sitting in `#389`. Hold the release until `#427` merges. **Back-out:** after `#426` and before `#389`, revert the landing squash on `main` through a Chore. During or after activation, restore the exported rulesets and disable the lanes and Gate; the old checks still run. Revert the loader in `#421` only with the migration or park dependants.

### Stage 6C (`S6C`): Convert `winzelle-projects` (5 tasks)

**Goal:** Rehearse and execute the additive conversion of `wianvdm/winzelle-projects` on its personal account (`E8`). Absorbs gate check into `S6C-1`.

**Hard entry condition (checked first in `S6C-1`):** `wianvdm/winzelle-projects#129` must be closed before conversion starts. If it is open, `S6C` waits. `wianvdm/winzelle-projects#90` stays untouched; `S6C-1` asks the owner if `wianvdm/winzelle-projects#90` is still open.

**Additive constraints:** existing open issues stay untouched until picked up (only then wrapped in required headings while keeping every line of original text); never run `apply-settings`, legacy adopt sync, or unreviewed `kit-update`; export rulesets, labels, settings, and issues first; confirm zero push-triggered external hosting deploys in the hosting dashboard (`S6C-2`, `S6C-3` AC); per-item owner decisions for colliding names (`main` ruleset -> add `groundwork-main`, `release-tag-*`, `pr-metadata`/`failure-alert`/`release-please` -> `gate-*` or skip, templates, `AGENTS.md`/`CLAUDE.md`, `CODEOWNERS`, `release.mode: existing-pr`, additive-only labels keeping `priority:*` separate, Dependabot `wianvdm/winzelle-projects#154`/`wianvdm/winzelle-projects#155` linked when owner wants them).

| ID | Task | Type, size | Lines | Blocked by | Touches | Source | Lands on |
|---|---|---|---|---|---|---|---|
| `S6C-1` | Stage 6C gate, `wianvdm/winzelle-projects#129` check, fresh Look, rehearsal on disposable copy | Chore M | 250 | `S6B-C` | `docs/overhaul/conversion/rehearsal.md`, `docs/overhaul/log.md` | Gate + `S6A-L` diff + rehearsal | `main` |
| `S6C-2` | Per-item decisions, exports, deploy check, tested way back | Chore M | 300 | `S6C-1` | `docs/overhaul/conversion/decisions.md` | Owner per-item table | `main` |
| `S6C-3` | Install PR in `winzelle-projects` | Chore S | 150 | `S6C-2` | `docs/overhaul/conversion/install.md` | Target install PR | `main` |
| `S6C-4` | Rules on, drill, first picked-up issue | Chore M | 200 | `S6C-3` | `docs/overhaul/conversion/on.md` | Target On + drill | `main` |
| `S6C-C` | Stage 6C evidence (closes `S6C`) | Chore S | 120 | `S6C-4` | `docs/adopt.md`, `docs/overhaul/log.md` | 6C closing | `main` |

- **Owner steps:** create/clean disposable copy for `S6C-1`, confirm `wianvdm/winzelle-projects#129`/`wianvdm/winzelle-projects#90`, decide every row in `S6C-2`, confirm hosting dashboard deploy trigger, install Apps on personal account, merge install PR, import rulesets, approve drill and first picked-up issue.

### Stage 6D (`S6D`): Retire the admin runner and finish (8 tasks)

**Goal:** Remove ~11,000 lines of legacy admin, wizard, selftest, and bootstrap runner code (`S6D-1`..`S6D-8`), update docs (`S6D-9`), remove the old checks and label automation (`S4B-9`), and remove this Epic's remaining transition bridges (`S6D-F`, `E9`). Ordinary tasks target `epic/334`; `#440` lands on `main`. The large deletions need owner exceptions.

**Hard entry condition (checked in `S6D-G`):** A fresh public repository seeded from `epic/334` passes `Look`, `On`, and the drill without the admin runner, and `winzelle-projects` has completed **one release, one epic, and one dependency update** cleanly without it (planner threshold, not an owner answer).

| ID | Task | Type, size | Lines | Blocked by | Touches | Source | Lands on |
|---|---|---|---|---|---|---|---|
| `S6D-G` | Stage 6D gate (verifies `winzelle-projects` run without admin runner) | Chore S | 40 | `S6C-C` | `docs/overhaul/log.md` | Gate (`B31`) | `main` |
| `S6D-1` | Remove request CLI, setup skill, and owner wizard | Chore M | 2735! | `S6D-G` | `scripts/admin/request*`, `.claude/skills/groundwork-setup/SKILL.md`, `scripts/owner/setup*`, `scripts/owner/steps*` | 6C | `main` |
| `S6D-2` | Remove admin-run, selftest, script, repo-info, and issue-type runners | Chore M | 3661! | `S6D-1` | `.github/workflows/admin-run.yml`, `scripts/groundwork/admin-run*`, `selftest*`, `selftest-probes*`, `script*`, `admin-ops/repo-info.mjs`, `create-issue-types*` | 6C | `main` |
| `S6D-3` | Remove bootstrap, setup, token, and settings runners | Chore M | 5848! | `S6D-2` | `scripts/groundwork/bootstrap*`, `bootstrap-repo*`, `bootstrap-pass2*`, `setup-epic*`, `stubs/setup/`, `stubs/setup.test.mjs`, `app-token*`, `apply-settings*`, `check*` | 6C; `B32` | `main` |
| `S6D-8` | Drop admin App and obsolete control paths; keep `controlRepo` | Chore M | 300 | `S6D-1`, `S6D-3` | `scripts/groundwork/bootstrap-tree*`, `.github/CODEOWNERS`, `.github/groundwork/config.json`, `.github/groundwork/settings.json` | 6C | `main` |
| `S6D-9` | Documentation for the two-App end state | Chore M | 300 | `S6D-8` | `docs/setup.md`, `docs/adopt.md`, `docs/spec.md`, `README.md`, `AGENTS.md` | 6C | `main` |
| `S6D-10` | Remove the stage branch bridge outside `issue-model` and `gate/metadata` | Chore M | 200 | `S6D-9` | `claim*`, `release*`, `next*`, `pr-metadata*`, `pr-size*`, `gate/checks*`, CI fixtures | Stage branch removal (`B33`) | `main` |
| `S6D-F` | Finish: remove `legacyEpics`, stage branch resolver and Gate pair rule; end-state check | Chore M | 250 | `S6D-10` | `.github/groundwork/config.json`, `labels.json`, `scripts/lib/config*`, `issue-model*`, `scripts/gate/metadata*`, `docs/overhaul/README.md`, `log.md` | `B1`/`B2`/`B33` removal | `main` |

- **Owner steps:** approve `Gate` size and integrity exceptions on `S4B-9` and `S6D-1`..`S6D-3` (source and test deleted together). Each PR body lists deleted files and changed lines apart; the exception names deletions only. `S6D-3` has 22 files including `stubs/setup/`, so its exception also lifts the file limit. Review and approve the final landing `#440`. Delete the admin App/environment if desired once `S6D` closes; close the Epic after `S6D-F` and `plan-lint <epic> --close` pass. `S6D-8` removes `apps.admin` and `app:admin` together; no loader change is needed, and `controlRepo` remains the kit source.

## Changeover rules and end-of-stage invariant check

1. **Today's rules govern their replacement.** Tasks of every stage target `epic/334`; `#426` and `#440` land it.
2. **Activation moments are explicit:** `S1A` activates per merged PR; `S1B` activates at `S1B-3` merge; `S2`'s `epic/*` rules are imported by hand when `epic/334` is created and applied as code in `#389`; `S4B` and `S5` activate here in `#389` after `#426` (`S4B-A` and `S5-C` are drills); `S6C` activates after `S6C-4`.
3. **Settings safety:** before any settings run prior to `S6D`, export rulesets and labels, run `check`, resolve drift, obtain owner approval, and read back after.
4. **Release holds:** each stage closing task carries `B28` as "release may go", meaning only that its stage holds nothing back. The owner leaves the release PR unmerged from the merge of `#426` until `#427`'s PR has merged. `#427` stays open until the release is published (its AC8) and is not claimed again. An urgent fix is a standalone issue on `main` and reaches `epic/334` through a sync. Before `#426`, or after `#427` and before `#440`, the owner merges the release PR and nothing else is needed. Between `#426` and `#427`, the current stage behaviour on `main` is the one landing squash of `#426`. The owner confirms it; if `#389` already changed live rules, restore the exported settings first. One Chore reverts that squash, the owner merges the release PR, and a second Chore re-lands it and blocks the closer. Do not sync into `epic/334` between the revert and re-land. The owner applies integrity/size exceptions on both PRs. No agent merges a release PR.
5. **Seven invariant questions** (answered with links/command outputs in every closing PR before closing the stage issue):
   1. Is every merged commit traceable to the intended issue under the active contract?
   2. Do all required checks pass on current head and base, with no older verdict reused?
   3. Can every observed block be read where the agent works, with a concrete next action?
   4. Is exactly one merge authority active, or is `Gate` explicitly shadow-only?
   5. Are owner approvals, agent permissions, and live rulesets identical to the approved stage?
   6. Can the previous coherent state be restored without rewriting history or touching unrelated PRs?
   7. Do generated projects and PR `#333` have a named next action?

## Normal finish, stop after a stage, and pause

- **Normal finish:** `S6D-F` closes or migrates every other `legacyEpics` entry before removing the key and removes the remaining transition bridges. It removes `accepted` from `labels.json` and `labelActors` only if `S4B-9`, `S4B-10` and `S4B-11` have merged into `epic/334`; otherwise both stay. It skips absent files and removes only existing bridges. Its PR is built on `issue/440` from `epic/334`, retargeted to `main`, and judged by `main`'s Gate. After it merges, the session records all 105 tasks closed, six of them as not planned, closes `S6D`, posts the `acceptance-comment.md` mapping `E1`..`E10`, and passes `plan-lint <epic> --close`; the owner closes the Epic.
- **Stop after any stage:** follow Epic resume step 12. Apply `needs-decision` to `S6D-F` and the first task of the first parked stage (or its next open unclaimed task if that first task is already closed); when several tasks of that stage are open, apply it to every one with no open blocker. Use `node scripts/agent/token.mjs exec -- gh issue edit <n> --add-label needs-decision`, then finish stage X through its closing task. Everything up to the stop is on `epic/334`. Run the landing dry run. If it is green and the work is switched off or harmless on `main`, recommend one landing; otherwise recommend leaving it unlanded, and record the head SHA under `## Decisions`. Ask once. Finish or close remaining open PRs and delete only child `issue/N` branches. Add `- YYYY-MM-DD: Stages <list> not planned, parked after stage <Y> by the owner: #..., #...` to `## Decisions`. Do not delete dropped criteria: keep each id, mark it `(dropped <date>)`, and give its final acceptance row "not planned, see Decisions". Close parked tasks last-to-first, removing the label from whichever parked task holds it, then close parked stage issues. Keep `S6D` open with `S6D-F`; close `S6D-9`, `S6D-8`, `S6D-3`, `S6D-2`, `S6D-1`, `S4B-9` and `S6D-G` in that order as not planned and unlink `S6D-F` from `S6D-9` with `node scripts/agent/token.mjs exec -- gh issue edit 440 --remove-blocked-by 438`; if `gh` refuses the flag, stop and ask the owner to remove the link on the `S6D-F` issue page (never `gh api`). `#440` is also blocked by the six closed tasks; this holds nothing up. The old checks (`S4B-9`, `#397`) then stay in the repository. Then remove the `S6D-F` label and claim it in the same session. After it cleans up and merges into `main`, close `S6D`, post acceptance evidence, run `plan-lint --close`, and ask the owner to close the Epic and delete disposable resources by the Owner steps in S6D-F.
- **Pause:** label the next stage's first task `needs-decision` with the reason and add a `## Decisions` line (before Stage 1a, label `S0-2`); everything downstream stays locked. Resume only when the owner removes the label or the sitting session records the answer, removes it, and claims in the same step.

| Stop after | Repository state | Left over |
|---|---|---|
| `S0` | Unchanged code; context docs committed | Nothing |
| `S1A` | Same rules; failure reasons visible in logs/recovery scripts | `#333` blocked |
| `S1B` | Chat-to-issue rules, standalone tasks, `gw start`, `S1B-H` hook, `K2` policy in code | `#333` blocked; `K2` live after manual entry or `#389` |
| `S2` | Whole epics on today's three checks (`epic/N`, `plan/N`, `sync/N`); this stage is on `epic/334` | Interim `epic/*` workflow-review trade-off until `S4B`; `#333` blocked; `main` unchanged until `#426` |
| `S3` | As `S2`, baseline defects repaired on `epic/334` | `#333` waits for `#426` and `#389`; `C3`, `C4`, `C6`, `C12`, `SS-7` |
| `S4A` | As `S3`; `Gate` code present and off (`GATE_MODE` unset) | Old checks decide alone |
| `S4B` | Gate and the cutover runbook are ready on `epic/334`; old checks still decide until `#389` | Release and dependency PRs wait for people |
| `S5` | Queue retirement, sweep lanes and keeper releases are ready and drilled on `epic/334` | Live activation waits for `#389`; admin runner still active |
| `S6A` | `Look` and additive install tooling are ready on `epic/334`; admin runner still works | `main` unchanged until `#426`; `winzelle-projects` unconverted |
| `S6B` | `#426` is on `main`; Gate and sweep are active; the release is published | `winzelle-projects` unconverted; admin runner still works |
| `S6C` | `winzelle-projects` converted (or rolled back and recorded) | Admin runner unused but present |
| `S6D` | Two-App end state | Nothing |

## Baseline keep-or-replace verdicts and estimate calibration

| Major part | Baseline size | Overhaul verdict |
|---|---|---|
| Validator runner and shared libraries (`scripts/ci`, `scripts/lib`) | 1,521 + 2,417 code; 3,619 test lines | **Keep and extend:** `S1A-1` updates runner; `Gate` reuses pure evaluators |
| Issue model (`scripts/lib/issue-model*`) | 387 code; 656 test lines | **Keep:** extend for standalone (`S1B`), `epic/*` (`S2`), `plan/E` readiness (`S4B`), label types (`S6A`) |
| Agent loop (`scripts/agent/*`) | 2,410 code; 2,308 test lines | **Keep and simplify:** adapt for `epic/*` (`S2`) and `gw status`/sweep (`S5`) |
| PR workflows | 744 lines | **Keep project tests; replace merge aggregation in `#389`; delete the old jobs in `S4B-9` (#397) in Stage 6D** |
| `main` merge queue | 45-line ruleset | **Keep live until `#389`; `S5-3` prepares its retirement on `epic/334`** once keeper updates work |
| Protected-label machinery | ~922 lines | **Keep through `#389` (`K2` fixed in `S1B-K2`); delete in `S4B-9` (#397) in Stage 6D** |
| Release App -> keeper App | Existing App + workflow | **Keep and widen into keeper in `S4B`** |
| Admin App, wizard, control runner | ~11,000+ lines | **Keep through `S6C`; delete in `S6D`** once `winzelle-projects` runs cleanly without it |
| Kit update (`scripts/kit-update*`) | 402 code; 500 test lines | **Keep:** add new paths, deletion guard (`S4B-11`), exclusion fix (`S6B-4`) |
| Token wrapper and Claude denies | 496 lines | **Keep:** fixed identity separation; add `S1B-H` and `SS-4`/`RE11` fixes |

Estimates use `wc -l` at `ea45538`, recent PR sizes (`#330` 164 lines, `#312` 279, `#316` 327, `#302` 249), and the repository's `1:1.20` code-to-test ratio. Fixtures count toward `pr-size`. Generated projects are not touched by this Epic; after a stage release each opts in via its own Chore issue and kit PR when the owner chooses.

## Open questions still for the owner

The epic's `## Open questions` section is the current list. The entry below is the one recorded on 2026-12-22.

1. **Live probe and admin-apply authorizations:** No answer needed to begin. The default (each disposable probe or apply sitting is authorized at its stage gate, so a failed earlier probe can change or park later work) already applies; pre-authorizing all sittings stays available to the owner. Earlier stages proceed normally; the relevant probe or apply task pauses on `needs-decision` until its owner sitting begins.
