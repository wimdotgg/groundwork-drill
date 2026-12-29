# Context part 08: Defects and dispositions
This document records all 22 reviewed baseline defects (`K1`, `K2`, `C1` to `C12`, `SS-1` to `SS-8`), PR `#333` recovery, the `K2` event-policy runbook, old-review issues `RE1` to `RE12`, potential issues `Q1` to `Q14`, deletion candidates, and unproven baseline checks agreed on 2026-12-22.

## Baseline and owner decisions on defects

Baseline commit: `ea45538` (`v0.11.1`). At this baseline, `K1` (Dependabot classification) blocks PR `#333`, `K2` (public-repository Actions event policy) causes `startup_failure` on `protected-labels.yml` PR runs, and 20 other defects affect integrity checks, Markdown/config parsing, drift reporting, worker diagnostics, and documentation.

On 2026-12-22, the owner settled all defect decisions (formerly decision items `D1` through `D6` for `K2`, `C1`, `C7`, `C9`, `C10`, and `C11`):

- **`K2` event policy (`D1 = A`):** keep the narrow Actions policy as code (`S1B-K2`, moved into Stage 1b so it lands before the first settings apply), paired with manual policy creation on GitHub for immediate recovery.
- **`C1` test-integrity fix (`D2 = A`):** close test-declaration decoy gaps on guarded test paths in `S3-3`; exact failing fixtures belong in that repair PR.
- **`C7`, `C9`, `C10`, `C11` (`D3 = B`, `D4 = B`, `D5 = B`, `D6 = B`):** owner accepted all four as-is. `C7` (stale label-event race) and `C10` (removing `integrity-exception` leaves a green `Check`) disappear when `S4B-9` (#397) deletes protected-label automation in Stage 6D. `C9` (additions-only threshold edits) and `C11` (older deploy rerun closing a newer failure alert) stay deferred without repair tasks.
- **All remaining defects (`K1`, `C2`..`C6`, `C8`, `C12`, `SS-1`..`SS-8`):** fixed in their assigned overhaul tasks (`S1A-2`, `S1B-3`, `S2-5`, `S3-2`..`S3-7`, `S5-5`, `S6B-2`, `S6B-4`).

## All 22 reviewed defects

`K1`–`K2` are key CI/workflow defects, `C1`–`C12` are code/check/settings defects, and `SS-1`–`SS-8` are script/session/setup defects:

| ID | Severity | Defect summary at `ea45538` | Owner disposition | Contract task | Repair summary |
|---|---|---|---|---|---|
| `K1` | medium | Dependabot update-type classification can reject valid minor/patch updates | Fix | `S3-2` | Classifies Dependabot updates from commit `updated-dependencies` trailers with fail-closed cross-checks |
| `K2` | medium | Public-repo Actions policy blocks `protected-labels.yml` PR runs (`startup_failure`); `validLabels` still prevents wrong-actor labels from counting | Fix as code + manual recovery (`D1 = A`) | `S1B-K2` (deleted in `S4B-9`, #397, in Stage 6D) | Declare `protected-labels-events` in `settings.json`, teach `apply-settings` to manage only that policy, render policy GETs `unreadable` in `settings-plan`, and apply manually during recovery |
| `C1` | medium | Test-declaration decoy gap on guarded test paths | Fix (`D2 = A`) | `S3-3` | Closes test-declaration decoy gaps on guarded test paths; exact failing fixtures stay in the repair PR |
| `C2` | low | Unclosed line-start HTML comments can obscure required issue content | Fix | `S3-4` | Masks unclosed line-start HTML comments through end of document for headings and closing references |
| `C3` | low | Writable ruleset drift (such as `required_reviewers`) compares as `match` | Fix | `S6B-2` | Distinguish writable extras from known read-only API defaults without creating false drift |
| `C4` | low | Extra Integration bypass actors receive a placeholder-only label | Fix | `S6B-2` | Compare Integration actor counts and pairwise non-ID fields before reporting match |
| `C5` | low | Glob hotspot paths load silently without holding conflicting work | Fix | `S3-4` | Reject glob metacharacters and empty entries in `loadHotspots` with `ConfigError` |
| `C6` | low | Permission-redacted security fields (`security_and_analysis: null`) report `missing` | Fix | `S6B-2` | Produce `unreadable` when the parent security object is redacted/null |
| `C7` | low | Stale `protected-labels` events can delete a newer valid owner label (~12s median, 81s max) | Accepted (`D3 = B`); disappears in Stage 6D | `S4B-9` (#397) | No repair task; vanishes when protected-label automation is deleted |
| `C8` | medium | Skip/todo option gap on guarded test paths | Fix | `S3-3` | Closes skip/todo option gaps on guarded test paths; exact failing fixtures stay in the repair PR |
| `C9` | low | Additions-only threshold edits can weaken project coverage config | Accepted (`D4 = B`) | — | No repair task; retain existing numeric-diff checks (this repo has no threshold file) |
| `C10` | low | Removing `integrity-exception` leaves a green `Check` without rerunning CI | Accepted (`D5 = B`); disappears in Stage 6D | `S4B-9` (#397) | No repair task; `#389` switches on `Gate`, which replaces label-based integrity exceptions |
| `C11` | low | An older successful deploy rerun can close a newer failure alert | Accepted (`D6 = B`) | — | No repair task; retain close-on-any-success |
| `C12` | low | First-push `gitleaks` scan checks only the tip commit when `before` is all zeros | Fix | `S5-5` | Scan complete `after` commit history when `before` is all zero |
| `SS-1` | medium | `plan-lint` drops top-level directory `Touches` (e.g. `scripts/`) before overlap checks | Fix | `S2-5` | Validate path syntax before stripping trailing slashes so `scripts/` vs `scripts/agent/next.mjs` flags `touches-overlap` |
| `SS-2` | medium | PR-only `needs-decision` starves `next` candidate selection | Fix | `S1B-3` | Carry PR labels into pull facts so `next` excludes PR-only `needs-decision` takeovers |
| `SS-3` | low | A fork PR headed `issue/N` can hide an orphaned same-repo local branch in `inbox` | Fix | `S3-5` | Match only open same-repository PR head refs in `inbox` |
| `SS-4` | low | Clustered API body flag patterns are not aligned in local deny rules | Fix | `S3-6` | Aligns clustered API body flag patterns in `.claude/settings.json`; server-side App permissions remain the enforcement boundary |
| `SS-5` | low | `checkpoint` prints only the first Git stderr line (`To origin`) and hides push rejections | Fix | `S1A-2` | Select Git's `rejected`, `remote:`, or `fatal:` diagnostic line and keep the checkpoint input file on failure |
| `SS-6` | low | Four agent scripts (`checkpoint`, `resume`, `release`, `resolve-thread`) suppress stderr under `--json` | Fix | `S1A-2` | Emit one stderr line on every non-zero exit alongside JSON stdout |
| `SS-7` | low | `kit-update` deletes an ignored excluded file and then fails staging its removal | Fix | `S6B-4` | Stage only tracked removals (`git rm`) while deleting specified untracked excluded files |
| `SS-8` | low | Three documented JSON bootstrap commands fail in PowerShell 5.1 | Fix | `S3-6` | Name Git Bash explicitly at all three documented bootstrap command call sites |

## `K2` policy and PR `#333` recovery runbook

### Exact `K2` policy JSON

The owner manages this policy on **Settings -> Actions -> Policies** (the Actions policy page). `A6` uses the same page when its fallback requires allowing `pull_request_target` for one exact signal workflow path.

```json
{
  "name": "protected-labels-events",
  "enforcement": "active",
  "conditions": {
    "workflow_path": {
      "include": [".github/workflows/protected-labels.yml"],
      "exclude": []
    }
  },
  "rules": [
    {
      "type": "restrict_action_events",
      "parameters": {
        "allowed_events": ["issues", "pull_request_target"]
      }
    }
  ]
}
```

### PR `#333` state and recovery steps

State on 2026-12-22: Dependabot PR `#333`, base `main`, head `78a32fb75bd10c58f2e8b443d3c03a13011be023`, touching 11 protected workflow files (including `ci.yml`, `reusable-security.yml`, and `protected-labels.yml`), blocked by `PR metadata`.

1. **Before `#389` recovers it:** leave PR `#333` alone. `S3-C` records it as waiting for `#426` and recovery in `#389`. Do not rerun `PR metadata` before the `#426` landing (rerunning uses its old `pull_request.base.sha` without `S3-2`) and do not click **Update branch** (that adds a non-Dependabot merge commit, failing the every-commit author check).
2. **Immediate manual `K2` policy (`S1B-K2` also puts it in code):** the owner opens **Settings -> Actions -> Policies** on `wimdotgg/groundwork` (or calls owner-only `POST /repos/wimdotgg/groundwork/actions/policies` with Administration write), creates `protected-labels-events` as **Active** with the JSON above and no actor allowlist, and reads back `GET .../actions/policies/{policy_id}`. In CI, `settings-plan` has no Administration permission and must report `unreadable`.
3. **In `#389`, after `#426` and Gate activation:** owner comments `@dependabot rebase` on PR `#333`.
4. **Agent verification on the new head:** confirm every commit is Dependabot-authored, all five updates classify as minor or patch, current checks and Gate are green, and `protected-labels` runs jobs rather than `startup_failure`.
5. **Owner approval and merge:** owner reviews and approves all 11 workflow files on the current head; a separate-session reviewer verifies current-head rules. Merge on Gate with both reviews via `node scripts/agent/token.mjs exec -- gh pr merge 333 --squash`.
6. **`#389` records the outcome** (merged, or closed/replaced by Dependabot with link). If recovery fails, `#389` records why and proves `main` with a small standalone Chore instead. If `S3` is parked earlier, `#333` stays open and blocked and the park line in `## Decisions` notes it.

### `K3` (informational, no defect task)

`K3` refers to `failure-alert`'s watch list covering only `release-please` and `deploy` (spec 8.5). Keeping current coverage is recommended: no task in this Epic broadens alerts. Broader coverage (`protected-labels`, `issue-format`, `plan-lint`, `admin-run`) would be a separate proposed epic later.

## Old-review existing issues (`RE1` to `RE12`)

In baseline analysis, 12 existing issues were numbered `E1`..`E12`. They are labeled `RE1`..`RE12` here to avoid confusion with this Epic's success criteria `E1`..`E10`.

| ID | Baseline issue | Handled by |
|---|---|---|
| `RE1` | Partial epics land on `main` (spec decision `D7` requiring `main` targets; `claim.mjs` hardcoding `main`) | `S2` (`epic/N`, `plan/N`, `sync/N`, one squash landing) |
| `RE2` | Plain requests lack an issue-first trigger and standalone schema | `S1B` (`S1B-1`..`S1B-3`, `S1B-4` `gw start`, `S1B-H` edit hook) |
| `RE3` | Ordinary work needs wrapper epics and protected children repeat owner reviews | `S1B-3` (standalone tasks) and `S2` (children merge on checks alone; one review at epic landing) |
| `RE4` | Required-validator failure reasons sit in step summaries, not job logs | `S1A-1` (print rendered errors/warnings to logs) and `S4A`–`S4B` (uniform `Gate` guidance) |
| `RE5` | Lifecycle waits and lease/owner states lack agent notification | `S5-2` (`gw status`) and `S4B-6`/`S4B-7`/`S5-3` (keeper sweeps) |
| `RE6` | `no-issue`, dependency, and release exemptions bypass issue tracing | `S4A`–`S4B` (dependency/release PRs require linked issues; `no-issue` retired) |
| `RE7` | Strictness config lacks an invariant guard while workflow rules are hard-coded | `S4A`–`S4B` (`Gate` enforces fixed invariants from trusted `main`) |
| `RE8` | Four configured limits (`activeWorkers`, `reviewRounds`, `sameFailureAttempts`, `ciReruns`) are unwired | `S5-1` (wires active stale/failure/review settings) and `S6B-3` (migrates dead keys) |
| `RE9` | Setup takes 29/18/21 steps and adoption has never run live | `S6A`–`S6C` (`Look`, additive `On`, `winzelle-projects` rehearsal and conversion) |
| `RE10` | Adoption can delete undeclared labels/rulesets and preflight truncates lists | `S6A-2` (`Look` read-only preflight), `S6A-5`/`S6A-6` (additive install), `S6B-5` (drift without destructive sync) |
| `RE11` | Fresh clones hit Stop/PreCompact hook credential errors before an agent key exists | `S3-7` (`--auto` hooks skip with actionable setup hint; explicit commands still fail) |
| `RE12` | Setup docs give conflicting durations (20 minutes vs. ~1 hour) | `S3-6` (consistent documentation) |

## Baseline potential issues (`Q1` to `Q14`)

These numbered items from the baseline audit are distinct from design questions `Q1`..`Q7` in Context part 02:

| ID | Potential risk identified at baseline | Overhaul resolution |
|---|---|---|
| `Q1` | Naive epic-branch switch can re-offer merged children and block dependents | `S2-5` explicit child closure + blocker reconciliation |
| `Q2` | Aggregated Epic PR can exceed 400-line/20-file size limit | `S2-4` type-based Epic aggregate size rule (`S4A-4` in `Gate`) |
| `Q3` | Customized config arrays can miss upstream security/integrity additions in `kit-update` | Ongoing `kit-update` merge limit; noted for projects customizing arrays |
| `Q4` | Customizing `.github/dependabot.yml` skips future kit updates to that file | Retained project-owned behavior (`kit-update` skips modified file) |
| `Q5` | Push to protected PR branch invalidates owner approval | `S4A-Q1` + probe `A7` (clean base update preserves own-diff approval; `dismiss_stale_reviews_on_push` off under `Gate`) |
| `Q6` | Structural evidence check cannot verify semantic truth without review | Human/second-agent review (`Q5 = B` on `main`; owner landing review on epics) |
| `Q7` | Non-Claude session could fall back to ambient owner credentials | Documented credential separation and owner-authored PR rejection in `Gate` (`S4A-4`) |
| `Q8` | Non-Claude session could lack a session ID for worker scripts | `S5` simplifies lease/session coupling; `AGENTS.md` states harness session rules |
| `Q9` | `inbox` reads local `CODEOWNERS` rather than each PR's base | Known reporting limit until `Gate` lists required owner approvals directly on PRs |
| `Q10` | Bootstrap fixed sleeps/CodeQL polling can approach admin-run timeout | Probed/retired as `S6A`–`S6D` replaces the admin runner with `Look`/`On` |
| `Q11` | App-slug collision forces manual recovery on unprotected `main` | Handled by `S6A`/`S6C` two-App install sequence |
| `Q12` | Private/personal project hits unsupported or paid GitHub features | `S6A-3` personal-account label-mapped issue types + `Look` stops private Free before `On` |
| `Q13` | External hosting deploys and multi-session LLM usage carry external costs | Owner cost awareness; GitHub infrastructure stays free tier (`P8`) |
| `Q14` | CI workflow fan-out has no usage guard on metered plans | Free unlimited standard runners on public repos (`B2-1`); `Gate` stays public-repo |

## Baseline deletion and simplification candidates (21 items)

| Candidate item | Baseline lines | Overhaul disposition and task |
|---|---|---|
| `scripts/groundwork/stubs/setup/05-code-scanning-rule.md` | 37 | Deleted with legacy setup stubs in `S6D-3` |
| `org-team-agents` setup step | ~20 | Deleted with wizard/docs in `S6D-1`/`S6D-9` |
| `teamAccess` support | ~45 | Migrated in `S6B-3`, removed in `S6D-8` |
| `selftest` source, probes, and tests | 632 | Deleted in `S6D-2` (`On` drills replace bootstrap probes) |
| Generic admin `script.mjs`, test, `admin-ops/repo-info.mjs` | 419 | Deleted in `S6D-2` |
| `docs/runs/*.md` historical logs | 1,241 | Kept as historical audit record |
| `failure-alert` script, workflow, and fixtures | 1,428 | Kept (`C11` and `K3` deferred) |
| `protected-labels` script, workflow, tests, fixture | 922 | Fixed (`K2`) in `S1B-K2`; deleted in `S4B-9` (#397) after `Gate` cutover |
| `settings-plan` script, job, tests, fixture | 1,357 | Kept local validation; live drift check moves to `S6B-5` |
| Repetitive CI fixtures (`scripts/ci/fixtures/*.json` rest) | 5,197 | Kept (generating them adds churn without daily relief) |
| `docs/spec.md` sections 19–21 | ~306 | Kept (historical verification stays) |
| Unwired limits (`activeWorkers`, `reviewRounds`, `sameFailureAttempts`, `ciReruns`) | 4 keys | Migrated/retired in `S5-1` and `S6B-3` |
| Owner wizard (`scripts/owner/setup*`, `steps*`) | 2,018 | Replaced by `Look`/`On` and deleted in `S6D-1` |
| 3-App split + `app-token.mjs` | 641 | Replaced by two-App keeper model in `S6B`/`S6D-3`/`S6D-8` |
| Control repo live admin runner (`admin-run*`, `bootstrap*`, `apply-settings*`, `check*`, `setup-epic*`) | 8,551 incremental | Deleted in `S6D-1`..`S6D-3` and `S6D-8` after `winzelle-projects` verification |
| Agent claim/lease/checkpoint/resume/review loop | 4,414 + hooks | Kept and extended for `epic/*` (`S2`), simplified with `gw status` (`S5`) |
| Agent `token.mjs` + `.claude` deny globs | 496 | Kept; fixed in `S3-6`, `S3-7` |
| `scripts/kit-update.mjs` + test | 902 | Kept; updated in `S1B-4`, `S2-6`, `S4B-11`, `S5-2`, `S6B-4` |
| Dual issue templates (forms + markdown) | 392 | Kept (`S1B-2` updates both) |
| Deploy stubs, workflow, and `deploy-record` | 414 | Kept |
| Private vulnerability/alert sync | ~65 | Moved to keeper drift / owner apply in `S6B-5` |

## Unproven baseline items (`U1` to `U16`)

These 16 baseline items (`U1` through `U16`) require live observation rather than local fixtures; `U1`–`U3` and `U7`–`U12` are absorbed into `S2`–`S6` probes/drills, while `U4`–`U6` and `U13`–`U16` map directly to repair/cutover verification:

- **`U1` (refused GET permissions):** owner reads Actions/security/environment endpoints with `ADMIN_READ` and `ENVIRONMENTS_READ` to verify readable vs. `403` fields (covered in `A18` / `S6B-P`).
- **`U2` (ruleset bypass actors):** owner reads repository rulesets with `ADMIN_WRITE` to confirm `OrganizationAdmin` and Integration IDs (covered in `S2-C`, `S4B-A`, `S6B-P`).
- **`U3` (security redaction):** compare `ADMIN_READ` vs. `settings-plan` token on `.security_and_analysis` (verifies `C6` in `S6B-2`).
- **`U4` (`C3` PUT semantics):** on a disposable repo, add `required_reviewers`, run `apply-settings` omitting it, and read back with `ADMIN_WRITE` to verify clearing vs. preservation.
- **`U5` (`C10` queue behavior):** pass `Check` with `integrity-exception`, enqueue, remove label without pushing, observe run and queue status (retired with `S4B-9`, #397).
- **`U6` (`C12` actual scan):** run pinned `gitleaks --log-opts="$AFTER"` on a two-commit first-push repo containing a synthetic secret in the older commit (`S5-5`).
- **`U7` (live REST planning/inbox):** run wrapped `plan-lint <epic> --json` and `inbox --json` on a disposable repo.
- **`U8` (real Windows ConPTY):** run `scripts/owner/setup.mjs` with `fake-gh.exe` first on `PATH` (retired in `S6D-1`).
- **`U9` (macOS/Linux key flow):** run setup/token tests on macOS/Linux (covered by `A16` / `A15`).
- **`U10` (live onboarding/mutations):** end-to-end onboarding and dry-run checks on a disposable account (`S2-C`, `S6C-1`).
- **`U11` (trusted-workspace approval):** run `claude -p 'Run: node scripts/agent/token.mjs exec -- node scripts/agent/next.mjs --json'` in a disposable trusted workspace to record permission prompts.
- **`U12` (real hooks):** trigger `Stop` and `PreCompact` in a local Claude worker against a bare sandbox origin (`S3-7`).
- **`U13` (PowerShell 7):** compare `SS-8` JSON commands in PowerShell 7 vs. Git Bash (`S3-6` promises Git Bash only).
- **`U14` (other `#333` refresh routes):** verify whether `edited`/`labeled` vs. `@dependabot rebase` checks out the landed `S3-2` base (`#389` uses `@dependabot rebase`).
- **`U15` (`K2` rollout):** verify zero `startup_failure` on a public generated project after `S1B-K2` policy apply.
- **`U16` (untargeted workflow policy):** on a disposable repo with the `K2` policy active, confirm a second untargeted `pull_request_target` workflow remains blocked.
