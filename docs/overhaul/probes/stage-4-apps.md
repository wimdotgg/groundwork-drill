# Stage 4A event-path probes

**Status:** complete. A6 passed at the first try, A12 rests on evidence from the live release App, A17 on GitHub's documentation. Two points go to #401. The owner approved on 2026-12-26 from 07:15Z to 07:17Z; the probes ran from 07:19Z to 07:59Z. Times are UTC.

This record belongs to #380 (A6, A12, A17). The approval probes A7 and A9 of #381 use the same visit and have their own record. An earlier plan with a test App, its key, a drill environment and a rules import was dropped on 2026-12-25 by the coordinating session under the owner's delegation.

## Stage 4A gate entry, 2026-12-25

First written against `epic/334` `f0bdd61d`, re-checked at 21:48Z against `epic/334` `badcc582`. `main` is `ea455381`, unchanged since the epic branch started.

**Predecessors:** #370 is closed as completed (19:36Z). #379 and #339 are open. #380 and #381 use no stage 3 result and may run first; At that time #382 AC6 was to check both, and the probe outcomes, before any Gate code merged.

**Update, 2026-12-26, 02:20Z:** #379 and #339 are closed as completed. On the decision of the coordinating session the Gate rules merged before the probes ran: #382, #383, #384, #385, #481, #484 and #485 are closed as completed, with the conservative fallback where a probe result is missing. #388 now waits for #380 and #381. #390 AC7 compares every probe outcome with the merged rules and the workflows, and a difference gets a repair task. The table below is the state of 2026-12-25.

**Method:** a script read the live bodies and links of all open stage 4A tasks and of #484 and #485 (they sit under #341 but block stage 4A tasks), checked every path in Touches, and compared every cited `path:line` at `ea45538` with the current file.

| Task | Open blockers | Touches | Size line | Bridges |
|---|---|---|---|---|
| #380 | none | this file | 1 file, about 300 lines | B21 |
| #381 | #380 | 1 new file | about 250 lines | B13 |
| #382 | #379, #380, #381, #412 | 12 present | about 307 lines | B1, B19 |
| #383 | #382 | 4 new | about 379 lines | none |
| #384 | #382, #383 | 1 present, 2 new | about 259 lines | B1, B7, B18, B27 |
| #385 | #383 | 2 present, 3 new | about 374 lines | B15, B16 |
| #387 | #383 | 2 new | about 377 lines | B13, B14 |
| #481 | #383 | 2 new | none given | none |
| #484 | #382, #384 | 2 from #384, 2 present | about 315 lines | B1, B7 |
| #485 | #381, #383 | 3 new | about 178 lines | none |
| #388 | #385, #387, #481, #484, #485 | 2 present, 4 new | about 400 lines | none |
| #390 | #388 | 2 present | about 80 lines | none |

#386 is closed as not planned and #480 as completed. The size lines of the Gate tasks were counted on their drafts. #388 is at the limit of 400 lines.

**Line references that moved since `ea45538`:** `settings.json` 50 -> 70, 56 -> 76; `rulesets/main.json` 22 -> 23, 25 -> 26, 30 -> 31; `review-queue.mjs` 16 -> 17, 31 -> 28, 63 -> 62; `config.mjs` 158 -> 159, 203 -> 204; `issue-model.mjs` 230 -> 365; `markdown.mjs` 155 -> 252; `next.mjs` 34 -> 37; `pr-metadata.mjs` 527 -> 868; `pr-size.mjs` 85 -> 139; `test-integrity.mjs` 160 -> 289; `test-integrity.test.mjs` 11 -> 13; `docs/workflow.md` 56 -> 78. The code at `issue-model.mjs:98` and `pr-metadata.mjs:238` was rewritten. All others are unchanged.

**`legacyEpics`:** #334 is the only open accepted Epic.

**plan-lint 334:** exit 0, no failures, 105 tasks, at 21:58Z.

**Owner steps ahead:** the visit below for #380 and #381; one approval of a drill PR for #392; the drill sitting of #396, which also answers the ruleset import (A19); the sitting of #401 with the release App; the fresh-repository sitting of #419; the first landing in #426 and the activation in #389.


## Setup

