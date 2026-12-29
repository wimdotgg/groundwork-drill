# Switching to Gate: runbook and drill record

[#396](https://github.com/wimdotgg/groundwork/issues/396) drilled this in `wimdotgg/groundwork-drill`; [#389](https://github.com/wimdotgg/groundwork/issues/389) runs it here, after the landing [#426](https://github.com/wimdotgg/groundwork/issues/426); [#397](https://github.com/wimdotgg/groundwork/issues/397) deletes the old jobs last. #396 changed no setting of this repository.

`W` stands for `node scripts/agent/token.mjs exec --`. "Old checks" are `Check`, `PR metadata` and `pr-size` from GitHub Actions (App ID 15368). Times are UTC.

## Live runbook

Before step 1, all of this holds:
- #426 is closed, the sync to `epic/334` is merged, and only the PR of #389 is open into `epic/334`: `W gh pr list --base epic/334 --state open`.
- [#564](https://github.com/wimdotgg/groundwork/issues/564) is on `main`; the repairs #570, #571, #572, #575, #588 and #600 landed with #426.
- The keeper App has Checks read and write (#401), and environment `main` allows only branch `main` and holds `KEEPER_APP_KEY` and `KEEPER_APP_CLIENT_ID` (#401). The owner creates it in the first visit of #401, before `GATE_MODE`: GitHub creates a missing one without protection as soon as a job names it.
- Every PR that was open when #426 landed got one update from its base: `W gh pr update-branch N`. Before that it starts no signal. For Dependabot's #333 the owner comments `@dependabot rebase` in step 2 instead.

| Step | Who | Do | Go on when | Way back |
|---|---|---|---|---|
| 1. Shadow | Owner | [Repository variables](https://github.com/wimdotgg/groundwork/settings/variables/actions): new `GATE_MODE` = `shadow` | | Delete `GATE_MODE` |
| | Agent | `W gh workflow run gate-sweep.yml --ref main`. For each PR reported as missing, run the command it prints, then sweep again | Every job green, one `Gate (shadow)` per open PR, no merge, label, update or close | |
| 2. Active | Owner | Same page: `GATE_MODE` = `active`. On [#333](https://github.com/wimdotgg/groundwork/pull/333): comment `@dependabot rebase` | | Delete `GATE_MODE`; the old rules were never changed |
| | Agent | `W gh pr checks PR` for the PR of #389 and for #333 | The PR of #389 has a passing `Gate (epic)`, #333 has a posted `Gate`, both from the keeper App. A refusal that only lacks reviews is a verdict | |
| 3. Rules | Agent | Save both live rulesets (`W gh api repos/wimdotgg/groundwork/rulesets/ID`). `W node scripts/admin/request.mjs check --repo groundwork` | | Nothing to undo: `check` only reads |
| | Owner | Approve that `check` run. It needs an approval too, because every `admin-run` runs in the environment `admin` | The report names only the changes of this switch | Reject the run |
| | Agent | `W node scripts/admin/request.mjs apply-settings --repo groundwork --ref LANDING_SHA` (the squash commit of #426) | | Below, "After the rules" |
| | Owner | Approve that `apply-settings` run | The run is green | Before the approval: reject the run |
| | Agent | Read back: `Gate` alone on `main`, `Gate (epic)` alone on `epic/*`, both from App ID 5796650; the Actions policy for `protected-labels`, merge commits and the queue as in the files; `require_extra_approval_for_unattributed_changes` is `true` on both | Every field matches | |
| | Agent | Merge the PR of #389 into `epic/334` with the chained command in `AGENTS.md` | It merges on `Gate (epic)` alone | |
| 4. `main` | Agent | #333: every commit is Dependabot's and all five updates are minor or patch. Another session posts a comment review | | |
| | Owner | Approve the head of #333 | `Gate` passes on that head | |
| | Agent | `W gh pr merge 333 --auto --squash` | It merges on Gate alone. If any condition fails: record why, then take a small standalone Chore through the same three rows (review, the owner's approval only on protected paths, enqueue) | |
| 5. Bypass | Owner | Read the bypass list of [every ruleset](https://github.com/wimdotgg/groundwork/settings/rules) to the agent | Recorded | |
| 6. Lanes | Owner | [Environment `main`](https://github.com/wimdotgg/groundwork/settings/environments): `GATE_SWEEP_LANES` (read by the code of #594 and the stage 5 tasks after it), one lane more after each clean run | One clean run per lane, or the lane is named as off with the reason | Take the lane out |

**After the rules**, the way back is one approval and needs no result of Gate and no pull request:
1. Agent: `W node scripts/admin/request.mjs apply-settings --repo groundwork --ref LANDING_SHA --args '{"requiredChecks":"old"}'`. Owner: approve the run.
2. Owner: empty `GATE_SWEEP_LANES`, then delete `GATE_MODE`.
3. Agent: read both rulesets back (the old three checks, App ID 15368, every other field as before) and link a run of each old job on an open PR.
4. If that run fails, the owner sets the required checks of `main` and `epic-branches` by hand to `Check`, `PR metadata` and `pr-size`, source GitHub Actions. Never require a name without its App: any workflow could post it. Then step 3.

A ruleset imported by hand never replaces one of the same name: GitHub refuses it ("Name must be unique"). Rename the live one, import, read back, then delete the renamed one; no branch is without rules in between. **Drift warning:** while the renamed one stands, both decide, and `W node scripts/admin/request.mjs check --repo groundwork` lists it as `extra`. The way back never deletes it, a normal `apply-settings` does. Delete it by hand, then run that `check` again (the owner approves the run). An auto-merge armed while a rule blocked it does not start when the rule goes: `gh pr merge PR --disable-auto`, then arm it again. A PR that stays blocked although its newest `Gate` passed: seen in the drill only, and it belongs to the stand-in, see "Blocked after a pass" below. If it happens here, where the keeper App posts, that explanation is wrong: take the way back above.

The old jobs run until #397, so the old rules work again at once. No check enforces the second-agent review then: no session enqueues a PR without one.

## Broken Gate

A broken Gate refuses or stays silent on PRs that follow the rules, and a rerun does not help. If the way back above is enough, take it: no ruleset goes off. Otherwise one PR repairs Gate while the affected ruleset is off (owner's answer Q3 = A).

1. **Stop.** Tell every session not to mark a PR ready or enqueue one, and add that line to `## Decisions` of #334.
2. **Disarm.** `W gh pr list --state open --json number,title,autoMergeRequest`, then `W gh pr merge PR --disable-auto` for each armed PR. Take queued PRs out on the PR page, **Remove from queue**.
3. **Sweep off.** Owner: **Actions -> gate-sweep -> Disable workflow**. Confirm that nothing is armed or queued.
4. **Issue first.** Open a standalone Chore `chore(gate): repair broken Gate` for `main` with `Related: #396`, claim it, open the PR. The record names the issue, the ruleset and the time before anything goes off.
5. **One ruleset off.** After a review by another session and the owner's approval: owner, [Rules](https://github.com/wimdotgg/groundwork/settings/rules), the affected ruleset only (`main` or `epic-branches`), **Enforcement status -> Disabled**, save.
6. **Repair.** Merge that one PR and nothing else.
7. **On again.** Owner: the same page, **Active**. Agent: read the ruleset back and compare every field with its file.
8. **Drill again.** Owner: empty `GATE_SWEEP_LANES`, then enable `gate-sweep`. Agent: repeat the drill below that covers the fault, for a fault of the sweep one run of it. It fails: the owner disables the sweep again, and you go back to step 4. It passes: the owner adds the lanes again as in step 6 of the live runbook.
9. **Record.** The time from step 5 to the end of step 8 counts as **not On**. Put gap, repair PR, read-back and result into the table here, into `docs/overhaul/log.md` and into `## Decisions` of #334.
10. **Go on.** `W node scripts/agent/next.mjs`; resume or claim what it names, or report why nothing is ready.

| Issue | PR | Ruleset | Off at | Active and read back at | Drill repeated | Not On |
|---|---|---|---|---|---|---|
| none so far | | | | | | |

## Drill record

The drill repository has no keeper App. A stand-in posts as GitHub Actions with `GITHUB_TOKEN`, so its rulesets name App ID 15368, and its mode is written in its own workflow files. Not proven there: the keeper key, the hourly start and the `apply-settings` way back. #401 and #389 show the first two, the tests of #564 the third.

**Who acted.** Visits 1 and 2 (2026-12-26): the owner. Visit 3 (2026-12-27): an agent carried out the owner's steps in the owner's signed-in browser session, on the owner's explicit one-off order, which they extended to the approval of #106. So visit 3 proves that Gate accepts the owner's account and refuses the agent App's; it does not prove that the owner looked.

| Field | Value |
|---|---|
| Seed | `epic/334` at 4c963b56, the merge of #395; reseed [#83](https://github.com/wimdotgg/groundwork-drill/issues/83), [#84](https://github.com/wimdotgg/groundwork-drill/pull/84), head dbfe42ae, tree 3fd9f73b, green except `pr-size` (label by the owner), approved 2026-12-26T18:56Z, merged as 211390af. 22 files differ from the seed: 11 drill edits, 11 documents and `signal.yml` of the drill |
| Reseed deletes | `judge.yml` alone; it judged the reseed's merge group a last time: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/51993624590) |
| Old rulesets, exported in visit 3 | `main` 30509851, `epic-branches` 30426354; both equal to live; bypass: organization admin on pull requests, and empty |
| Shadow on `main` at 211390af | One event judgement, on [#87](https://github.com/wimdotgg/groundwork-drill/pull/87): [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/51994256359). One sweep: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/51994591562), every job green |
| Mode `active` | [#88](https://github.com/wimdotgg/groundwork-drill/issues/88), [#89](https://github.com/wimdotgg/groundwork-drill/pull/89), head 702a0d37, reviewed by another session, approved 2026-12-26T20:07Z, merged on the old checks as 991156d6 |
| Practice Epic | [#85](https://github.com/wimdotgg/groundwork-drill/issues/85) with one task [#86](https://github.com/wimdotgg/groundwork-drill/issues/86); plan [#87](https://github.com/wimdotgg/groundwork-drill/pull/87), head a363f97f, approved 20:08Z, merged as 1bdf1c58; `accepted` by the owner 20:08Z; closed 12-27 14:08Z after the [acceptance comment](https://github.com/wimdotgg/groundwork-drill/issues/85#issuecomment-8122217360) |
| Repair (AC15) | [#105](https://github.com/wimdotgg/groundwork-drill/issues/105), [#106](https://github.com/wimdotgg/groundwork-drill/pull/106), head 3e231303: the `scripts/gate/` files of the repair in this PR, line for line; [review](https://github.com/wimdotgg/groundwork-drill/pull/106#pullrequestreview-6521562013) by another session, approved 13:34Z, merged on `Gate` alone as 4718b2a8 |
| Label `dependencies` | Created by an agent, applied by none. Dependabot's [#1](https://github.com/wimdotgg/groundwork-drill/pull/1) is older than the label and got none in its rebase of 2026-12-26, so Gate judges it as an ordinary PR: the exemption needs the label, set by Dependabot itself |

### Order (AC2)

| Reading | Time (UTC) | Observed |
|---|---|---|
| `active`, the old checks decide | 12-26 20:28 to 20:31 | Sweep [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52004289484): [#103](https://github.com/wimdotgg/groundwork-drill/pull/103) has `Gate (epic)` success without a review; [#93](https://github.com/wimdotgg/groundwork-drill/pull/93) and [#95](https://github.com/wimdotgg/groundwork-drill/pull/95) have a `Gate` verdict to `main` |
| Import over an existing name (A19) | 12-27 12:21 | Refused, nothing created. Renamed the live rulesets, imported, deleted the renamed ones. Drift until 12:24: old and new rulesets both decided. The drill has no admin App, so no `check` ran; the read-back listed both |
| Both rulesets read back | 12:24 | `main` 30628001: `Gate` alone; `epic-branches` 30628049: `Gate (epic)` alone; App 15368; every field of both files that an agent can read is live. It cannot read the bypass lists; seen on the import form instead: organization admin on pull requests, and empty |
| The PR into `epic/*` merges on `Gate (epic)` alone | 13:50 | [#103](https://github.com/wimdotgg/groundwork-drill/pull/103), head 9df63359, merged as 39d16b43 |
| Way back: the exported `epic-branches` imported | 13:54 to 13:55 | 30631543: the old three checks, all 24 fields that an agent can read as exported, bypass list empty on the form; `main` stayed on `Gate`. 30628049 renamed first, deleted last |
| The new `epic-branches` imported again | 13:56 to 13:57 | 30631692: `Gate (epic)` alone, every field of the file that an agent can read, bypass list empty on the form; 30631543 renamed first, deleted last |

### Refusals and passes (AC3 to AC6, AC15)

| Drill | PR, head | Observed |
|---|---|---|
| `Gate` also asked from App 57789, which never posts it | [#93](https://github.com/wimdotgg/groundwork-drill/pull/93), 95a4b358, issue [#92](https://github.com/wimdotgg/groundwork-drill/issues/92) | Blocked (12:26) although `Gate` of App 15368 had [passed](https://github.com/wimdotgg/groundwork-drill/runs/160796265287) after the [review](https://github.com/wimdotgg/groundwork-drill/pull/93#pullrequestreview-6516954806); free once that rule was gone |
| `main` on Gate alone | [#93](https://github.com/wimdotgg/groundwork-drill/pull/93), 95a4b358, issue [#92](https://github.com/wimdotgg/groundwork-drill/issues/92) | Same [review](https://github.com/wimdotgg/groundwork-drill/pull/93#pullrequestreview-6516954806). Merged 12:37 as 72c8c524; merge group [check](https://github.com/wimdotgg/groundwork-drill/runs/161129117853) |
| `main` without a second-agent review, then with one | [#95](https://github.com/wimdotgg/groundwork-drill/pull/95), 8be0f89e, issue [#94](https://github.com/wimdotgg/groundwork-drill/issues/94) | Blocked, [refused](https://github.com/wimdotgg/groundwork-drill/runs/160792130777); after [review](https://github.com/wimdotgg/groundwork-drill/pull/95#pullrequestreview-6521312321) `Gate` passed: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52110040131) |
| Review of an older head | [#95](https://github.com/wimdotgg/groundwork-drill/pull/95), 1c67ffaa, issue [#94](https://github.com/wimdotgg/groundwork-drill/issues/94) | Refused: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52110526912). After [review](https://github.com/wimdotgg/groundwork-drill/pull/95#pullrequestreview-6521355509) passed and merged 12:53 as 714ddaf1 |
| Child without any review | [#103](https://github.com/wimdotgg/groundwork-drill/pull/103), 9df63359, issue [#86](https://github.com/wimdotgg/groundwork-drill/issues/86) | Merged on `Gate (epic)` alone: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52117739138) |
| Green child moved to `main` | [#103](https://github.com/wimdotgg/groundwork-drill/pull/103), 30575729 | Refused: [check](https://github.com/wimdotgg/groundwork-drill/runs/161125614574). Back on its Epic it needed new project checks: closed and reopened, as NEXT says |
| Waiting for project checks, then passed (AC15) | [#103](https://github.com/wimdotgg/groundwork-drill/pull/103) | Before the repair: [passed](https://github.com/wimdotgg/groundwork-drill/runs/161127612474), merge refused while [an older check](https://github.com/wimdotgg/groundwork-drill/runs/161127219929) stood unfinished. After it, new head 9df63359: judged while `ci` ran, [waiting](https://github.com/wimdotgg/groundwork-drill/runs/161155230010); the next [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52117739138) closed that check and passed; merged 13:50. On the old head 30575729 the [sweep](https://github.com/wimdotgg/groundwork-drill/actions/runs/52117054452) closed the old check too, yet GitHub still said blocked 2 minutes later, with nothing unfinished left; cause below |
| Landing without the owner's approval, then with it | [#104](https://github.com/wimdotgg/groundwork-drill/pull/104), 39d16b43, issue [#85](https://github.com/wimdotgg/groundwork-drill/issues/85) | Refused for that approval alone, with a [review](https://github.com/wimdotgg/groundwork-drill/pull/104#pullrequestreview-6521697208) present: [check](https://github.com/wimdotgg/groundwork-drill/runs/161161081694). After [review](https://github.com/wimdotgg/groundwork-drill/pull/104#pullrequestreview-6521709154) passed; one squash 6453653c on `Gate` alone, 14:06 |
| No signal: the PR deletes `gate-signal.yml` and `ci.yml` | [#101](https://github.com/wimdotgg/groundwork-drill/pull/101), bbc611ec, issue [#100](https://github.com/wimdotgg/groundwork-drill/issues/100) | No result by itself; the sweep refuses and names the file to restore: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52004289484), [check](https://github.com/wimdotgg/groundwork-drill/runs/160791887084). Merge asked on 12-27: armed, never queued, blocked; disarmed |
| No traceable issue | [#102](https://github.com/wimdotgg/groundwork-drill/pull/102), 1fa77c88, no issue on purpose | Refused: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52004289484), [check](https://github.com/wimdotgg/groundwork-drill/runs/160791899054). Merge asked on 12-27: armed, never queued, blocked; disarmed |
| Size and integrity: no exception | [#97](https://github.com/wimdotgg/groundwork-drill/pull/97), [#99](https://github.com/wimdotgg/groundwork-drill/pull/99), issues [#96](https://github.com/wimdotgg/groundwork-drill/issues/96), [#98](https://github.com/wimdotgg/groundwork-drill/issues/98) | Both refused: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52004289484) |
| The exact lines in an agent's review | [#97](https://github.com/wimdotgg/groundwork-drill/pull/97), [#99](https://github.com/wimdotgg/groundwork-drill/pull/99) | [review](https://github.com/wimdotgg/groundwork-drill/pull/97#pullrequestreview-6516963433), [review](https://github.com/wimdotgg/groundwork-drill/pull/99#pullrequestreview-6516974027); both refused: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52005879713), [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52006140927) |
| Owner's lines name other items | [#99](https://github.com/wimdotgg/groundwork-drill/pull/99), 9aa4d046 | [review](https://github.com/wimdotgg/groundwork-drill/pull/99#pullrequestreview-6521258296); refused: [check](https://github.com/wimdotgg/groundwork-drill/runs/161126579798) |
| Owner's lines name the exact items | [#97](https://github.com/wimdotgg/groundwork-drill/pull/97), 6a03da39 | [review](https://github.com/wimdotgg/groundwork-drill/pull/97#pullrequestreview-6521256293); passed: [check](https://github.com/wimdotgg/groundwork-drill/runs/161126422025) |
| One more commit after that approval | [#97](https://github.com/wimdotgg/groundwork-drill/pull/97), f969887f | GitHub dismissed the owner's review; refused again for size, for the deleted test and for the review of an older head: [check](https://github.com/wimdotgg/groundwork-drill/runs/161165023553); blocked |
| Release PR, forged bot commit | Replayed, no PR | At 4718b2a8, command below: 6 tests, 6 pass. The release PR lacks only the owner's approval, no second-agent review; a commit not proven to be the bot's makes an ordinary PR |

The release PR and the forged bot commit are replayed from fixtures (`node --test --test-name-pattern "#570" scripts/gate/judge.test.mjs scripts/ci/pr-size.test.mjs scripts/ci/pr-metadata.test.mjs`): the drill has no release App. [#401](https://github.com/wimdotgg/groundwork/issues/401) has a PR written by the release App itself.

**Cleanup** (read 12-27 14:16Z): #97, #99, #101 and #102 closed without a merge, #96, #98 and #100 closed as not planned, branches kept. Only Dependabot's #1 is open; nothing is armed, queued or running; one `main` and one `epic-branches`, both on Gate. The import files are removed.

### Blocked after a pass

GitHub kept two heads blocked although Gate had passed on them: 30575729 of [#103](https://github.com/wimdotgg/groundwork-drill/pull/103) and 0b0cd062 of [#116](https://github.com/wimdotgg/groundwork-drill/pull/116) (a plan PR of #401's drill). GitHub documents the cause ([check runs created with `GITHUB_TOKEN` stay "Expected"](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks#check-runs-created-with-github_token-stay-expected)): such a check lands in the suite of any workflow run on that commit, and once that workflow has a newer run there, the check no longer counts. On both heads the workflow that held the check had run again before Gate passed: after a reopen on #103, after a title edit on #116. On none of the heads that merged had it run again for the same event.

A session then forced both outcomes on [#135](https://github.com/wimdotgg/groundwork-drill/pull/135), 2026-12-27 18:54Z to 19:11Z. All six steps went as predicted. Nothing was merged; "free" and "blocked" are what GitHub reported for the PR.

| Step, each followed by a new pass of `Gate (epic)` | GitHub |
|---|---|
| New PR, the check sits in a run of `gate-signal`: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52155443725) | Free |
| Comment review, so `gate-signal` runs again for another event: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52155792488) | Free |
| Title edit, so `gate-signal` runs again for the same event: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52156077457) | Blocked |
| Closed and reopened: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52156540793) | Blocked |
| New commit, the check now sits in a run of `protected-labels`: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52157132105) | Free |
| The same title edit again: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52157542678) | Free |

GitHub's page does not say "for the same event"; that is observed, in the second step and on [#115](https://github.com/wimdotgg/groundwork-drill/pull/115). A new commit freed the PR. No other way out was found: a rerun of Gate, a title edit, closing and reopening, arming and 14 minutes of waiting did not free one.

This corrects two readings above. That an unfinished check of Gate blocks a PR beside a newer pass (AC15) rests on head 30575729 alone, which this cause blocked anyway: it is unproven, not refuted, and the repair stays because it does no harm. The keeper posts with its own App token, which GitHub recommends for this case. That a pass of the keeper still counts after an edit or a reopen is not proven yet: [#401](https://github.com/wimdotgg/groundwork/issues/401), then #389.

## Handover to #389

Do the live runbook in its order: #426 has landed, #389 applies, #397 deletes the old jobs. The drill found one fault, repaired here (AC15): Gate left its check "waiting for project checks" unfinished beside a pass. Whether that alone blocks a PR is unproven ("Blocked after a pass"). Shadow cannot show it, because it posts every result as completed.
