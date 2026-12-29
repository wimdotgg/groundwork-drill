# Stage 5 probes: A8 sweep, A10 keeper release

**Status:** done, 2026-12-27 to 28. A8 and A10 passed; one refusal in 10.5 came without its reason. Record of [#401](https://github.com/wimdotgg/groundwork/issues/401). A15 and A18 belong to the same task and have [their own record](stage-6.md). Times are UTC.

Repository: `wimdotgg/groundwork-drill` (public, GitHub Free). `groundwork` has the environment `main` since visit 1, for the branch `main` only; nothing uses it before #426. Keeper: the release App `wimdotgg-release`, App ID 5796650. No test App. Starts after #396: Gate alone decides in the drill, posted by GitHub Actions (15368) until visit 1. The owner has three visits: two at a computer, one approval from the phone.

## Before the sitting: the PR of #401

After the claim. The PR text holds these and nothing private:

- **Summary:** a link to the merged #396 PR and its record; the state of the drill it left (commit, ruleset IDs).
- **Owner steps of this sitting:** the headings of the owner's page, with the real links.
- **`plan-lint`:** the passing output of the first command below.
- **Two log entries:** A8 and A10 for #408, A15 and A18 for #427, each with date, results, fallbacks and links. This PR does not change `docs/overhaul/log.md`.

```sh
W node scripts/agent/plan-lint.mjs 334 --json                              # AC1, AC7
W gh pr view PR --json baseRefName --jq .baseRefName                       # AC5: epic/334
git ls-remote --heads origin epic/342 sync/342                             # AC5: no output
git diff --check && node --test "scripts/**/*.test.mjs"                    # AC4, AC11
```

The commands of AC5 run again right before the PR is marked ready. #401 keeps `needs-decision` until every row below has a result or a fallback.

## Rules of the run

- `W` stands for `node scripts/agent/token.mjs exec --`, `D` for `wimdotgg/groundwork-drill`, `SHA` for the full current head of the PR.
- Letters stand for drill numbers, filled in at the start. `S`, `F0` to `F7` are standalone tasks, `X` and `Y` Epics, `R1` and `R2` the release PRs. Issue and PR: `F4` 107, 111; `S` 108, 112; `F0` 127, 136; `F1` 128, 137; `F2` 129, 138; `F3` 130, 139; `F5` 132, 141; `F6` 133, 140; `F7` 134, 142; `R1` 143. `X` is Epic 109 with child 113 (PR 122), plan PR 115 and landing 121, `Y` Epic 110 with child 114 (PR 123), plan PR 116 and landing 124.
- **Probe PRs start from fresh commits made after S.** The stand-in (15368) may have left an unfinished `Gate` on an older head; GitHub then blocks that PR for ever, and the keeper cannot close a check of another App. F0 to F3, F5 to F7, R1 and R2 are new after S; F4 merges before S; X and Y get their fresh head from the sync of 8.12 and 8.14. Before every merge read the head: no check run with a `status` other than `completed`. One found: a new commit, never a repeated merge. After a revert of S the same holds the other way round.
- One write to `main` at a time. The next step starts when the read-back of the last one is saved.
- **15 minutes before an approval, no push to that PR.** Gate counts every head of the last 15 minutes as seen by the owner (`scripts/lib/approval-view.mjs`) and refuses the approval when one of them is not a clean update. This applies to X and Y before visit 2 and to R2 before visit 3: R2 reuses the branch name of R1, so the heads of R1 are in its activity.
- A refusal is a result: save status, message and time, then take the fallback. Never repeat a refused write in another form, apart from the control runs named below.
- The second-agent review of S, F1 to F5, X and Y comes from a session with another id.

Stop at once when an owner identity appears in agent hands, a secret value appears in a log, a write lands outside the drill, or a PR merges with a red, missing or foreign Gate.

### Reading (before and after every step, saved with its time)

```sh
W gh pr view PR --repo $D --json headRefOid,baseRefName,baseRefOid,mergeStateStatus,mergeable,reviews,statusCheckRollup,mergedAt,mergedBy,autoMergeRequest
W gh api repos/$D/pulls/PR/reviews --jq '.[]|{id,state,commit_id,submitted_at,user:.user.login}'
W gh api "repos/$D/commits/SHA/check-runs?per_page=100" --jq '.check_runs[]|{id,name,app:.app.id,status,conclusion,started_at}'
```

### Keeper write

```sh
W gh workflow run probe-keeper.yml --repo $D -f action=update -f pr=PR -f head_sha=SHA
W gh workflow run probe-keeper.yml --repo $D -f action=merge -f pr=PR -f head_sha=SHA
W gh run list --repo $D --workflow probe-keeper.yml --limit 1 --json databaseId,url,status,conclusion
W gh run watch RUN --repo $D --interval 30 --exit-status
W gh run view RUN --repo $D --log
```

The run makes one write and prints its status, the PR, the commit, its parents and its full message. A red run is the expected form of a refusal.

## Preparation, no owner

1. **F4 first**, because the patch release needs a `fix` on `main` before the keeper posts Gate: one unprotected docs file, second-agent review, `W gh pr merge PR --repo $D --auto --squash` through the queue that #396 left. No owner. Note the commit of `main` before it: `BEFORE`.
2. **Setup change S.** It starts from the drill's `main` as #396 leaves it: refreshed from `epic/334`, mode `active`, with the drill's stand-in edits; every practice PR closed, one ruleset per name, nothing armed. Read the record of #396 first, then rebuild S on that commit.
   - Taken back, exactly as the `epic/334` commit has them from which the drill was last refreshed, because newer tests ask for newer scripts: `config.json` (`apps.release`), `rulesets/main.json`, `rulesets/epic-branches.json`, the values these change in the tests, and in `gate.yml`, `gate-sweep.yml` and `gate-sweep-pr.yml` everything but the two lines below. So the keeper posts from the environment `main`, and the sweep also runs hourly.
   - Not changed: `release-please.yml`. Its release job stays skipped until `GROUNDWORK_READY` is set in visit 3; until then `probe-release.yml` opens and publishes the releases, by dispatch and from the environment `main`. So a merge cannot change R1 or tag anything on its own.
   - Different from `epic/334`, so that the owner sets two variables less: `GATE_MODE: active` stays in the drill's own copy, as #396 left it, and `client-id: Iv23liaJleQs0W1ikljd` stands in the files. The client ID is public. The key stays a secret of the environment. `GATE_MODE` and `KEEPER_APP_CLIENT_ID` are first used in `groundwork` (#426, #389).
   - Kept: `signal.yml`, `docs/drill-396/` and everything else of the drill.
   - Added: `probe-keeper.yml`, `probe-release.yml`, `probe-keeper-reads.yml`, `.github/probes/keeper-reads.mjs`, and `"bootstrap-sha": "BEFORE"` in `release-please-config.json`. The drill has version 0.11.1 but no tag, so without it the notes would hold the whole history.
   - Size: 378 lines in 16 files in the rehearsal on 991156d, so no size exception. If the rebuild passes 400 lines, take `probe-keeper-reads.yml` and its script out into a second setup PR; that is one more approval.
   - Before the PR opens, on its exact tree: the full test suite, `sh scripts/verify`, actionlint, zizmor and the size and integrity rules. Gate requires those jobs in the drill.
3. Create the issues, at most 5 a minute: `W gh issue create --repo $D --title TITLE --body-file FILE`, then `W gh issue edit N --repo $D --type TYPE`, plus `--add-label size:S` for a standalone task or `--parent E` for X1 and Y1.
4. Open the PR of S (`issue/S`, base `main`). For X and Y each, with E the Epic, C its child:
   ```sh
   git -C "$DRILL" fetch origin && git -C "$DRILL" switch -c epic/E origin/main && W git -C "$DRILL" push origin epic/E
   git -C "$DRILL" switch -c plan/E                       # add only docs/plans/E.md, commit
   W git -C "$DRILL" push origin plan/E
   W gh pr create --repo $D --base epic/E --head plan/E --title "docs(probes): plan Epic E" --body-file FILE
   ```
5. Post the second-agent review of S. All checks of `checks.required` are green on its head. Require: S has only the owner's approval missing, both plan PRs the same.
6. Put six files into `Downloads\groundwork-visit` on the owner's computer: the four of the visit (`1-main.json`, `2-epic-branches.json`, `3-release-tag-creation.json`, `4-release-tag-immutability.json`) and in its folder `back` the two that #396 left live, taken from the drill's `main` before S and compared with the live rules. Post the owner's page once on #401, with the real links.

**Parts A and B were done by an agent in the owner's signed-in browser session on 2026-12-27, on the owner's order for these two parts only (ADR-125).** The owner confirmed access themselves. **Part C was done together (ADR-126):** the agent made the key, opened the pages, typed the names and deleted the file; the owner opened the file, pasted the key and pressed **Add secret** three times. The agent never saw the key. The App has two keys since; the older one releases `groundwork`. **Part D was done by an agent in the owner's session, on the owner's "A" to exactly these three heads (ADR-128):** S 6522914174, X 6522917555, Y 6522918608, 18:05 to 18:06Z. So these approvals prove that Gate accepts the owner's account, not that the owner looked at the page. **Visit 2 was done by an agent in the owner's session, on the owner's "A" to exactly these steps (ADR-133), 20:41 to 20:48Z;** the owner confirmed access. Approvals: F1 6523656116, F5 6523658539, X 6523660490, Y 6523662903, R1 6523665250. **Visit 3 was done by an agent in the owner's session, on the owner's "A" to exactly these two steps (ADR-146), 2026-12-28, 11:39Z:** the variable `GROUNDWORK_READY` = `true` in the drill, seen on the page, and the approval of R2 at 9cc7d78a. Every later step with the owner's login needs the owner's login: before each part the coordinating session asks whether an agent does exactly the named steps in the signed-in browser or the owner is walked through them (D-155).

**Owner, visit 1:** parts A to D of the page: grants, installation; the environments `main` and `release` here and `main` in `groundwork`; the key in all three; approval of S and of both plans. After part B read 0.2 at once and answer "B is right", or name the difference; the key is made only then. S and the two plans merge only when A to D are done and 0.1 and 0.2 are right.

   **Seen in this step, 2026-12-27:** plan Y (116, head 0b0cd062) stayed `BLOCKED` from 18:09 to 18:24Z with `Gate (epic)` passed, the owner's approval and nothing unfinished; plan X merged in the same state. A rerun of Gate, close and reopen, and arming changed nothing. New head 35dc09f0, same text, approved again by an agent on the owner's "A" (ADR-129, 6523084145, 18:41:32Z): Gate passed 18:42:44Z, merged on the first try 18:44:24Z. **Cause:** a check made with the workflow token cannot choose its suite; GitHub puts it into the run of another workflow, and "if the check run is attached to an older workflow run, and the same workflow has a newer run on the commit, the check run doesn't count toward the requirement", although it still reads green ([GitHub: troubleshooting required status checks](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks), read 2026-12-27). On every head read, the check sat in the oldest Actions suite. After that workflow ran again for the same event, here through a title edit at 17:50Z, GitHub no longer counted the check; a new commit freed the PR. No other way out was found. So while the stand-in posts, and for every `foreign-gate`: no label, title edit or reopen on a practice PR. The release App has a suite of its own; 8.17 proves it.
7. While GitHub Actions still posts `Gate (epic)`, for X and then Y: merge the plan, build the child from the new Epic branch, open the draft landing, merge the child.
   ```sh
   W gh pr merge PLAN_PR --repo $D --squash --match-head-commit SHA
   git -C "$DRILL" fetch origin && git -C "$DRILL" switch -c issue/C origin/epic/E      # add the child's one file, commit
   W git -C "$DRILL" push origin issue/C
   W gh pr create --repo $D --base main --head epic/E --draft --title TITLE --body-file FILE
   W gh pr create --repo $D --base epic/E --head issue/C --title TITLE --body-file FILE
   W gh pr merge CHILD_PR --repo $D --squash --match-head-commit SHA && W gh issue close C --repo $D --reason completed
   ```
   Then S, only after the drill run of #399 is recorded in its PR (D-150): `W gh pr merge PR --repo $D --auto --squash`. Require both children closed before S merges: afterwards nothing merges anywhere until visit 2.
8. After S is on `main`, branch the others from it and open their PRs, one push each:

| PR | Change | Owner | Use |
|---|---|---|---|
| F0 | one docs file, no second-agent review | no | foreign Gate does not count |
| F1 | one comment in `.github/pull_request_template.md` | yes | standalone, protected, unarmed, behind |
| F2 | one line in `docs/probe-401-line.md` | no | standalone, armed, current; moves `main` |
| F3 | one docs file | no | standalone, armed, behind by a workflow change |
| F5 | the setup-node bump of Dependabot's drill PR #1, in `issue-format.yml` only | yes | dependency-shaped, changes a workflow |
| F6 | deletes `gate-signal.yml` and `ci.yml`, because Gate starts after either; never merged | no | missing signal |
| F7 | another first line in `docs/probe-401-line.md`; never merged | no | conflict |

Dependabot's own PR is not touched. F5 has its shape and its files; the bot as author stays for #405 and #408.

9. Landings X and Y: `W gh pr ready PR --repo $D`, second-agent review, no push from then on.
10. Steps 0.3, 10.1 and 8.15. Visit 2 can start when these three are right and X and Y are 15 minutes without a push.

**Owner, visit 2:** renames the two old rulesets, imports four files, approves F1, F5, X, Y and R1, and deletes the two old rulesets. After "imported" read 0.4 at once and answer "the new rules are right", or name the difference; only then the old ones go. No merge and no arming before "visit 2 done". Order afterwards, each step when its predecessor is saved: 0.4, 0.5, 8.1, 8.17, 8.16, 8.18, 8.2, 10.3 to 10.6, 8.3 to 8.14, 10.7. **Owner, visit 3:** `GROUNDWORK_READY`, then the approval of R2. Then the merge in 10.7, and 10.8.

## AC6: grants, environment, Gate from the keeper

| Step | Command or page | Expected | Observed |
|---|---|---|---|
| 0.1 | `W gh api apps/wimdotgg-release --jq '{id,permissions}'` | `checks: write`, `actions: read`, and the old four: contents, issues, pull requests write, metadata read | As expected, 2026-12-27 after 16:20Z. Installation 182852604: update accepted, all repositories |
| 0.2 | `W gh api repos/$D/environments --jq '.environments[]\|{name,deployment_branch_policy,rules:[.protection_rules[].type]}'` and `W gh api repos/$D/environments/NAME/deployment-branch-policies` for both. The same two reads on `wimdotgg/groundwork` | Drill: `main` and `release`. `groundwork`: `admin`, `main`, `release`, and nothing new but `main`. Each new one has a custom policy and exactly one entry, `main`, type `branch`. The names of secrets and variables come from the owner's message; the agent cannot read them. A key missing in the drill shows in 0.3 and 10.8, one missing in `groundwork` only in the first shadow sweep (#389). Checked **before** S merges: a job that names a missing environment creates it without protection | As expected, 2026-12-27: drill `main` 32310627952, `release` 32310849456; `groundwork` `main` 32310914723. Variables and the absence of secrets were read on the pages only. Secrets, read on the pages after part C, each once: drill `main` `KEEPER_APP_KEY`, drill `release` `RELEASE_APP_KEY`, `groundwork` `main` `KEEPER_APP_KEY` |
| 0.3 | The first Gate on F0 to F7 | `Gate` with App 5796650. This proves the grant, its acceptance, the installation and the key together | As expected: S merged as c678179d 19:16:09Z; first `Gate` of App 5796650 at 19:19:00Z on [F0](https://github.com/wimdotgg/groundwork-drill/pull/136), then on every practice PR |
| 0.4 | **Owner, visit 2:** four imports | `W gh api repos/$D/rulesets/ID` for each. After "imported": the four new ones equal their files, `main-old` and `epic-branches-old` still active. After the deletion: these four and no other. `Gate` and `Gate (epic)` from 5796650, no `merge_queue`, strict on, the rest as before; both tag rulesets active | As expected, 20:48:41Z: `main` 30653299, `epic-branches` 30653362, `release-tag-creation` 30653390, `release-tag-immutability` 30653400, no other; every field of the files is live. Bypass lists, seen on the import forms only: organization admin for pull requests only; empty; wimdotgg-release "Always allow"; empty. So GitHub takes an import that names an App without `statuses:write` |
| 0.5 | F0: `W gh workflow run probe-keeper.yml --repo $D -f action=foreign-gate -f head_sha=SHA`, then a keeper merge | Two `Gate` runs, a failing one from 5796650 and a passing one from 15368. The PR stays `BLOCKED`, the merge gets HTTP 405 | As expected: [forged pass](https://github.com/wimdotgg/groundwork-drill/actions/runs/52169461383) of App 15368, then the [keeper merge](https://github.com/wimdotgg/groundwork-drill/actions/runs/52169532081): 405, "Required status check "Gate" is failing" |

GitHub's page on rulesets says that an App can be picked as the source of a check when it is installed with `statuses:write`, posted recently and is tied to a check in the ruleset. The keeper has no Commit statuses grant and none is asked. An imported file names the App by number and does not use that picker; 0.4 shows whether GitHub accepts it.

**0.3 fails** (no Gate from the keeper): no import. Read the refusal in the `gate` run. Repair a missing owner step once. Otherwise open a PR that reverts S, get its approval, and post `foreign-gate` on its head and on its merge-group commit: the old rule still takes Gate from GitHub Actions. A8 and A10 take their fallbacks.

**The owner writes "back":** open the PR that reverts S and get its approval. Before visit 2 the old rules ask GitHub Actions for Gate: post `foreign-gate` as in "0.3 fails". After visit 2 the keeper still judges the revert, so merge it under the new rules first, and only then the owner imports the files in `back`; send the links of the two rulesets to replace. At the end read the list: one `main`, one `epic-branches`, and nothing named `-old` or `-new`. Nothing but the owner's hand deletes a renamed ruleset here: `apply-settings` never runs on the drill.

**Names:** GitHub refuses an import over an existing name ("Name must be unique", A19, #396, 2026-12-27) and creates nothing. So every import in this file, later ones too, goes one way: rename the live ruleset (it stays active), import, read back, look at the old one, delete it. While both apply, nothing merges, because `Gate` is asked from two Apps. **"back" in the middle of visit 2:** read the list and name each one with its link: the owner deletes every new ruleset, then gives the old ones their names again. Then S is reverted as in "0.3 fails". If one old ruleset is already deleted, the owner deletes the other one too, and the way back is the one after visit 2.

**0.4 fails,** by the rules that are live then. GitHub refused the import for another reason than the name: the owner does "back" in the middle of visit 2 as above (every new ruleset already imported is deleted, then the old names come back), then revert S as in "0.3 fails". GitHub took it, but after the deletion a green Gate of the keeper does not count: nothing can merge under the new rules, so the owner first imports the two files in `back`, and then S is reverted as in "0.3 fails". The exact refusal goes here and to #389. Next candidate for the owner: Commit statuses, read and write, on the App. Never require `Gate` without an App: any workflow could post it.

## A8

After visit 2. The agent approved F1, F5, X, Y and R1 in the owner's signed-in session, as recorded above; none of them needs a later approval.

| Step | Action | Expected | Observed |
|---|---|---|---|
| 8.1 | F6: `W gh workflow run gate-sweep.yml --repo $D` | The sweep posts a failing `Gate` from 5796650 that names the missing signal | As expected: [sweep](https://github.com/wimdotgg/groundwork-drill/actions/runs/52169654422) of 20:50:52Z posted this [refusal](https://github.com/wimdotgg/groundwork-drill/runs/161321916409) on F6 and nothing else. **Hourly start:** three runs by schedule in the 17 planned hours to 2026-12-28T11:30Z, [22:57Z](https://github.com/wimdotgg/groundwork-drill/actions/runs/52184563800), 02:51Z and 11:30Z, all green, none with a new result to post. So nothing may depend on an hourly sweep |
| 8.2 | F2: `W gh pr merge PR --repo $D --auto --squash` | Armed, current: merges without a queue once Gate is green; `main` moves without a workflow change | As expected: merged 20:55:40Z as e6c10365, no queue |
| 8.3 | F7: keeper update | Refused as a conflict (HTTP 422); the run names the PR; the head is unchanged | As expected: [422](https://github.com/wimdotgg/groundwork-drill/actions/runs/52171087108), "merge conflict between base and head"; head 0c424654 unchanged |
| 8.4 | F1, now behind: keeper merge **before** the update | Refused, HTTP 405: strict updates hold | As expected: [405](https://github.com/wimdotgg/groundwork-drill/actions/runs/52171190857), "Required status check "Gate" is expected" |
| 8.5 | F1: keeper update | HTTP 202; the new head has the old head and `main` as parents, author `wimdotgg-release[bot]` | As expected: [202](https://github.com/wimdotgg/groundwork-drill/actions/runs/52171308283), head 18a194fe, parents f3d53b95 and 0f04e942 |
| 8.6 | F1: read reviews and Gate on the new head (**question 4**, and 3) | Review still `APPROVED`; new checks started by the keeper's push; Gate from 5796650 passes with the old approval and the old second-agent review | As expected: [pass](https://github.com/wimdotgg/groundwork-drill/runs/161327787499) 21:07:15Z after an earlier "waiting" one, approval on 18a194fe. **Question 4: yes, it survives** |
| 8.7 | F1: keeper merge, no session armed it | HTTP 200, merged by `wimdotgg-release[bot]`. Message (**question 2**): title, then nothing or only `Co-authored-by` lines | As expected: [200](https://github.com/wimdotgg/groundwork-drill/actions/runs/52171672234), 2b003c59. **Question 2: the message stays empty,** without `Co-authored-by` lines |
| 8.8 | F5, behind, changes a workflow: keeper update (**question 1a**) | Open | [202](https://github.com/wimdotgg/groundwork-drill/actions/runs/52171802668), head 61766f66: allowed |
| 8.9 | F5: keeper merge after a green Gate (**1b**) | Open | Merged by the keeper 21:12:39Z as 3103bcaf: allowed |
| 8.10 | F3: arm it, then keeper update. `main` now brings a workflow change into a branch that has none (**1c**) | Open. After the update and Gate, auto-merge merges it: armed, behind | [202](https://github.com/wimdotgg/groundwork-drill/actions/runs/52172358580), head 842c557c: allowed. Merged by itself 21:15:27Z as d2319a9c. **Question 1: no, Workflows write is not needed** |
| 8.11 | Landing X: keeper update on the landing PR | Refused: `epic-branches` takes changes through a PR only. If GitHub accepts it, record it as a finding for #404, #598 and #590 | As expected: [422](https://github.com/wimdotgg/groundwork-drill/actions/runs/52172471634), "Changes must be made through a pull request"; epic/109 unchanged |
| 8.12 | Sync X, commands below; keeper merge of the sync PR with `-f method=merge` | A merge commit on `epic/X`; the landing is current; the approval of visit 2 is still `APPROVED`, and Gate passes with it and with the old second-agent review (#588). The sync starts at the current `epic/X`; one made from an older head ends the approval | As expected: sync PR 144, [merge commit](https://github.com/wimdotgg/groundwork-drill/actions/runs/52172954240) f415a7e3; approval on it, [Gate](https://github.com/wimdotgg/groundwork-drill/runs/161332782934) passes with it and with the review of 930d0f20 |
| 8.13 | Landing X: `W gh pr merge PR --repo $D --auto --squash --subject "TITLE (#PR)" --body ""` | Armed: merges alone, one squash commit | As expected: 7a073f2c, one commit, empty body |
| 8.14 | Landing Y: sync as 8.12, green Gate, keeper merge with `-f message="TEXT"`, the text under Release notes | Unarmed Epic, no new approval: HTTP 200, one squash commit, body is the Release notes | As expected: sync PR 145, then [200](https://github.com/wimdotgg/groundwork-drill/actions/runs/52174367813), 2b8ad46f, one commit, the Release notes as body, no new approval |

Sync of E, X or Y:

```sh
git -C "$DRILL" fetch origin && git -C "$DRILL" switch -c sync/E origin/epic/E
git -C "$DRILL" merge --no-ff --no-edit origin/main
W git -C "$DRILL" push origin sync/E
W gh pr create --repo $D --base epic/E --head sync/E --title "chore(probes): sync Epic E" --body-file FILE
```

**Control for 8.8 to 8.10.** When the keeper is refused with a message about workflows, the agent App sends the same request once: `W gh pr update-branch PR --repo $D`, or `W gh pr merge PR --repo $D --squash --match-head-commit SHA`. That App has Workflows write, so a success shows that this grant alone is missing. No grant is added to the keeper.

**Release PR by the real App:** R1 (10.1) is written by `wimdotgg-release`, not a copy of its shape. #396 replays the release PR from fixtures, because the drill has no App key before this sitting, so this is the first live proof. Nobody posts a second-agent review on R1 or R2.

| Step | Action | Expected | Observed |
|---|---|---|---|
| 8.15 | R1 before visit 2: read `author` and Gate | Author `wimdotgg-release[bot]`. Gate from 5796650 fails and names only the missing owner approval, not a second-agent review. The refused merge is tried on R2 (10.7), when the new rules are live | As expected on head cd3f00e5, 19:28:02Z: author `app/wimdotgg-release`; refused for the owner's approval of `version.txt`, the manifest and the release PR, for nothing else |
| 8.16 | R1 after visit 2, the same head, still without a second-agent review | Gate passes. Link both verdicts. 8.2 then moves `main`, so R1 is behind: 10.3 | As expected on cd3f00e5: [refused](https://github.com/wimdotgg/groundwork-drill/runs/161289941400) 19:28:50Z, [passed](https://github.com/wimdotgg/groundwork-drill/runs/161320461501) 20:48:12Z |
| 8.17 | After visit 2, no owner step: a throwaway task below Epic 109 and a PR with one new file under `docs/` into `epic/109`; the PR never merges. A separate session made both before S, #131 and [#135](https://github.com/wimdotgg/groundwork-drill/pull/135), for the opposite test with the stand-in on 2026-12-27, six steps, all as predicted: a title edit that ran the workflow holding Gate's check again [blocked](https://github.com/wimdotgg/groundwork-drill/actions/runs/52156077457) the PR beside a green pass (19:00Z), close and reopen left it [blocked](https://github.com/wimdotgg/groundwork-drill/actions/runs/52156540793), a new commit [freed](https://github.com/wimdotgg/groundwork-drill/actions/runs/52157132105) it, and the same title edit did [no harm](https://github.com/wimdotgg/groundwork-drill/actions/runs/52157542678) when another workflow held the check. If they are missing, make them now. First read that both rulesets ask for Gate from App 5796650 alone, that `epic/109` has not moved and that no thread is open. Five actions; each time wait for a new `Gate (epic)`, read `mergeStateStatus`, and again 2 minutes later: new commit; comment review; a title that Gate refuses; the right title again; close and reopen | Gate: pass, pass, refusal for the title, pass, pass. State: free, free, `BLOCKED`, free, free. Free is `CLEAN` or `UNSTABLE` (`PR metadata` is red without `accepted` and not required). In all five every `Gate (epic)` is in the one suite of App 5796650. Its task hangs below Epic 109 for as long as the step runs, and Gate refuses landing X meanwhile; before 8.12 close the PR, take the task out (`W gh issue edit N --repo $D --remove-parent`) and close it as not planned. Every result as planned: each new result of the App counts | As planned, 5 of 5, 20:51 to 21:11Z, head 3c3f461e, suite 141056939596: [pass](https://github.com/wimdotgg/groundwork-drill/runs/161321841087), [pass](https://github.com/wimdotgg/groundwork-drill/runs/161323288312), [refusal](https://github.com/wimdotgg/groundwork-drill/runs/161324666788), [pass](https://github.com/wimdotgg/groundwork-drill/runs/161326321003), [pass](https://github.com/wimdotgg/groundwork-drill/runs/161328133615); states read twice each. #135 and #131 closed |
| 8.18 | Before 8.2, F2 with its `Gate` passed: edit its title once, wait for the new `Gate`, read `mergeStateStatus`, and again 2 minutes later | Free: the same for `Gate` on `main`, which 8.17 does not see. Neither step shows a merge queue with results of the App | As planned: title edited 20:51:36Z, `gate-signal` ran again, [pass](https://github.com/wimdotgg/groundwork-drill/runs/161322226647) in the same suite, `CLEAN` at 20:53:15 and 20:55:02Z |

**When 8.17 or 8.18 differs from the plan.** Free after the refused title: GitHub did not count the newer result, and #389 must not switch. `BLOCKED` beside a pass: read rules, base, threads and the source of the required check, then push one empty commit. Free after it, and nothing else differed: the App's result was not counted, and #389 must not switch. Still `BLOCKED`, no `Gate` after 10 minutes, an unfinished one, a repeat that did not start, a wrong App, suite or verdict, or readings that still differ at a third look: **unclear**. That counts neither for nor against the App; find the reason and repeat the step on a new head. #389 switches only when both steps ended as planned; whether A8 passes does not depend on them.

**Pass:** 8.1, 8.3, 8.5 to 8.7, 8.13 to 8.16, 10.3 and the refused merge of 10.7 as expected. The dispatch by the agent stands in for the schedule: nobody arms or merges F1, and the owner may approve from a phone with no session open.

**Fallback:** the sweep only reports, `main` keeps its merge queue, strict updates stay off; #404, #598 and #590 carry it. If only 8.8 to 8.10 are refused, A8 passes, Workflows write becomes the owner's choice at #389, and the sweep skips PRs whose own change or whose update holds a file under `.github/workflows/`, and says so.

**If 8.12 shows that Gate drops the evidence after all:** record it as a finding for #588 and #404; it does not fail A8. Keep the finished sync. For each landing: a session with another id reviews the synced head, nobody pushes for 15 minutes, then the owner approves again. X and Y have to be synced one after the other, so that is one more approval each, in two short visits before visit 3.

## A10

| Step | Action | Expected | Observed |
|---|---|---|---|
| 10.1 | Before visit 2, with S on `main`: `W gh workflow run probe-release.yml --repo $D` | One PR by `wimdotgg-release[bot]`, `chore(main): release 0.11.2`; notes hold only F4; `version.txt`, manifest and `CHANGELOG.md` agree; its checks started. Not dispatched again before 10.4: another run could change the head | As expected: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52159471613), [#143](https://github.com/wimdotgg/groundwork-drill/pull/143) at 19:26:00Z, head cd3f00e5, by `wimdotgg-release[bot]`; the notes hold only #111 |
| 10.2 | Steps 8.15 and 8.16 | Refused without the owner, passes with the owner alone, on one head | As expected: 8.15 and 8.16 |
| 10.3 | R1 after 8.2, approved, Gate green and behind: read `mergeStateStatus` and `headRefOid` together, again while it says `UNKNOWN`, up to 5 times. Then keeper update, Gate, keeper merge | `BEHIND`. **`BLOCKED` goes to #406**: its release lane updates only on `BEHIND` and would wait for ever. Approval kept, HTTP 200, merged by the keeper | As expected: `UNKNOWN` once, then `BEHIND`. [Update](https://github.com/wimdotgg/groundwork-drill/actions/runs/52170328438) to 794fc743, approval on it, [merge](https://github.com/wimdotgg/groundwork-drill/actions/runs/52170595031) 200, 0f04e942, by `wimdotgg-release[bot]` |
| 10.4 | `probe-release.yml` again | Release and tag `v0.11.2` on the merge commit of R1, both by `wimdotgg-release[bot]`. The range holds the workflow changes of S, so this also shows whether a release needs Workflows write | As expected: [run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52170704761), 21:00:25Z, tag on 0f04e942. No Workflows write needed |
| 10.5 | `W gh workflow run probe-keeper.yml --repo $D -f action=foreign-tag`, then `-f action=change-tag -f tag=v0.11.2` | GitHub Actions cannot create `v0.0.0-probe`; the keeper can neither move nor delete `v0.11.2`. A run is green only when each answer is HTTP 422 and names a rule violation, and it stops at the first other answer. `before` and `after` are the same SHA | Move and delete: [422](https://github.com/wimdotgg/groundwork-drill/actions/runs/52170950313), "Cannot update this protected ref" and "Cannot delete this tag", before = after = 0f04e942. The forged tag: [422](https://github.com/wimdotgg/groundwork-drill/actions/runs/52170879085) and no tag, but GitHub says only "Reference update failed", so the strict run is red. Recorded as refused, reason not named |
| 10.6 | `W gh run list --repo $D --event release --limit 5`, `--event push`, `--event pull_request` | A `deploy` run for the release, skipped because `DEPLOY_ENABLED` is not set; `ci` on the push to `main`; `release-please` on the closed PR | As expected for v0.11.2: [deploy](https://github.com/wimdotgg/groundwork-drill/actions/runs/52170750060) skipped, [ci](https://github.com/wimdotgg/groundwork-drill/actions/runs/52170626939) on the push green, [release-please](https://github.com/wimdotgg/groundwork-drill/actions/runs/52170626943) on the closed PR |
| 10.7 | After 8.14: `probe-release.yml` | R2, `chore(main): release 0.12.0`, notes hold only landing Y. No second-agent review. **Before the approval** a keeper merge gets HTTP 405, and Gate names only the owner. After 15 minutes visit 3, then the keeper merge: HTTP 200 | [Run](https://github.com/wimdotgg/groundwork-drill/actions/runs/52174476377) opened R2 [#146](https://github.com/wimdotgg/groundwork-drill/pull/146) at 21:31:27Z, head 9cc7d78a, version 0.12.0, notes only #124, no second-agent review. [Pre-approval merge](https://github.com/wimdotgg/groundwork-drill/actions/runs/52174613986): HTTP 405; [Gate](https://github.com/wimdotgg/groundwork-drill/runs/161338026994) names only the three owner approvals. Then the approval 6529841517 on that head (2026-12-28T11:39:23Z), [Gate](https://github.com/wimdotgg/groundwork-drill/runs/161702134518) 11:40:27Z, [keeper merge](https://github.com/wimdotgg/groundwork-drill/actions/runs/52287498523): 200, 45e3c10e |
| 10.8 | No dispatch: the merge of R2 starts `release-please.yml` itself, now with `GROUNDWORK_READY`. Read its two runs, then the release | `dispatch-on-main`, then the release job from the environment `release`: release and tag `v0.12.0` by `wimdotgg-release[bot]`. No new release PR. **Skipped:** the variable is missing here or was typed in `groundwork`. The owner opens the variables of both repositories, sets it in the drill and deletes nothing in `groundwork`, which releases with its own `GROUNDWORK_READY`. Then `W gh workflow run release-please.yml --repo $D --ref main`. **Failed:** record it for #406 and #408, then `probe-release.yml` once | As expected: the merge started [dispatch-on-main](https://github.com/wimdotgg/groundwork-drill/actions/runs/52287542539) (11:41:32Z) and that the [release job](https://github.com/wimdotgg/groundwork-drill/actions/runs/52287570334) (11:41:43Z). [v0.12.0](https://github.com/wimdotgg/groundwork-drill/releases/tag/v0.12.0) and its tag on 45e3c10e at 11:41:57Z, both by `wimdotgg-release[bot]`; no new release PR. So the variable and the key in `release` are right |

```sh
W gh release view TAG --repo $D --json tagName,author,isDraft,isPrerelease,targetCommitish,body
git ls-remote --tags https://github.com/wimdotgg/groundwork-drill.git TAG
W gh api repos/$D/rulesets --jq '.[]|select(.target=="tag")|{id,name,enforcement}'
```

The bypass lists are not readable with the agent's token. The owner reads them on the import page, before **Create**.

**Pass:** each case is one PR, the right version, only its own notes, one tag by the keeper that nobody can move, and the runs of 10.6.
**Fallback:** the owner keeps approving release PRs and publishing; #406 shrinks to the first-push gitleaks repair.
**If 10.1 collects older commits:** close the PR before visit 2, set `last-release-sha` instead of `bootstrap-sha` in a new setup PR (one more owner approval), and record it.

**If 10.5 changes a tag:** A10 failed. Save the run and send nothing more to a tag. The owner repairs it on the drill's pages: **Settings → Rules → Rulesets**, set both release-tag rules to **Disabled**. For `v0.0.0-probe`: **Tags**, delete it. For a moved or deleted `v0.11.2`: delete the release and the tag, **Draft a new release**, tag `v0.11.2`, target the commit that `before` names, publish. Then set both rules to **Active** and the agent reads them back.

## The four extra questions

| Question | Where | Answer |
|---|---|---|
| 1. Does the keeper need Workflows write to update or merge a PR with workflow changes? | 8.8 to 8.10 | **No.** All three cases passed without it |
| 2. Does an empty squash message stay empty through the API? | 8.7 | **Yes,** it stays empty |
| 3. Does `require_extra_approval_for_unattributed_changes` react to a keeper update? | No probe. GitHub: "When Copilot opens a pull request without a human collaborator, require one more approving review if a non-zero approval count is required" ([REST: rules](https://docs.github.com/en/rest/repos/rules), read 2026-12-26). `main` and `epic-branches` require 0 | **No, answered by the documentation** |
| 4. Does the owner's approval survive a keeper update? | 8.6; the pushed update and the **Update branch** button are proven in [stage 4](stage-4-approvals.md) | **Yes,** on F1, F5, R1 and both landings |

## Record fields

| Field | Record |
|---|---|
| Actors | Agent in the owner's signed-in session, on the owner's order: grants, environments, rulesets and approvals. Owner personally: the confirmations of access, the three key pastes and **Add secret** clicks. Agent App: PRs, dispatches. Keeper: Gate, updates, merges, releases |
| Base and workflow SHAs | Drill `main` before S 6453653c, S c678179d, after 8.14 2b8ad46f; `epic/334` at 4c963b5 in the drill; actions by the SHAs in the workflow files |
| Non-secret App IDs | GitHub Actions 15368, keeper 5796650 |
| Run and PR URLs | In each step; practice PRs 111, 112, 115, 116, 121 to 124, 135 to 146 |
| Owner clicks and minutes, per visit | Not measured: an agent did visits 1 (A, B, D), 2 and 3. The page counts 66 (69), 43 and 6 clicks, read from the pages. The owner spent about 5 minutes on the key, and confirmed access twice |
| Fallbacks taken | None. One result without its reason: the forged tag in 10.5 |
| Cleanup state | 136, 140 and 142 closed without a merge, their issues 127, 133 and 134 as not planned; Epics 109 and 110 and Dependabot's 1 left open; everything under 2 below stays for #408. Drill `main` 45e3c10e |

## Cleanup

1. `W gh pr close PR --repo $D` for F0, F6 and F7, `W gh issue close N --repo $D --reason "not planned"` for their issues. Epics X and Y stay open: only the owner closes an Epic. Record them as left open.
2. **Stay for #408, never torn down here:** the environments `main` and `release` with their secrets, the environment `main` of `groundwork` (for #426), `RELEASE_APP_CLIENT_ID`, `GROUNDWORK_READY`, the grants, the queue-free `main` rules, the tag rules. After visit 3 nobody dispatches `probe-release.yml` beside `release-please.yml`. The three probe workflows leave the drill with its next refresh; that refresh has to keep the two lines of S (mode, client ID) or the owner sets the variables first. If A10 failed before visit 3, `GROUNDWORK_READY` is not set and #408 decides.
3. After a failed A8 with 0.3 and 0.4 passed, the owner imports `main-with-queue.json`: the `main.json` of `epic/334`, with queue, strict off, and Gate from the keeper. If the keeper cannot post, take the second way of "0.4 fails": the owner imports the two files in `back` first, then S is reverted with `foreign-gate`.
4. The owner's way back for everything is on the owner's page.
