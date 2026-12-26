# Stage 4A approval probes

**Status:** complete. With stale dismissal on, an approval survives a clean base update and GitHub moves its `commit_id`; a base change to `main` and a hidden edit void it. The owner approved [#55](https://github.com/wimdotgg/groundwork-drill/pull/55) at 07:16:11Z and [#57](https://github.com/wimdotgg/groundwork-drill/pull/57) at 07:16:23Z on 2026-12-26; the probes ran from 07:26Z to 07:58Z. Times are UTC.

This record belongs to #381 (A7, A9). It uses the visit, the fixtures and the setup in [the event-path record](stage-4-apps.md) of #380. The ruleset import (A19) moved to #396.

## What is tested, and under which rules

The drill's `main` ruleset `30509851` keeps **Dismiss stale pull request approvals when new commits are pushed** on, as the real rules do and will (#395 AC3). An approval counts as kept when its review still has state `APPROVED`, whatever its `commit_id`, because GitHub can move that field to the new head ([#115](https://github.com/wimdotgg/groundwork/pull/115)); as voided when its state is `DISMISSED`. `reviewDecision` is stored but decides nothing.

| PR | Change | Used for |
|---|---|---|
| [#57](https://github.com/wimdotgg/groundwork-drill/pull/57) `probe/380-update` | One docs file, no issue, never merged | A7: clean `main` update, then a sync PR merged into the branch. A9 without a workflow edit |
| [#55](https://github.com/wimdotgg/groundwork-drill/pull/55) `issue/54` | One comment in `.github/workflows/failure-alert.yml` | A9 with a workflow edit; code-owner approval |

Nothing is pushed to either PR between the approval and its probe. Order on [#57](https://github.com/wimdotgg/groundwork-drill/pull/57): update, sync, base change, hidden edit. If the base change on [#55](https://github.com/wimdotgg/groundwork-drill/pull/55) voids its approval, the hidden edit comes before the base change on [#57](https://github.com/wimdotgg/groundwork-drill/pull/57), because it needs a living approval more (decided on 2026-12-25 by the coordinating session). If [#57](https://github.com/wimdotgg/groundwork-drill/pull/57) loses its approval early and [#55](https://github.com/wimdotgg/groundwork-drill/pull/55) keeps it, [#55](https://github.com/wimdotgg/groundwork-drill/pull/55) takes the hidden edit after a clean merge of its own. A step without a living approval still runs and is marked so. On 2026-12-26 the second case applied: [#55](https://github.com/wimdotgg/groundwork-drill/pull/55) lost its approval, so [#57](https://github.com/wimdotgg/groundwork-drill/pull/57) took the hidden edit and then the base change.

## Agent commands

`REPO` is the drill, `DRILL` its clone. GitHub commands run through `node scripts/agent/token.mjs exec --`.

```sh
# read before and after every step
gh pr view PR --repo $REPO --json baseRefName,baseRefOid,headRefOid,mergeable,mergeStateStatus
gh api repos/$REPO/pulls/PR/reviews --jq '.[]|{id,state,commit_id,submitted_at,user:.user.login}'
gh api "repos/$REPO/commits/HEAD_SHA/check-runs?per_page=100" --jq '.check_runs[]|{id,name,app:.app.slug,conclusion,started_at}'
gh api "repos/$REPO/issues/PR/timeline?per_page=100"
# A9 on #55, after the fixture #53 is on main
gh pr edit 55 --repo $REPO --base probe/380-base
gh pr edit 55 --repo $REPO --base main
# A7 on #57: main moved by the merge of #53
git -C "$DRILL" merge --no-edit origin/main && git -C "$DRILL" push origin probe/380-update
# A7 sync on #57: main moved again by the merge of #66
gh pr create --repo $REPO --base probe/380-update --head probe/380-sync --title TITLE --body-file BODY
gh pr merge SYNC_PR --repo $REPO --merge
# main moves once more: gh pr merge 71 --repo $REPO --auto --squash
# hidden edit on #57, last
git -C "$DRILL" merge --no-ff --no-commit origin/main
# add one line to docs/probe-380-update.md, then commit the merge and push it
git -C "$DRILL" merge-tree --write-tree HEAD^1 HEAD^2   # the clean tree to compare with
# A9 on #57
gh pr edit 57 --repo $REPO --base probe/380-base
gh pr edit 57 --repo $REPO --base main
```

## A7: approval after an update

| Step | Head before -> after | Review state and `commit_id` before -> after | Result |
|---|---|---|---|
| Clean `main` update made by GitHub (**Update branch**), `groundwork` [#115](https://github.com/wimdotgg/groundwork/pull/115), 2026-11-20 | `45963205` -> `8498c946`, a merge of `main` made at 21:34:45Z | Approved at 21:33:15Z on `45963205`; still `APPROVED`, and `commit_id` now names `8498c946` | Kept; merged through the queue on that approval at 21:38Z |
| Comment review by the agent App, then a clean `main` update pushed as a local merge, drill [#68](https://github.com/wimdotgg/groundwork-drill/pull/68), 22:14Z | `8abd7d56` -> `d2d22f4b` | `COMMENTED`, `commit_id` stays `8abd7d56` | Does not follow the head |
| The same with **Update branch**, drill [#69](https://github.com/wimdotgg/groundwork-drill/pull/69), 22:14Z | `ff543972` -> `6f94a1ef` | `COMMENTED`, `commit_id` stays `ff543972` | Does not follow the head |
| Clean `main` update pushed as a local merge to [#57](https://github.com/wimdotgg/groundwork-drill/pull/57), 07:36:34Z | `be983193` -> `682f332c` | Review 6513073986: `APPROVED` -> `APPROVED`; `commit_id` `be983193` -> `682f332c` | Kept |
| Sync PR [#74](https://github.com/wimdotgg/groundwork-drill/pull/74) merged into the branch of [#57](https://github.com/wimdotgg/groundwork-drill/pull/57), 07:47:04Z | `682f332c` -> `4742e1cd` | `APPROVED` -> `APPROVED`; `commit_id` `682f332c` -> `4742e1cd` | Kept |
| Pushed merge of `main` that hides one own line in `docs/probe-380-update.md`, 07:53:18Z | `4742e1cd` -> `75e10274` | `APPROVED` -> `DISMISSED` at 07:53:20Z, dismissal commit `75e10274`; `commit_id` stays `4742e1cd` | Voided |
| Own-diff edit in its own commit | not run | see below | Voided |

The own-diff edit needs no new probe. GitHub documents that this setting dismisses approvals when a commit that changes the diff is pushed: https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets. The history of `wimdotgg/groundwork` shows it live under the same setting: on [#282](https://github.com/wimdotgg/groundwork/pull/282) the owner approved `65dce28f`, the own commit `a26291b7` followed, GitHub dismissed the review with that commit, and the owner approved again. [#203](https://github.com/wimdotgg/groundwork/pull/203) shows the same for an own commit pushed together with a merge of `main`. Of 96 approved PRs there, read on 2026-12-25 at 22:12Z, one got a clean `main` update after its approval ([#115](https://github.com/wimdotgg/groundwork/pull/115), below); none got a sync or a base change.

## A9: evidence after a base change

| Reading | Without a workflow edit ([#57](https://github.com/wimdotgg/groundwork-drill/pull/57)) | With a workflow edit ([#55](https://github.com/wimdotgg/groundwork-drill/pull/55)) |
|---|---|---|
| Head SHA before, away, back | `75e10274` all three | `94c00b7f` all three |
| Owner review | No living approval, see below | `APPROVED` on `probe/380-base`; `DISMISSED` at 07:29:45Z, the second the base went back to `main`, reason "The base branch was changed." `commit_id` unchanged |
| Check runs that stay | All 19, `Gate` [160518924649](https://github.com/wimdotgg/groundwork-drill/runs/160518924649) included | All 20 on the way out, `Gate` [160510095340](https://github.com/wimdotgg/groundwork-drill/runs/160510095340) included |
| Checks that run again | `PR metadata` and `pr-size`, at each change | The same two; on the way back also signal and `Gate` [160511214665](https://github.com/wimdotgg/groundwork-drill/runs/160511214665), started by the dismissal (`pull_request_review`), not by the base change |
| Merge state before, away, back | `BLOCKED`, `UNSTABLE`, `BLOCKED` | `CLEAN`, `UNSTABLE`, `BLOCKED` |

Rehearsal without an approval, [#58](https://github.com/wimdotgg/groundwork-drill/pull/58), 2026-12-25, 21:34Z to 21:37Z: base `main` -> `probe/380-base` -> `main` left the head at `f2593b1b`. All 16 check runs kept their IDs. Only `PR metadata` and `pr-size` ran again, twice, because their workflow lists the `edited` event. By default a `pull_request` workflow runs only on `opened`, `synchronize` and `reopened`: https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request. So a check from before a base change stays on the same head and looks current. #388 AC1 already lists `edited` for the real signal, and #385 AC7 refuses older runs.

## Readings without an approval

The base change without a workflow edit ([#57](https://github.com/wimdotgg/groundwork-drill/pull/57)) ran without a living approval, because the hidden edit had taken the last one. That was the decided order once [#55](https://github.com/wimdotgg/groundwork-drill/pull/55) had lost its approval. Unproven: whether an approval on a PR without a workflow edit would survive. GitHub's reason on [#55](https://github.com/wimdotgg/groundwork-drill/pull/55) names the base change, not the content, so there is no sign that it would.

Also unproven: all of this with stale dismissal off, and a hidden edit of another kind. One edit was tested.

## What the results decide

| Result | Meaning for Gate | Merged rule at `a1331032` |
|---|---|---|
| A clean update from `main`, pushed, by **Update branch** or by a sync PR, keeps the approval | A clean base-only update may preserve the owner's approval, when Gate has recomputed that the update is clean | `approvals.mjs`: `CLEAN_BASE_UPDATE_KEEPS_EVIDENCE = false`, stricter than needed. `review.mjs`: `true` for the second agent, after a recomputed clean update |
| GitHub moves `commit_id` to each clean head | `commit_id` on the head does not show which commit the owner saw. The approved head is the newest `after` in the branch activity at or before `submitted_at`: `be983193` in every reading. `submitted_at` never changed | Compared in #390 |
| A hidden edit voids the approval | GitHub noticed the changed content of the merge. A living approval is a good sign, but only with stale dismissal on, so Gate still recomputes each merge | Compared in #390 |
| A base change to `main` voids the approval; old checks, `Gate` included, stay on the head | Fresh checks and review after every base change | `BASE_CHANGE_KEEPS_EVIDENCE = false` in `approvals.mjs`, `checks.mjs` and `review.mjs`: agrees |

The activity entry has type `push` for a pushed merge and `pr_merge` for a sync PR; both count.

The second agent's review is a comment review, and it stays on the old commit after a clean update. Decided on 2026-12-25 by the coordinating session: it survives a clean update that Gate has recomputed itself (#387 AC2).

A review's `commit_id` alone does not prove which head the reviewer saw: GitHub moved it on [#115](https://github.com/wimdotgg/groundwork/pull/115). Gate has to accept a moved one after a clean update, and must not read it as a fresh review.

The Gate rules merged on 2026-12-26 before these probes ran, with the fallback in place. The results are in this record before #388 is claimed; #390 AC7 compares them with `approvals.mjs`, `checks.mjs` and `review.mjs`, and a difference gets a repair task.

## A19: same-named ruleset import

Not answered here. Moved to #396 on 2026-12-25 by the coordinating session: the owner imports the rulesets in that sitting anyway.

## Record fields

| Field | Record |
|---|---|
| Actors | Owner: three approvals. Agent App through `token.mjs exec`: everything else |
| Repository | `wimdotgg/groundwork-drill`, public, GitHub Free |
| Base and workflow SHAs | Drill `main` `86e7b1e1` before the visit, then `66079c95` ([#53](https://github.com/wimdotgg/groundwork-drill/pull/53)), `46783d9d` ([#66](https://github.com/wimdotgg/groundwork-drill/pull/66)), `24701b9e` ([#71](https://github.com/wimdotgg/groundwork-drill/pull/71)); signal and judge as in the event-path record |
| Non-secret App IDs | GitHub Actions 15368 |
| Run and PR URLs | https://github.com/wimdotgg/groundwork-drill/pull/55, https://github.com/wimdotgg/groundwork-drill/pull/57, https://github.com/wimdotgg/groundwork-drill/pull/58, https://github.com/wimdotgg/groundwork-drill/pull/68, https://github.com/wimdotgg/groundwork-drill/pull/69, https://github.com/wimdotgg/groundwork-drill/pull/74, https://github.com/wimdotgg/groundwork/pull/115, https://github.com/wimdotgg/groundwork/pull/282. Signal runs: [51916439198](https://github.com/wimdotgg/groundwork-drill/actions/runs/51916439198) (update), [51917513270](https://github.com/wimdotgg/groundwork-drill/actions/runs/51917513270) (sync), [51915704192](https://github.com/wimdotgg/groundwork-drill/actions/runs/51915704192) (dismissal), [51918155064](https://github.com/wimdotgg/groundwork-drill/actions/runs/51918155064) and [51918154504](https://github.com/wimdotgg/groundwork-drill/actions/runs/51918154504) (hidden edit) |
| Fallback | Base change: fresh checks, approval and review, as merged. Clean update: not needed; the merged rule is stricter until #390 decides |
| Cleanup state | [#55](https://github.com/wimdotgg/groundwork-drill/pull/55), [#57](https://github.com/wimdotgg/groundwork-drill/pull/57), [#58](https://github.com/wimdotgg/groundwork-drill/pull/58), [#68](https://github.com/wimdotgg/groundwork-drill/pull/68) and [#69](https://github.com/wimdotgg/groundwork-drill/pull/69) closed unmerged; [#74](https://github.com/wimdotgg/groundwork-drill/pull/74) merged into a probe branch only. Nothing is left open |
