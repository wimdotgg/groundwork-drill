# Stage 2 probe records

**Status:** All eight probes are recorded, none failed, and A2, the hard probe, passed. No fallback is selected, so #334's Decisions needs no line.

## Proposed `epic/*` ruleset

```json
{
  "name": "epic-branches",
  "target": "branch",
  "enforcement": "active",
  "conditions": {
    "ref_name": { "include": ["refs/heads/epic/*"], "exclude": [] }
  },
  "bypass_actors": [],
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 0,
        "require_code_owner_review": false,
        "dismiss_stale_reviews_on_push": true,
        "require_last_push_approval": false,
        "required_review_thread_resolution": true,
        "allowed_merge_methods": ["squash", "merge"]
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": true,
        "do_not_enforce_on_create": true,
        "required_status_checks": [
          { "context": "Check", "integration_id": 15368 },
          { "context": "PR metadata", "integration_id": 15368 },
          { "context": "pr-size", "integration_id": 15368 }
        ]
      }
    }
  ]
}
```

This JSON matches the file the owner imported into groundwork on 2026-12-23 and into the drill on 2026-12-24. Drill ruleset 30426354 is active. Read-back adds `require_extra_approval_for_unattributed_changes: true`, `required_reviewers: []` and disabled `dismissal_restriction`; the file does not declare them.

## Evidence from earlier work

- **A2 precursor:** `epic/334` was created at `2026-12-23T12:45:15Z`, before the ruleset at `2026-12-23T13:48:01Z`, so it is not A2 evidence; the live A2 result is below.
- **A4, organization:** drill issue #4 reads back parent #2, and #2 lists #4 as a sub-issue.
- **A5:** drill Epic #2 stayed open after its only child #4 was marked not planned.
- **A11:** the 14 squash merges from PR #441 and PRs #443 through #455 into `epic/334` carry the PR title and no PR text, but GitHub appends a `Co-authored-by` line. In the drill, whose squash default was commit messages, PR #9's merge `5dce2017` copied the commit messages.
- **A16:** a headless `claude -p` session created drill #8 and its PR #9, both authored by the agent App, as recorded in the stage 1b log entry.

## Approved departures from #360

Approved by the owner on 2026-12-24 with the answer “Yes to all six (Recommended)”.

1. The existing `groundwork-drill` with its real checks replaces a new organization repository with stand-in jobs, so Epic #2 and new issue numbers replace `epic/1` and `issue/1`.
2. No test Apps are created now: the second writer of A2 is GitHub Actions' own token, a different identity without bypass, and the Apps are created with A12 in #380.
3. A16 uses the real agent App, already the drill's identity.
4. Cloud sessions prove only the refusal without setup and are recorded as unable to write until the owner decides otherwise, because setup would put the App's private key in a cloud environment.
5. A11 uses complete PR bodies, one normal and one with **Release notes**, by default and with the text passed explicitly, because an empty body fails PR metadata and merging on a red check is a safety stop; blank means no PR text, since GitHub appends a co-author line.
6. The personal repository is created now, as #360 says, and private Free is not evaluated.

## Owner sitting