| Field | Record |
|---|---|
| Repository | `wimdotgg/groundwork-drill`, public, organization on GitHub Free |
| Drill `main` before the visit | `86e7b1e1` |
| Rules | Ruleset `30509851` `main`: Active, merge queue, squash only, code-owner review, stale approvals dismissed on push; required `Check`, `PR metadata`, `pr-size` and CodeQL. Ruleset `30426354` `epic-branches`: Active |
| Actors | Agent App through `token.mjs exec`; the owner only approves; GitHub Actions (App ID 15368) posts the checks |
| Stand-in judge | Runs from `main` with `GITHUB_TOKEN` and `checks: write`. It always passes and no rule requires it |

| PR | Head -> base | Purpose | Owner approval |
|---|---|---|---|
| [#53](https://github.com/wimdotgg/groundwork-drill/pull/53) | `issue/52` `576ca39e` -> `main` | Brings signal and judge to `main` | Yes: workflow files have a code owner |
| [#55](https://github.com/wimdotgg/groundwork-drill/pull/55) | `issue/54` `94c00b7f` -> `main` | One workflow comment; base change with a workflow edit (#381) | Yes |
| [#57](https://github.com/wimdotgg/groundwork-drill/pull/57) | `probe/380-update` `be983193` -> `main` | One docs file; `main` update, sync and base change (#381). Never merged | Yes |
| [#66](https://github.com/wimdotgg/groundwork-drill/pull/66) | `issue/65` `9494005d` -> `main` | One docs file; Gate on a merge group | No: docs have no code owner, state `CLEAN` without a review |
| [#71](https://github.com/wimdotgg/groundwork-drill/pull/71) | `issue/70` `4feead93` -> `main` | One docs file; moves `main` once more for the last probe of #381 | No |

Before the visit [#53](https://github.com/wimdotgg/groundwork-drill/pull/53), [#55](https://github.com/wimdotgg/groundwork-drill/pull/55) and [#66](https://github.com/wimdotgg/groundwork-drill/pull/66) had every check green. [#57](https://github.com/wimdotgg/groundwork-drill/pull/57) is red only in `PR metadata`, because it has no issue. Fallback issue [#56](https://github.com/wimdotgg/groundwork-drill/issues/56) holds the `pull_request_target` signal on its branch, without a PR. `probe/380-base` is a plain branch at `86e7b1e1`.

## Workflows

### signal.yml
```yaml
name: signal
on: [pull_request, pull_request_review, merge_group]
permissions: {}
jobs:
  signal:
    runs-on: ubuntu-latest
    steps:
      - env:
          EVENT_NAME: ${{ github.event_name }}
          EVENT_REF: ${{ github.event.pull_request.number || github.event.merge_group.head_sha }}
        run: echo "$EVENT_NAME $EVENT_REF"
```
### judge.yml
```yaml
name: judge
on:
  workflow_run: # zizmor: ignore[dangerous-triggers]
    workflows: [signal]
    types: [completed]
permissions: {}
jobs:
  judge:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      checks: write
    steps:
      - env:
          GH_TOKEN: ${{ github.token }}
          HEAD_SHA: ${{ github.event.workflow_run.head_sha }}
          SIGNAL_EVENT: ${{ github.event.workflow_run.event }}
          SIGNAL_RUN: ${{ github.event.workflow_run.id }}
        run: >-
          gh api --method POST "repos/$GITHUB_REPOSITORY/check-runs"
          -f name=Gate -f head_sha="$HEAD_SHA"
          -f status=completed -f conclusion=success
          -f "output[title]=Stand-in Gate for $SIGNAL_EVENT"
          -f "output[summary]=Signal run $SIGNAL_RUN, event $SIGNAL_EVENT. Always passes; probe only."
```
### signal.yml, fallback version
```yaml
name: signal
on: [pull_request_target, pull_request_review, merge_group]
permissions: {}
jobs:
  signal:
    runs-on: ubuntu-latest
    steps:
      - env:
          EVENT_NAME: ${{ github.event_name }}
          EVENT_REF: ${{ github.event.pull_request.number || github.event.merge_group.head_sha }}
        run: echo "$EVENT_NAME $EVENT_REF"
```
`zizmor` reports `dangerous-triggers` for every `workflow_run`. The inline ignore is the one `failure-alert.yml` has; `test-integrity` does not count it.

## Owner steps

One visit, about 3 minutes. No settings page, no key, no merge.

| Step | Page | Action | Expected |
|---|---|---|---|
| 1 | `https://github.com/wimdotgg/groundwork-drill/pull/53` | **Files changed -> Review changes -> Approve -> Submit review** | A green "approved these changes" entry |
| 2 | `https://github.com/wimdotgg/groundwork-drill/pull/55` | The same | The same |
| 3 | `https://github.com/wimdotgg/groundwork-drill/pull/57` | The same; one red check, `PR metadata`, is expected | The same |

Safety stop: if a page asks for anything else, or a check other than `PR metadata` on [#57](https://github.com/wimdotgg/groundwork-drill/pull/57) is red, the owner stops and says so. The agent writes nothing until all three approvals are on the current heads.

## Agent steps after the visit

`REPO` is the drill, `DRILL` its clone. Each GitHub command runs through `node scripts/agent/token.mjs exec --`. Each reading saves the head, base, reviews with state and `commit_id`, check runs with ID and App, merge state and timeline. A wait for a signal or `Gate` ends after 5 minutes with the result "none". Checks get 10 minutes and a merge 15; if they do not finish, the run stops before its next write.

1. Check the approvals: `gh api repos/$REPO/pulls/PR/reviews`; the last owner review must be `APPROVED` on the current head of [#53](https://github.com/wimdotgg/groundwork-drill/pull/53), [#55](https://github.com/wimdotgg/groundwork-drill/pull/55) and [#57](https://github.com/wimdotgg/groundwork-drill/pull/57).
2. Fixture: `gh pr merge 53 --repo $REPO --auto --squash`, then `git -C "$DRILL" fetch origin` after the merge.
3. Epic base: merge `origin/main` into `probe/380-gate-epic`, push, `gh pr create --repo $REPO --base epic/21 --head probe/380-gate-epic`. Missing signal: branch `probe/380-no-signal` from `origin/main`, `git rm .github/workflows/signal.yml`, push, `gh pr create --repo $REPO --base main --head probe/380-no-signal`. Neither is merged.
4. Review event: `gh pr review 55 --repo $REPO --comment --body TEXT`; read `Gate` on the head.
5. #381 on [#55](https://github.com/wimdotgg/groundwork-drill/pull/55), base change: `gh pr edit 55 --repo $REPO --base probe/380-base`, read, `--base main`, read. [#55](https://github.com/wimdotgg/groundwork-drill/pull/55) is not merged: its approval, if it survives, is the spare for the last probe.
6. #381 on [#57](https://github.com/wimdotgg/groundwork-drill/pull/57): merge `origin/main` into `probe/380-update`, push, read. The push also shows `Gate` for `pull_request` on `main`.
7. Merge group: `gh pr merge 66 --repo $REPO --auto --squash`; read signal and `Gate` on the group commit with `gh api repos/$REPO/commits/SHA/check-runs`.
8. #381 on [#57](https://github.com/wimdotgg/groundwork-drill/pull/57): branch `probe/380-sync` from its head, merge the new `origin/main`, push, PR into `probe/380-update`, `gh pr merge PR --repo $REPO --merge`, read. Then `gh pr merge 71 --repo $REPO --auto --squash`, the base change as in step 5, and a pushed merge of `main` with a hidden edit; the record of #381 gives the order.
9. Read the two PRs of step 3: `Gate` on the epic PR; no signal run and no `Gate` after 5 minutes on the other.
10. Cleanup: `gh pr close` for every unmerged fixture PR, `gh issue close` for its issue. The judge stays on drill `main` until the #396 reseed removes it.

## A6: signal and judge

| Reading | Expected | Observed |
|---|---|---|
| Signal on `pull_request`, base `main` | Run on the PR head | Yes: run [51851715708](https://github.com/wimdotgg/groundwork-drill/actions/runs/51851715708) on `576ca39e` ([#53](https://github.com/wimdotgg/groundwork-drill/pull/53)), 21:37Z |
| Signal on `pull_request_review` | Run on the PR head | Yes: run [51851302322](https://github.com/wimdotgg/groundwork-drill/actions/runs/51851302322) on `db0b09b2` ([#53](https://github.com/wimdotgg/groundwork-drill/pull/53)), 21:34Z; a comment review by the agent App starts it |
| Signal on `pull_request`, base `epic/*` | Run on the PR head | Yes: run [51851407351](https://github.com/wimdotgg/groundwork-drill/actions/runs/51851407351) on `db0b09b2` ([#64](https://github.com/wimdotgg/groundwork-drill/pull/64) into `epic/21`, closed unmerged), 21:35Z |
| `GITHUB_TOKEN` with `checks: write` may post a named check | Check run by GitHub Actions | Yes: `Gate-rehearsal`, check run [160305922797](https://github.com/wimdotgg/groundwork-drill/runs/160305922797) on `b23ea3c9`, from a push on a probe branch. It shows the write, not the judge path |
| The PR copy gets no rights | Empty permissions | Yes: the log of run [51851302322](https://github.com/wimdotgg/groundwork-drill/actions/runs/51851302322) shows only `Metadata: read`. No secret exists in the drill for it to reach |
| `Gate` after `pull_request`, base `main` | On the PR head, from the judge on `main` | Yes: check [160513425392](https://github.com/wimdotgg/groundwork-drill/runs/160513425392) on `682f332c` ([#57](https://github.com/wimdotgg/groundwork-drill/pull/57)), signal [51916439198](https://github.com/wimdotgg/groundwork-drill/actions/runs/51916439198), judge [51916459104](https://github.com/wimdotgg/groundwork-drill/actions/runs/51916459104), 07:37Z. Again on `4742e1cd` and `75e10274` |
| `Gate` after `pull_request_review` | On the PR head | Yes: check [160510095340](https://github.com/wimdotgg/groundwork-drill/runs/160510095340) on `94c00b7f` ([#55](https://github.com/wimdotgg/groundwork-drill/pull/55)), signal [51915391720](https://github.com/wimdotgg/groundwork-drill/actions/runs/51915391720), judge [51915411016](https://github.com/wimdotgg/groundwork-drill/actions/runs/51915411016), 07:26Z. A dismissed review starts it too: check [160511214665](https://github.com/wimdotgg/groundwork-drill/runs/160511214665), signal [51915704192](https://github.com/wimdotgg/groundwork-drill/actions/runs/51915704192), 07:30Z |
| `Gate` after `merge_group` | On the merge group commit | Yes: check [160514051828](https://github.com/wimdotgg/groundwork-drill/runs/160514051828) on `46783d9d` ([#66](https://github.com/wimdotgg/groundwork-drill/pull/66)), signal [51916630374](https://github.com/wimdotgg/groundwork-drill/actions/runs/51916630374), judge [51916649470](https://github.com/wimdotgg/groundwork-drill/actions/runs/51916649470), 07:38:55Z, before the merge at 07:39:24Z |
| `Gate` for a PR into `epic/*` | On the PR head | Yes: check [160508571203](https://github.com/wimdotgg/groundwork-drill/runs/160508571203) on `e1266ffb` ([#72](https://github.com/wimdotgg/groundwork-drill/pull/72) into `epic/21`), signal [51914918438](https://github.com/wimdotgg/groundwork-drill/actions/runs/51914918438), judge [51914942076](https://github.com/wimdotgg/groundwork-drill/actions/runs/51914942076), 07:22Z |
| Signal file deleted | No signal run, no `Gate`, absence visible in the API | Yes: [#73](https://github.com/wimdotgg/groundwork-drill/pull/73) at `e3862e40`, opened 07:25Z; at 07:58Z the head had 15 checks, no signal run and no `Gate` |

Every judge run started from drill `main` and wrote to the commit that `workflow_run.head_sha` named: the PR head, or the merge group commit.

**A signal can be missing without a deletion.** `pull_request_review` runs the workflow from the PR's merge commit (`refs/pull/N/merge`). After [#53](https://github.com/wimdotgg/groundwork-drill/pull/53) brought signal to `main`, GitHub had rebuilt that commit for [#55](https://github.com/wimdotgg/groundwork-drill/pull/55) but not for [#57](https://github.com/wimdotgg/groundwork-drill/pull/57), whose merge commit still had parent `86e7b1e1`. A comment review on [#57](https://github.com/wimdotgg/groundwork-drill/pull/57) at 07:31Z therefore started no signal; the next push did. A PR that is open when the signal file reaches `main` can stay without `Gate` until it is updated. #388, #389 and #393 have to expect that.

**Limit:** the judge was a stand-in with `GITHUB_TOKEN` that always passes. It proves the event path, not the keeper App and not a verdict.

**Fallback, not used:** if no signal starts, the owner allows `pull_request_target` for `signal.yml` once (**Settings -> Actions -> Policies**: policy `signal-target`, only `.github/workflows/signal.yml`, events `pull_request_target`, `pull_request_review`, `merge_group`) and the fallback version replaces the file. A second failure parks every dependent stage named in Context part 07. With the fallback in use, the missing signal is unproven and goes to #393.

## A12: App and environment

No test App was created. What the live release App already shows:

| Fact | Evidence |
|---|---|
| A `main`-only environment refuses a PR ref | [#247](https://github.com/wimdotgg/groundwork/issues/247); run [45059252257](https://github.com/wimdotgg/groundwork/actions/runs/45059252257): `Branch "refs/pull/244/merge" is not allowed to deploy to release due to environment protection rules.` GitHub no longer keeps the log; the annotation is quoted in `docs/runs/postv1-release-race-fix.md` |
| An App token is minted from that environment on `main` | Run [46989718862](https://github.com/wimdotgg/groundwork/actions/runs/46989718862), `workflow_dispatch` on `main`, 2026-12-02T22:55:14Z, job `release-please` succeeded |
| Present grants of the release App | Contents, Pull requests and Issues read/write, Metadata read (`docs/spec.md`, section 2.2) |
| A private App installs only on the account that owns it | https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private |
| Visibility is changed under **Advanced -> Danger zone** | https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration |

Two points stay open and go to #401, before anything on `main` depends on them:
1. Whether the keeper App may write the `Gate` check.
2. Whether a required check can be bound to the keeper App.

Personal-account installation is proven in #419.

## A17: repository secrets

GitHub states that any user with write access to a repository has read access to all its Actions secrets: https://docs.github.com/en/actions/reference/security/secure-use. Repository secrets therefore count as visible to every branch workflow, and **On** requires moving them to `main`-only environments. No secret was created and no probe ran.

## Safety stops

Stop when an owner identity appears in agent hands, a secret appears in a log, a write lands outside the drill, or a merge breaks a rule. An approval is never given or replaced by an agent. Nothing is pushed to [#53](https://github.com/wimdotgg/groundwork-drill/pull/53), [#55](https://github.com/wimdotgg/groundwork-drill/pull/55) or [#57](https://github.com/wimdotgg/groundwork-drill/pull/57) between the owner's approval and its probe.

## Cleanup state

Closed unmerged: [#55](https://github.com/wimdotgg/groundwork-drill/pull/55), [#57](https://github.com/wimdotgg/groundwork-drill/pull/57), [#58](https://github.com/wimdotgg/groundwork-drill/pull/58), [#64](https://github.com/wimdotgg/groundwork-drill/pull/64), [#68](https://github.com/wimdotgg/groundwork-drill/pull/68), [#69](https://github.com/wimdotgg/groundwork-drill/pull/69), [#72](https://github.com/wimdotgg/groundwork-drill/pull/72) and [#73](https://github.com/wimdotgg/groundwork-drill/pull/73), with issues [#54](https://github.com/wimdotgg/groundwork-drill/issues/54) and [#56](https://github.com/wimdotgg/groundwork-drill/issues/56). Merged into drill `main`: [#53](https://github.com/wimdotgg/groundwork-drill/pull/53) (`66079c95`), [#66](https://github.com/wimdotgg/groundwork-drill/pull/66) (`46783d9d`) and [#71](https://github.com/wimdotgg/groundwork-drill/pull/71) (`24701b9e`), which closed issues [#52](https://github.com/wimdotgg/groundwork-drill/issues/52), [#65](https://github.com/wimdotgg/groundwork-drill/issues/65) and [#70](https://github.com/wimdotgg/groundwork-drill/issues/70). Merged into a probe branch only: [#67](https://github.com/wimdotgg/groundwork-drill/pull/67) and [#74](https://github.com/wimdotgg/groundwork-drill/pull/74). The signal and the stand-in judge stay on drill `main`: the judge until the #396 reseed deletes it, the signal until later ordinary work. No App, key, environment or rule was created or changed for these probes.