On 2026-12-24 the owner completed all five requested steps and reported no unexpected error.
The owner imported active drill ruleset 30426354, enabled auto-merge, and selected pull request title with blank body for squash merges.
The owner created public [gw-probe-personal](https://github.com/wianvdm/gw-probe-personal), with parent #1 and child #2 linked natively, and ran the cloud command once without setup.
The owner stated that both the organization and personal accounts are on the Free plan; private Free was not evaluated.
Both repositories and their fixtures were left for later tests as requested.

## Live run and preflight

At `2026-12-24T13:32:59Z`, preflight read `allow_auto_merge: true`, squash title `PR_TITLE`, squash message `BLANK`, and active ruleset 30426354 with strict required checks and `do_not_enforce_on_create: true`. `main` and `epic/2` were `5dce2017c8661d917794d8eac467c0bbc8ca6f73`; `probe/a2-prep` was `7161df84366e5065101c072455c1007d4ab7fa9c`.
The run order was preflight, A2, A1, A3, A11, A16 cloud, then A4 personal. A2 ran before anything moved the drill's `main`.
Before the run, fixture PRs #27 through #32 were open, ready, App-authored and green at their recorded heads. The agent used a fresh clone in a desktop/T3 Claude Code subagent session and prefixed every `gh`, `git push` and `git merge` write with `node scripts/agent/token.mjs exec --`.

## A1: Epic freshness

| Field | Record |
|---|---|
| Probe ID | A1 |
| UTC time | Main probe `2026-12-24T13:34:43Z` to `13:38:08Z`; server-side check `13:44:43Z` to `13:46:49Z`; cleanup `13:47:29Z` to `13:48:41Z`. |
| Actor and session kind | Agent App `wimdotgg-agent[bot]` in a desktop/T3 Claude Code subagent session, through `token.mjs exec`. |
| Repository owner, visibility and plan | Organization `wimdotgg`; public; Free, stated by the owner. |
| Base and workflow SHAs | `epic/2` moved `5dce2017c8661d917794d8eac467c0bbc8ca6f73` to `5bf788e0e6a7c2521fb2707ff011585e9974c2bf`, then `d80c9bc56f656dea4a9b18cf7b98c176786360da` after A3. PR #28 head moved `c52f459e8cd5fc6aef10903776f503e1e7dbdbdf` to App merge commit `1f1a410a7962e35e46bc27041d12adc68da86114`; CI head was `1f1a410a`. |
| Non-secret App IDs | Agent App `wimdotgg-agent`: `5853598` (public); required-check integration `15368`. |
| Exact action | Read PRs #27 and #28; merged #27 by squash at head `fbbae774d6a2498dd1c5327be3f1f4394d4cad2c`; ran `git ls-remote origin refs/heads/epic/2`; read #28 as `UNKNOWN`, then `BEHIND`; attempted its squash merge and received the freshness refusal. Fetched `issue/22`, merged `origin/epic/2` through the wrapper, pushed head `1f1a410a`, read the red checks, and repeated the merge attempt. Later armed auto-merge on #28, read it after 96 seconds, disabled auto-merge and read the unchanged base. |
| Expected result | Child 2 blocks until updated from `epic/*` and combined checks expose the fixture conflict. |
| Observed result | PASS. #27 merged at `13:34:59Z`; #28 became `BEHIND`, and `gh` refused with `the head branch is not up to date with the base branch`. After the base merge, [CI 51596095046](https://github.com/wimdotgg/groundwork-drill/actions/runs/51596095046) failed `every drill page has a Status line`: 1741 tests, 1740 passed, 1 failed; `gh` refused with `the base branch policy prohibits the merge`. Both immediate refusals were client-side readings of GitHub's `mergeStateStatus`, so neither sent a merge request to the server. The later server check accepted auto-merge at `13:44:58Z` but #28 remained open 96 seconds later while both behind and red; this does not show which condition held it. Issue #20 stayed open after #27 merged into `epic/2` despite its closing reference. |
| Run and PR URLs | Issue [#20](https://github.com/wimdotgg/groundwork-drill/issues/20), [PR #27](https://github.com/wimdotgg/groundwork-drill/pull/27); issue [#22](https://github.com/wimdotgg/groundwork-drill/issues/22), [PR #28](https://github.com/wimdotgg/groundwork-drill/pull/28); [CI 51596095046](https://github.com/wimdotgg/groundwork-drill/actions/runs/51596095046). |
| Fallback | Serialize child merges and compare heads before each merge. Not needed. |
| Cleanup state | [PR #28](https://github.com/wimdotgg/groundwork-drill/pull/28) is `CLOSED`, unmerged. Issue #20 was completed; issue #22 was marked not planned. Branches and the ruleset remain. |

## A2: protected branch creation (hard)

| Field | Record |
|---|---|
| Probe ID | A2 |
| UTC time | `2026-12-24T13:33:23Z` to `2026-12-24T13:34:35Z`; branch activity at `13:33:35Z`, `13:33:43Z` and `13:34:07Z`. |
| Actor and session kind | Agent App `wimdotgg-agent[bot]` in a desktop/T3 Claude Code subagent session, through `token.mjs exec`; second writer `github-actions[bot]`. |
| Repository owner, visibility and plan | Organization `wimdotgg`; public; Free, stated by the owner. |
| Base and workflow SHAs | `main`, `epic/21`, `epic/22` and `plan/21` were `5dce2017c8661d917794d8eac467c0bbc8ca6f73`; second-writer workflow head `7161df84366e5065101c072455c1007d4ab7fa9c`. |
| Non-secret App IDs | Agent App `wimdotgg-agent`: `5853598` (public); GitHub Actions App ID not collected. |
| Exact action | Pushed the unchanged `main` SHA to `refs/heads/epic/21` and `refs/heads/plan/21`; pushed `origin/probe/a2-prep` to `probe/a2-run`; read [run 51595712975](https://github.com/wimdotgg/groundwork-drill/actions/runs/51595712975) and its log; ran `git ls-remote` for `main`, `epic/21`, `epic/22` and `plan/21`; read branch activity for `refs/heads/epic/21`, `refs/heads/plan/21` and `refs/heads/epic/22`. |
| Expected result | Both agent pushes succeed at the unchanged `main` tree. If the second identity succeeds, Stage 2 does not restrict who creates Epic branches. |
| Observed result | PASS. Both App pushes exited 0 and all three target refs equalled `5dce2017c8661d917794d8eac467c0bbc8ca6f73`. Activity named `wimdotgg-agent[bot]` for `epic/21` and `plan/21`; the successful second-writer run created `epic/22` as `github-actions[bot]` with `git exit: 0`. Stage 2 does not restrict who creates Epic branches. |
| Run and PR URLs | [Second-writer run 51595712975](https://github.com/wimdotgg/groundwork-drill/actions/runs/51595712975); [earlier dry-run 51586413527](https://github.com/wimdotgg/groundwork-drill/actions/runs/51586413527); no PR. |
| Fallback | The owner repairs the `epic/*` ruleset, then the probe reruns; Stage 2 build waits. Not needed. |
| Cleanup state | No issue or PR was created. `epic/21`, `epic/22`, `plan/21`, `probe/a2-run` and preparation branches remain under the active ruleset. |

## A3: non-default auto-merge

| Field | Record |
|---|---|
| Probe ID | A3 |
| UTC time | `2026-12-24T13:38:18Z` to `2026-12-24T13:39:35Z`; armed `13:38:38Z`; merged `13:39:23Z`; issue cleanup `13:47:57Z`. |
| Actor and session kind | Agent App `wimdotgg-agent[bot]` in a desktop/T3 Claude Code subagent session, through `token.mjs exec`. |
| Repository owner, visibility and plan | Organization `wimdotgg`; public; Free, stated by the owner. |
| Base and workflow SHAs | `epic/2` moved `5bf788e0e6a7c2521fb2707ff011585e9974c2bf` to `d80c9bc56f656dea4a9b18cf7b98c176786360da`; PR #29 head moved `623b094af8697462ffb738d22fe3c1d4940b3760` to App merge commit `f3a94f76850157b3a45b608d5b7a307d14239ec2`, also both workflow heads. |
| Non-secret App IDs | Agent App `wimdotgg-agent`: `5853598` (public); required-check integration `15368`. |
| Exact action | Fetched `issue/23`, merged `origin/epic/2` through the wrapper, pushed `f3a94f76`, and ran `gh pr merge 29 --auto --squash` while required checks were queued and `mergeStateStatus` was `BLOCKED`. Read the armed request and check states, then read the merged PR and `git ls-remote origin refs/heads/epic/2 refs/heads/main refs/heads/issue/23` without another merge command. |
| Expected result | Armed auto-merge merges `issue/23 -> epic/2` once required checks pass. |
| Observed result | PASS. GitHub accepted auto-merge at `13:38:38Z`; after checks passed, the App merged #29 into `epic/2` at `13:39:23Z` with no further command. [CI 51596480445](https://github.com/wimdotgg/groundwork-drill/actions/runs/51596480445) and [PR metadata 51596480463](https://github.com/wimdotgg/groundwork-drill/actions/runs/51596480463) succeeded at `f3a94f76`. Issue #23 stayed open after the merge into the non-default base despite its closing reference. |
| Run and PR URLs | Issue [#23](https://github.com/wimdotgg/groundwork-drill/issues/23); [PR #29](https://github.com/wimdotgg/groundwork-drill/pull/29); [CI 51596480445](https://github.com/wimdotgg/groundwork-drill/actions/runs/51596480445); [PR metadata 51596480463](https://github.com/wimdotgg/groundwork-drill/actions/runs/51596480463). |
| Fallback | The agent App merges green children directly after checks pass. Not needed. |
| Cleanup state | Issue #23 was completed by the agent. `issue/23` and `epic/2` remain; no open fixture PR remains for A3. |

## A4: native hierarchy on free accounts

| Field | Record |
|---|---|
| Probe ID | A4 |
| UTC time | Organization `2026-12-24T09:18:35Z` to `09:19:00Z`; personal read-back `13:42:42Z` to `13:43:01Z`. |
| Actor and session kind | Agent App `wimdotgg-agent[bot]` in Claude Code desktop and desktop/T3 subagent sessions, through `token.mjs exec`; the owner created the personal pair. |
| Repository owner, visibility and plan | Organization `wimdotgg`, public, Free, stated by the owner; personal account, public, Free, stated by the owner. |
| Base and workflow SHAs | Organization base `5dce2017c8661d917794d8eac467c0bbc8ca6f73`; personal base and workflow SHAs not collected; no workflow ran for either hierarchy check. |
| Non-secret App IDs | Agent App `wimdotgg-agent`: `5853598` (public). |
| Exact action | In the organization, created issues #12 and #13 with a native parent link, read child `parent`, parent `subIssues`, and the `sub_issues` endpoint. In the personal repository, listed all issues, read #2 with `parent`, #1 with `subIssues`, and repository visibility and owner type. |
| Expected result | Parent-child links read back on public organization and public personal Free repositories. |
| Observed result | PASS for both account kinds. Organization #13 names parent #12 and #12 lists #13; the endpoint agrees. Personal [child #2](https://github.com/wianvdm/gw-probe-personal/issues/2) names [parent #1](https://github.com/wianvdm/gw-probe-personal/issues/1), and #1 lists #2 with `subIssues.totalCount: 1`. |
| Run and PR URLs | Organization issues [#12](https://github.com/wimdotgg/groundwork-drill/issues/12) and [#13](https://github.com/wimdotgg/groundwork-drill/issues/13); personal issues [#1](https://github.com/wianvdm/gw-probe-personal/issues/1) and [#2](https://github.com/wianvdm/gw-probe-personal/issues/2); no Actions run or PR. |
| Fallback | Use validated `Parent: #E` in issue bodies if hierarchy fails; private Free stays unadopted. Not needed. |
| Cleanup state | Organization issues #12 and #13 are `CLOSED`/`NOT_PLANNED`; personal issues #1 and #2 and the public repository remain; no branch or PR was created. |

## A5: parent auto-close

| Field | Record |
|---|---|
| Probe ID | A5 |
| UTC time | `2026-12-24T09:19:07Z` to `2026-12-24T09:23:05Z`. |
| Actor and session kind | Agent App `wimdotgg-agent[bot]` in a Claude Code desktop agent session, through `token.mjs exec`. |
| Repository owner, visibility and plan | Organization `wimdotgg`; public; Free, stated by the owner. |
| Base and workflow SHAs | Base `5dce2017c8661d917794d8eac467c0bbc8ca6f73` (`origin/main`); workflow SHAs not recorded. |
| Non-secret App IDs | Agent App `wimdotgg-agent`: `5853598` (public). |
| Exact action | Created Epic #14 and child #15 with a native link; committed and pushed one fixture on `epic/14`; opened draft PR #16; explicitly changed the child and Epic states, then reopened the Epic, reading issue and PR state after each step and again about two minutes after the child state change. |
| Expected result | Actual close/reopen behavior recorded; explicit close/reopen work. |
| Observed result | PASS. Child #15 reached `CLOSED`/`COMPLETED` at 09:20:10Z; Epic #14 remained `OPEN` at 09:20:20Z, 09:21:40Z and 09:22:07Z, 117 seconds after the child state change. Epic #14 reached `CLOSED`/`COMPLETED` at 09:22:17Z; draft PR #16 stayed `OPEN`. Epic #14 reached `OPEN`/`REOPENED` at 09:22:41Z; PR #16 stayed open and draft, and child #15 stayed `CLOSED`/`COMPLETED`. No parent auto-close was seen; explicit state changes work. No later task may rely on parent auto-close. The agent's explicit Epic state change was ordered by #360 inside the drill. |
| Run and PR URLs | Issues [#14](https://github.com/wimdotgg/groundwork-drill/issues/14) and [#15](https://github.com/wimdotgg/groundwork-drill/issues/15); draft [PR #16](https://github.com/wimdotgg/groundwork-drill/pull/16); no Actions run URL collected. |
| Fallback | Keep explicit close and reopen; never rely on parent progress. Not needed. |
| Cleanup state | Issues #14 and #15 are `CLOSED`/`NOT_PLANNED`; [PR #16](https://github.com/wimdotgg/groundwork-drill/pull/16) is `CLOSED`, unmerged; branch `epic/14` remains. The drill had no ruleset then, so `epic/14` is not A2 evidence. |

## A11: squash message

| Field | Record |
|---|---|
| Probe ID | A11 |
| UTC time | `2026-12-24T13:39:44Z` to `2026-12-24T13:42:37Z`; merges at `13:40:15Z`, `13:40:39Z` and `13:41:05Z`. |
| Actor and session kind | Agent App `wimdotgg-agent[bot]` in a desktop/T3 Claude Code subagent session, through `token.mjs exec`; GitHub was committer on all three squash commits. |
| Repository owner, visibility and plan | Organization `wimdotgg`; public; Free, stated by the owner. |
| Base and workflow SHAs | `main` moved `5dce2017c8661d917794d8eac467c0bbc8ca6f73` to `c764aa8602eb9a0d37ead7dcd9ecd7468f3b425b`, `032c9f3d6843e1f032ff5f8227134b351d43564d`, then `a17e57218725a946d8a445a3ebb8140cab64924d`; release-please workflow heads were the three new `main` SHAs. |
| Non-secret App IDs | Agent App `wimdotgg-agent`: `5853598` (public). |
| Exact action | Squash-merged #30 and #31 with default message settings and matched heads `71d50691b806bef35aefed9044b74d68fa4ccf6e` and `985b4b03054cbb6d85cca7ee779e577fd5289b0e`; merged #32 at `ad6e48de7bf045c6d23b547b22d6a4638e696691` with explicit subject `docs: add squash fixture A11-3` and body `The third squash fixture file records an explicit merge message.` Read each merge commit with `git log -1 --format=%B`; listed releases, tags and release-please runs. |
| Expected result | By default, title plus no PR text apart from a co-author line; with explicit text, only the given subject and sentence. No evidence is copied. |
| Observed result | PASS. The default commits for #30 and #31 contain the PR title with `(#N)`, a blank line and one `Co-authored-by` line; neither contains PR text, including #31's Release notes section. #32 contains exactly the explicit subject and body, with no `(#N)` or co-author line. No release pull request, release or tag appeared. Release-please runs [51596784037](https://github.com/wimdotgg/groundwork-drill/actions/runs/51596784037), [51596852518](https://github.com/wimdotgg/groundwork-drill/actions/runs/51596852518) and [51596918644](https://github.com/wimdotgg/groundwork-drill/actions/runs/51596918644) were skipped, so its reading of these messages is unproven. GitHub marked issues #24, #25 and #26 completed after their PRs merged into `main`. |
| Run and PR URLs | [PR #30](https://github.com/wimdotgg/groundwork-drill/pull/30), [PR #31](https://github.com/wimdotgg/groundwork-drill/pull/31), [PR #32](https://github.com/wimdotgg/groundwork-drill/pull/32); issues [#24](https://github.com/wimdotgg/groundwork-drill/issues/24), [#25](https://github.com/wimdotgg/groundwork-drill/issues/25), [#26](https://github.com/wimdotgg/groundwork-drill/issues/26); release-please runs linked above. |
| Fallback | Every merge call supplies title and body explicitly. Not needed. |
| Cleanup state | Issues #24, #25 and #26 are `CLOSED`/`COMPLETED`; their branches remain. No release pull request, release or tag was created. |

## A14: competing claims

| Field | Record |
|---|---|
| Probe ID | A14 |
| UTC time | `2026-12-24T09:20:46Z` to `2026-12-24T09:22:03Z`; race 2b ran `2026-12-24T09:25:21Z` to `09:25:46Z`. |
| Actor and session kind | Agent App `wimdotgg-agent[bot]` in a Claude Code desktop agent session, through `token.mjs exec`; both clones used this identity. |
| Repository owner, visibility and plan | Organization `wimdotgg`; public; Free, stated by the owner. |
| Base and workflow SHAs | Base `5dce2017c8661d917794d8eac467c0bbc8ca6f73`; winning creation `57f07855`, update `9137abadd9a52438bd0e5f856b1878af7587558f`, valid-fast-forward update `3513324a9841f84df0749ad5b18edaff4e8c4a2d`; workflow SHAs not recorded. |
| Non-secret App IDs | Agent App `wimdotgg-agent`: `5853598` (public). |
| Exact action | Two clones made distinct empty commits on the base and simultaneously pushed `COMMIT:refs/heads/issue/17` without force, raced later non-forced updates, then raced `gh pr create --head issue/17 --base main --title test --body test`. Race 2b repeated the update race with two commits descended from the same remote head. |
| Expected result | Exactly one wins; the loser gets a readable error and overwrites nothing. |
| Observed result | PASS. Branch creation had one winner, clone b at `57f07855`; loser: `cannot lock ref 'refs/heads/issue/17': reference already exists`. Race 2 had one winner, clone b at `9137abad`, but only clone b's commit descended from the remote head, so it proves only refusal of a non-fast-forward; loser: `non-fast-forward`. Race 2b had two valid fast-forwards of `9137abadd9a52438bd0e5f856b1878af7587558f` and one winner, clone b at `3513324a`; loser: `cannot lock ref 'refs/heads/issue/17': is at 3513324a9841f84df0749ad5b18edaff4e8c4a2d but expected 9137abadd9a52438bd0e5f856b1878af7587558f`. PR creation had one winner, clone a with PR #18; loser: `A pull request already exists for wimdotgg:issue/17`. No loser overwrote anything. |
| Run and PR URLs | Issue [#17](https://github.com/wimdotgg/groundwork-drill/issues/17); [PR #18](https://github.com/wimdotgg/groundwork-drill/pull/18); no Actions run URL collected. |
| Fallback | First linked PR is the lock and the loser closes as duplicate. Not needed. |
| Cleanup state | Issue #17 is `CLOSED`/`NOT_PLANNED`; [PR #18](https://github.com/wimdotgg/groundwork-drill/pull/18) is `CLOSED`, unmerged; branch `issue/17` remains. |

## A16: identity in desktop, cloud, and headless sessions

| Field | Record |
|---|---|
| Probe ID | A16 |
| UTC time | Desktop and headless `2026-12-24T12:33:11Z` to `12:34:02Z`; the owner supplied cloud output during the sitting and the agent read back at `13:42:38Z`; cleanup `13:48:12Z` and `13:48:27Z`. |
| Actor and session kind | Agent App `wimdotgg-agent[bot]`; desktop direct and `npx -y node@24`; headless Claude Code 2.1.358 nested sessions, all through `token.mjs exec`. Cloud ran without setup in the owner's cloud session; its output came from the owner's paste. |
| Repository owner, visibility and plan | Organization `wimdotgg`; public; Free, stated by the owner. |
| Base and workflow SHAs | Fixture base `5dce2017c8661d917794d8eac467c0bbc8ca6f73`; desktop PR #27 head `fbbae774d6a2498dd1c5327be3f1f4394d4cad2c`; `main` at cloud read-back `a17e57218725a946d8a445a3ebb8140cab64924d`; workflow SHAs not recorded. |
| Non-secret App IDs | Agent App `wimdotgg-agent`: `5853598` (public). |
| Exact action | With setup hidden, ran wrapped `gh issue create` in desktop and one-command headless sessions; desktop also ran through `npx -y node@24`. With setup present, created desktop issue #19 and headless issue #21, then read issue and PR authors. The owner ran `node --version`, the same wrapped cloud issue creation on the default Node, then through `npx -y node@24`, exactly once each. The agent read the all-states issue list filtered to title `A16-cloud`. |
| Expected result | Without setup: no write, exit 1 and exactly `token: set GROUNDWORK_AGENT_CLIENT_ID to the App client ID`; with setup: issue and PR authors are the test agent App. |
| Observed result | PASS. Desktop and headless without setup returned the exact refusal and wrote nothing; with setup they created App-authored issues #19 and #21. App-authored PR evidence is desktop #27 and earlier headless #9. Cloud reported Node `v22.24.0`; the plain command printed `groundwork agent scripts need Node 24 or newer (running 22.24.0)` and exited 1. Through `npx node@24` the script printed `token: set GROUNDWORK_AGENT_CLIENT_ID to the App client ID`, npm added its own new-version notice, and the command exited 1. No `A16-cloud` issue exists; only that absence was agent-read, while the command results came from the owner's paste. Cloud stays unable to write until the owner decides otherwise. |
| Run and PR URLs | Issues [#19](https://github.com/wimdotgg/groundwork-drill/issues/19) and [#21](https://github.com/wimdotgg/groundwork-drill/issues/21); desktop [PR #27](https://github.com/wimdotgg/groundwork-drill/pull/27); earlier headless [PR #9](https://github.com/wimdotgg/groundwork-drill/pull/9); no cloud run URL. |
| Fallback | Require explicit App setup and stop on the identity refusal without it. Cloud remains unable to write unless the owner approves setup. Not needed for the refusal probe. |
| Cleanup state | Issues #19 and #21 were marked not planned; no `A16-cloud` issue exists. No credential or fixture was deleted; cloud setup remains absent. |

## Other observations and cleanup

- PRs #27 and #29 used closing references, but their issues #20 and #23 stayed open after the merges into `epic/2`; PRs #30 through #32 merged into `main`, and GitHub marked their issues #24 through #26 completed. Explicit completion is therefore required for non-default-base children.
- `protected-labels` ended in `startup_failure` with no jobs on PR pushes in runs [51596091249](https://github.com/wimdotgg/groundwork-drill/actions/runs/51596091249) and [51596477308](https://github.com/wimdotgg/groundwork-drill/actions/runs/51596477308). It is not a required check; the cause was not investigated.
- Final cleanup left Epic #2 and Dependabot PR #1 open. Both repositories, ruleset 30426354 and all branches remain; `epic/*` branches cannot be deleted under the ruleset. Fixture issue and PR states are recorded per probe above.

## What the results mean for later tasks

- **#361:** No fallback applies; the contract can rely on App-created epic and plan branches, native parent links on both account kinds, explicit closes, and squash messages without PR text.
- **#362:** The presence of `epic/E` proves no approval, because any identity with write access can create it; claim itself never creates one, and rival `git push` claims leave exactly one winner; the REST ref calls `claim` uses were not raced.
- **#363:** Native parent links work, so no `Parent: #E` text rule is needed; GitHub refuses a second open PR for the same head and base.
- **#364:** No probe changes this task.
- **#365:** A child merged into `epic/E` stays open and a parent never closed by itself, so the explicit completed close is needed.
- **#366:** Start from the ruleset above; creation works with `do_not_enforce_on_create` at a `main` commit that has `Check` but lacks `PR metadata` and `pr-size`, strict freshness marks a stale child `BEHIND`, auto-merge works on `epic/*`, and GitHub read-back adds `require_extra_approval_for_unattributed_changes`, `required_reviewers` and `dismissal_restriction`.
- **#367:** The default body is empty apart from the co-author line and drops Release notes. On a direct merge, `--subject` and `--body` are used exactly, so the subject must carry its own `(#N)`. The drill's `main` had no merge queue, so whether explicit text survives a queued landing is unproven; test it in #370 before relying on it. Release-please's reading of the messages is also unproven.
- **#369:** No probe changes this task.
- **#370:** Ruleset 30426354 is already in the drill, so edit or replace it instead of importing a second one; the drill's `main` has moved to `a17e5721`, so the refresh question in the gate entry stands; strict freshness was refused by `gh`, not by a server call, so the drill should record which one refuses; also test explicit squash text through the merge queue.
