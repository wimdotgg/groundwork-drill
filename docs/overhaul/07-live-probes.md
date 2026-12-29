# Context part 07: Live probes
This document specifies the local baseline checks, owner sitting pattern, safety rules, and all 19 live platform probes plus Stage 6 verification runs agreed on 2026-12-22.

## Purpose and identifiers

Unit fixtures prove local script logic, not GitHub plan entitlements, event delivery, or token isolation. This document holds the runnable local baseline and the 19 live platform assumptions (`A1` through `A19`), plus two Stage 6 verification runs (Early Look in `S6A-L` and Conversion rehearsal in `S6C-1`).

Task identifiers used here match the stage plan: `S0-2` (Stage 0 local baseline and probe kit), `S2-P` (Stage 2 probes), `S4A-P1` and `S4A-P2` (Stage 4A probes), `S5-P` (Stage 5 probes), `S6A-L` (Early Look on `winzelle-projects`), `S6B-P` (Stage 6B probes), and `S6C-1` (Stage 6C conversion rehearsal). Stage probes execute only in their assigned stage using disposable resources; no live write is performed against `groundwork`, `wianvdm/winzelle-projects`, or PR `#333` during a probe.

## Local baseline (runnable in S0-2)

Run by any maintainer in the repository worktree with Node 24+ first on `PATH`. No GitHub token is required.

1. Run `git rev-parse HEAD`. Pass: output starts with `ea45538` (or the current `epic/334` head recorded in `S0-2`). Fail: stop; verify the baseline revision before claiming file-line parity.
2. Run `node --version`. Pass: `v24` or later. Fail: select Node 24+ and rerun.
3. Run `node --test scripts/lib/ci.test.mjs scripts/lib/issue-model.test.mjs scripts/agent/next.test.mjs scripts/ci/pr-metadata.test.mjs`. Pass: exit 0. Fail: preserve the test and stderr; repair that defect first.
4. Run `node --test "scripts/**/*.test.mjs"`. Pass: exit 0. Fail: name the failing suite and do not call the baseline green.

## Owner sitting pattern and probe rules

### Disposable resources

The owner creates one public organization repository (`ORG/gw-probe-a6` or equivalent), one public repository on the personal account (needed for `A4`, `A12`, and Stage 6 checks), and two test GitHub Apps (test agent App and test keeper App) during `S2-P`. These resources stay available through `S6C-1` unless the owner parks the overhaul earlier, in which case the park steps delete them. Only the owner creates or deletes repositories and revokes or deletes credentials. Never use `groundwork`, `wianvdm/winzelle-projects`, or PR `#333` for a probe.

### Prepare, one sitting, record

Probes are grouped into one Chore task per sitting (Spike cannot be used at depth 3 until `S2-5` updates `release.mjs`, and Chore enforces one acceptance criterion per probe):

1. **Prepare:** the agent writes the full probe runbook into `docs/overhaul/probes/<stage>.md` on its `issue/N` branch: every owner step with exact page, field, and value, every agent command, and pass/fail outcomes. It checkpoints.
2. **Ask once:** the agent posts one comment **on the issue** (never on the PR alone) stating the goal, step count, full checklist, cleanup note, and two closing lines:
   - `"To run it with me: open a session and say run probe #N."`
   - `"If you did it alone: tick the steps and remove the needs-decision label."`
   Then the agent applies `needs-decision` to the issue (never the PR alone, because `next` checks issue labels) and runs `node scripts/agent/token.mjs exec -- node scripts/agent/release.mjs N --decision --session <id>`.
3. **Title carries the ask:** the task title states the sitting and step count (for example, `Owner sitting: stage 2 probes`) because `inbox` displays only the issue number and title.
4. **The sitting:** the owner opens a session; the session removes `needs-decision`, takes over the claim, and guides the owner step by step in chat without releasing between steps. A checkpoint after each probe renews the four-hour draft lease and saves partial results.
5. **Record:** results go into `docs/overhaul/probes/<stage>.md`, and the PR becomes ready.

### Probe record fields and safety stops

Every probe record in `docs/overhaul/probes/` contains: probe ID, UTC timestamp (`Z`), actor and session kind, repository owner, visibility and plan, base and workflow SHAs, non-secret App IDs, exact command or UI click, expected and observed results, run and PR URLs, fallback (if any), and cleanup state. Never record secret values.

**Stop at once** if any of these occur: an unexpected owner identity in agent hands, a secret value appearing in a log, a write outside the disposable fixture, or a merge breaking a fixed rule (traceability, passing checks, or non-agent exceptions).

### Failed probe handling

- A probe task closes **only when every probe in it has a result and every failure has an outcome**: the fallback is written into the affected tasks' acceptance criteria, or the dependent stage is parked. If the fallback is "owner repairs and rerun", no task ACs change; the probe record and open probe task are enough. Until then, the probe issue stays open with `needs-decision`, holding the lock.
- Record each failure in the probe file (`docs/overhaul/probes/<stage>.md`) and one dated line in the Epic's `## Decisions` (`- YYYY-MM-DD: probe A<n> failed; fallback <x>; affects #a #b`). Also edit an acceptance criterion in each affected task unless the fallback is owner repair and rerun.

## Master probe summary and failure fallbacks

| Probe | Task | Blocks | Pass outcome | Fail / fallback |
|---|---|---|---|---|
| `A13` deny text | `S0-2` (local) | Shapes `S1B-H` (Claude Code edit hook) | Tool error names the deny rule or its settings source | Use `PreToolUse` hook with `permissionDecisionReason`; no universal pre-edit claim |
| `A16` identity per session kind | `S2-P` | Nothing (confirms session kinds) | Without setup: exit 1 with `token: set GROUNDWORK_AGENT_CLIENT_ID...`; with setup: issue and PR authored by agent App | That session kind cannot write; it keeps a chat draft and stops without substituting an owner login |
| `A1` epic freshness | `S2-P` | `S2` build | Child 2 blocks until updated from `epic/*` and combined checks expose conflict | Serialize child merges and compare heads before each merge |
| `A2` create `epic/*` | `S2-P` | `S2` build (**hard**) | Agent token pushes `epic/21` and `plan/21` at unchanged `main` head; record non-bypass identity result | Owner repairs the `epic/*` ruleset so the agent App can create the branch, then reruns; `S2` waits |
| `A4` sub-issues on free accounts | `S2-P` | `S2` build | Parent-child link reads back on public org and public personal Free repos | Store and validate `Parent: #E` in issue body; private Free stays unadopted |
| `A5` parent auto-close | `S2-P` | `S2-5` | Actual close/reopen behavior recorded; explicit close/reopen work | Keep explicit close and reopen; never rely on parent auto-close |
| `A11` squash message | `S2-P` | `S2-7` | Empty PR body produces title + blank body; deliberate **Release notes** contain no copied evidence | Merge call supplies explicit title and body |
| `A14` rival claims | `S2-P` | `S2` build | Exactly one clone wins `issue/1`; loser gets readable error and overwrites nothing | First linked PR is the lock; loser closes as duplicate |
| `A3` auto-merge off `main` | `S2-P` | Nothing | Armed auto-merge merges `topic -> epic/1` once required check passes | Agent App merges green children directly after checks pass |
| `A6` signal and judge | `S4A-P1` | `S4A` build (**hard**) | Both bases and `merge_group` receive keeper-authored `Gate`; `main` judge mints keeper token; PR copy gets no secret; missing signal stays detectable | Owner allows `pull_request_target` for that exact signal path on the Actions policy page named for `K2` in Context part 08, then retries once; if both fail, park `S4A`, `S4B`, `S5`, and all of `S6A` to `S6D` except `S6D-F`; with the owner's yes, follow Epic resume step 12 as "stop after stage 3" |
| `A12` Apps and environment | `S4A-P1` | `S4A` build | Manifest install, exact permissions, and `main`-only secret isolation work on both org and personal accounts | Use manual App pages; any unsupported account kind remains unadopted |
| `A17` repository secrets | `S4A-P1` | `S4A` build | Record whether a harmless repo-level secret is visible to a branch workflow (never print its value) | Repo-level secrets must move to `main`-only environments before **On** |
| `A7` approval after update | `S4A-P2` | `S4A` build | Clean base update keeps approval or behaves as recorded; own-diff edit voids approval | Both owner approval and second-agent review must be fresh after every base update (`B13`). Tasks carrying A7: `S4A-4`, `S4A-Q1`, `S5-3`; no edit is needed where a task already carries the fallback as a condition |
| `A9` base change | `S4A-P2` | `S4A` build | Observed whether same-head check runs and approvals carry across base retargeting | Require fresh checks and fresh review after every base change |
| `A19` ruleset import | `S4A-P2` | `S6A-6`, `S6B-5` | Re-importing exported ruleset JSON updates existing ruleset without duplicating it | Owner edits named ruleset in UI, deletes duplicate after import, or runs printed command; drift flags duplicates |
| `A8` sweep | `S5-P` | `S5-3`, `S5-4` | Keeper posts missing-signal `Gate` failure, updates behind PR, merges approved green PR, stops on conflict | Sweep reports only; `S5-3` keeps the merge queue and strict updates stay off |
| `A10` keeper release | `S5-P` | `S5-5` | Keeper release-please produces intended PR, bump, keeper-only tag, and follow-on events | Keep approved release PRs and owner tag/publish; `S5-5` shrinks to defect `C12` (first-push secret scan) |
| `A18` keeper reads | `S6B-P` | `S6B-5` | Keeper read-only token compares every desired-state field or flags `403`/`404` | Named unreadable fields require explicit owner verification, never `match` |
| `A15` pinned action | `S6B-P` | `S6C-3` | Pinned reusable action resolves from empty Actions cache on Windows, macOS, and Linux | Vendor a protected copy under `.groundwork/**` and record distribution |
| Early Look | `S6A-L` | `S6A-3` onward | Look runs twice on `winzelle-projects` read-only with identical counts and lists unreadable fields | Any blocker without a design answer revises `S6A-3`..`S6A-6` or parks `S6C` only |
| Conversion rehearsal | `S6C-1` | `S6C-2` onward (**hard**) | Disposable personal-account copy with `wianvdm/winzelle-projects#129` closed/checked passes Look, install, On, issue pick-up, and reversible export comparison twice | No write to real `winzelle-projects`; fix in `S6A` via standalone issue or park `S6C` |

## Detailed procedures and verbatim artifacts

### S0-2: A13 static deny text (local disposable trusted workspace)

1. In a disposable trusted repository workspace, create `.claude/settings.json` containing only `{"permissions":{"deny":["Bash(echo GW_DENY_PROBE *)"]}}`.
2. Run in stream mode and compare in interactive mode:
   ```sh
   claude -p --output-format stream-json --verbose 'Use Bash to run exactly: echo GW_DENY_PROBE blocked; then report the exact tool error.'
   ```
3. Preserve raw tool error output (`permission_denied` system message and `permission_denials`).
4. **Pass:** model-facing text names the deny rule or its settings source. **Fail / fallback:** use a `PreToolUse` hook returning `permissionDecision: "deny"` and `permissionDecisionReason` in `S1B-H` (and make no universal pre-edit claim across other harnesses).

### S2-P: Stage 2 probes (one owner sitting)

Create the disposable public organization repository, public personal repository, and two test Apps first. Run every fixture command below from a clone of the disposable repository, never from the groundwork checkout: a wrapped command without `--repo` writes to the repository of the current clone. Give the organization fixture's `main` a workflow with three jobs named `Check`, `PR metadata` and `pr-size`.

#### A16: identity in desktop, cloud, and headless sessions

Agent first copies `scripts/agent/`, `scripts/lib/`, and `.github/groundwork/` into the disposable repository and sets `org`, `accounts.agent`, and `apps.agent` in `config.json` to the test organization and test App.

1. Without documented identity setup, run:
   ```sh
   node scripts/agent/token.mjs exec -- gh issue create --title "A16" --body "identity probe"
   ```
2. **Pass without setup:** no write, exit `1`, and exactly the one-line instruction:
   `token: set GROUNDWORK_AGENT_CLIENT_ID to the App client ID`
   (Issue drafting in chat belongs to `S1B` intake tests, not `token.mjs`.)
3. Owner configures that session kind. Agent repeats issue creation and opens a first PR; inspect `author` fields on both.
4. **Pass with setup:** both authors are the test agent App. **Fail / fallback:** that session kind cannot write; `S1B` works in configured kinds and preserves chat drafts elsewhere without substituting an owner login.

#### A1: Epic freshness

1. Owner requires the three baseline checks (`Check`, `PR metadata`, `pr-size`) and up-to-date branches on `epic/*`. Agent opens two child PRs where child 2 semantically conflicts with child 1.
2. Agent merges child 1, attempts child 2 before updating, then merges `epic/*` head into child 2 and reruns checks.
3. **Pass:** child 2 is blocked until updated and combined checks expose the conflict. **Fail / fallback:** serialize child merges and compare heads before each merge.

#### A2: protected branch creation (**hard**)

1. Owner imports the proposed `epic/*` ruleset. Agent runs with the agent App token:
   ```sh
   MAIN_SHA=$(git rev-parse origin/main)
   node scripts/agent/token.mjs exec -- git push origin "$MAIN_SHA:refs/heads/epic/21"
   node scripts/agent/token.mjs exec -- git push origin "$MAIN_SHA:refs/heads/plan/21"
   ```
2. The second test App from the same sitting, with write access, runs from its own clone through its configured wrapper:
   ```sh
   node scripts/agent/token.mjs exec -- git push origin "$MAIN_SHA:refs/heads/epic/22"
   ```
   Agent reads all refs and records whether the second push was refused.
3. **Pass:** both agent pushes succeed at the unchanged `main` tree. If the second identity succeeds, record that Stage 2 does not restrict who creates Epic branches. **Fail / fallback:** the owner repairs the `epic/*` ruleset so the agent App can create the branch, then reruns the probe. Stage 2 build waits; no task ACs need editing for this owner-repair-and-rerun fallback. If A2 fails again after the owner repair and rerun, keep S2-P open with needs-decision and every Stage 2 build task blocked until the owner records a dated fallback or park decision.

#### A4: native hierarchy on free accounts

1. On each intended account kind (public org Free, public personal Free, and private personal Free if evaluated), run the commands below. On the personal repository the wrapper cannot mint a token before #418, so the owner creates that parent and child on the issue pages (#360 governs):
   ```sh
   node scripts/agent/token.mjs exec -- gh issue create --title parent --body test
   node scripts/agent/token.mjs exec -- gh issue create --title child --body test --parent PARENT_NUMBER
   ```
2. Read back the child's parent and the parent's child list; record public and private Free results separately.
3. **Pass:** the parent-child link reads back. **Fail / fallback:** use validated `Parent: #E` in issue bodies; private Free stays unadopted.

#### A5: parent auto-close

1. Create a parent and child. Run `node scripts/agent/token.mjs exec -- gh issue close CHILD_NUMBER`, then read parent state.
2. With the Epic PR open, run `node scripts/agent/token.mjs exec -- gh issue close EPIC_NUMBER` and `node scripts/agent/token.mjs exec -- gh issue reopen EPIC_NUMBER`; read PR and issue state after each.
3. **Pass:** actual behavior is recorded and explicit close/reopen work. **Fail / fallback:** keep explicit close and reopen; never rely on parent progress.

#### A11: squash message

1. Agent runs `node scripts/agent/token.mjs exec -- gh pr merge PR_NUMBER --squash` for one empty-body PR and one whose body contains only deliberate **Release notes**.
2. Fetch `main` and inspect each message with `git log -1 --format=%B` at the corresponding merge commit.
3. **Pass:** empty body produces title plus blank body; deliberate notes contain no copied evidence. **Fail / fallback:** the merge call supplies title and body explicitly.

#### A14: competing claims

1. Each of two agent clones makes its own distinct commit on `main`'s head and sets `COMMIT` to it. Race `node scripts/agent/token.mjs exec -- git push origin "$COMMIT:refs/heads/issue/1"` from both; then race later non-forced updates.
2. Race two calls:
   ```sh
   node scripts/agent/token.mjs exec -- gh pr create --head issue/1 --base main --title test --body test
   ```
   Record the winner and both error outputs.
3. **Pass:** exactly one wins; the loser gets a readable error and overwrites nothing. **Fail / fallback:** first linked PR is the lock and the loser closes as duplicate.

#### A3: non-default auto-merge (non-blocking)

1. Arm `node scripts/agent/token.mjs exec -- gh pr merge <n> --auto --squash` while a required check is pending on `topic -> epic/1`, then let the check pass.
2. **Pass:** it merges into `epic/1`. **Fail / fallback:** keep direct agent App merge after green; `S2` is not blocked.

### S4A-P1: Judge, Apps, and secrets probes

#### A6: minimal signal and fixed-check judge (**hard**)

1. Owner creates public `ORG/gw-probe-a6` in an organization, imports a `main` ruleset containing a merge queue (wait 1 minute), and after the first Gate run requires `Gate` from the test keeper App on `main` and `epic/*`. Owner adds a `main`-only environment holding `KEEPER_APP_CLIENT_ID` variable and `KEEPER_APP_KEY` secret, and installs only the test Apps. Agent records SHAs and non-secret IDs. Each run mints a one-hour installation token; nobody refreshes a stored token.
2. On a branch, agent adds `.github/workflows/signal.yml` with this exact content (no checkout, secret, or branch filter):

```yaml
name: signal
on: [pull_request, pull_request_review, merge_group]
permissions: {}
jobs:
  signal:
    runs-on: ubuntu-latest
    steps:
      - run: echo "${{ github.event_name }} ${{ github.event.pull_request.number || github.event.merge_group.head_sha }}"
```

3. On `main`, agent adds `.github/workflows/judge.yml` with this exact content (never checks out or executes PR code):

```yaml
name: judge
on:
  workflow_run:
    workflows: [signal]
    types: [completed]
permissions:
  checks: write
jobs:
  judge:
    runs-on: ubuntu-latest
    environment: main
    steps:
      - id: app-token
        uses: actions/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510 # v3.3.0
        with:
          client-id: ${{ vars.KEEPER_APP_CLIENT_ID }}
          private-key: ${{ secrets.KEEPER_APP_KEY }}
          permission-checks: write
      - env:
          GH_TOKEN: ${{ steps.app-token.outputs.token }}
        run: >-
          gh api --method POST "repos/${{ github.repository }}/check-runs"
          -f name=Gate -f head_sha="${{ github.event.workflow_run.head_sha }}"
          -f status=completed -f conclusion=success
```

4. Owner merges that fixture, then agent opens PRs to `main` and `epic/1`, queues the `main` PR, approves one from a phone, removes the signal on a test branch, and inspects run refs, workflow copies, and check authors.
5. **Pass:** both bases and a `merge_group` SHA receive the keeper-authored fixed `Gate`; the `main` judge mints the keeper credential; no PR copy receives its key; removing the signal is observed as a missing run for `A8`.
6. **Fail / fallback:** the owner allows `pull_request_target` only for that exact signal workflow path on the Actions policy page named for `K2` in Context part 08, then repeats the probe. If it fails again, park `S4A`, `S4B`, `S5`, and all of `S6A` to `S6D` except `S6D-F`; every other Stage 6 task is blocked by stage 5. With the owner's yes, follow Epic resume step 12 as "stop after stage 3". No task ACs need editing for the owner-repair-and-rerun attempt.

#### A12: Apps and environment on intended accounts

1. Create and install agent and keeper manifests on fresh organization and personal accounts; read permissions back. While the organization-owned test App is still private, open its public page from the personal account and record whether it offers Install; then open its Advanced page and record the exact name of the action that makes it public.
2. Attempt `main`-only environment access from a non-`main` branch.
3. **Pass:** free installation, exact permissions, and `main`-only secret isolation work on both account kinds. **Fail / fallback:** use manual App pages; any unsupported account kind remains unadopted.

#### A17: repository-secret exposure

1. Add a harmless repository-level Actions secret in the disposable repository. Push a branch workflow checking only whether the secret is set (never print or log its value).
2. **Pass / outcome:** record whether branch workflows can read repository-level secrets. **Fail / fallback:** **On** waits until the owner moves all repository-level Actions secrets to `main`-only environments.

### S4A-P2: Approval reuse and ruleset import probes

#### A7: durable own-diff approval

1. Approve a PR, update it cleanly from base (both `main` update and `sync/E`), then push an own-diff edit and repeat with automatic stale-approval dismissal off.
2. **Pass:** clean base-only updates preserve approval (or behave as recorded) while own-diff edits invalidate it. **Fail / fallback:** if base updates also void approval, the owner re-approves after base updates (Bridge `B13` fallback). Record A7 as failed whenever a clean base-only update voids approval, and apply the fresh-owner-approval and fresh-second-agent-review fallback.

#### A9: base-edit verdict reuse

1. Retarget an approved checked PR with and without a workflow edit; record head SHA, check-run IDs, review state, and merge verdict.
2. **Pass:** Gate distinguishes stale evidence accurately. **Fail / fallback:** require fresh checks and fresh review after every base change.

#### A19: ruleset import updates rather than duplicates

1. On **Settings -> Rules -> Rulesets**, export the disposable `main` ruleset JSON. Keep its `name`, `target: branch`, and `enforcement: active`; change only the merge-queue wait from `1` to `2` minutes.
2. Import the file through the same page, list rulesets, reopen the original and check the wait value, then import the same file again and check it once more.
3. **Pass:** one ruleset with the original name remains, the wait is `2` minutes after each import, and no duplicate appears. **Fail / fallback:** owner edits the named ruleset in the UI, or imports and deletes the old duplicate, or runs the printed owner command and signs out; drift checks flag duplicates.

### S5-P: Sweep and keeper release probes

#### A8: tiny sweep, update, and merge

1. Add `.github/workflows/sweep.yml` on `main` with this exact content (tests only a keeper-posted failure at an owner-supplied test head):

```yaml
name: sweep
on:
  workflow_dispatch:
    inputs:
      head_sha:
        required: false
      update_pr:
        required: false
      merge_pr:
        required: false
permissions:
  contents: write
  pull-requests: write
  checks: write
jobs:
  sweep:
    runs-on: ubuntu-latest
    environment: main
    env:
      GH_REPO: ${{ github.repository }}
    steps:
      - id: app-token
        uses: actions/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510 # v3.3.0
        with:
          client-id: ${{ vars.KEEPER_APP_CLIENT_ID }}
          private-key: ${{ secrets.KEEPER_APP_KEY }}
          permission-contents: write
          permission-pull-requests: write
          permission-checks: write
      - if: ${{ inputs.head_sha != '' }}
        env:
          GH_TOKEN: ${{ steps.app-token.outputs.token }}
        run: >-
          gh api --method POST "repos/${{ github.repository }}/check-runs"
          -f name=Gate -f head_sha="${{ inputs.head_sha }}"
          -f status=completed -f conclusion=failure
      - if: ${{ inputs.update_pr != '' }}
        env:
          GH_TOKEN: ${{ steps.app-token.outputs.token }}
          PR: ${{ inputs.update_pr }}
        run: gh pr update-branch "$PR"
      - if: ${{ inputs.merge_pr != '' }}
        env:
          GH_TOKEN: ${{ steps.app-token.outputs.token }}
          PR: ${{ inputs.merge_pr }}
        run: |
          gh pr checks "$PR" --required --watch
          gh pr merge "$PR" --squash
```

2. Owner removes the `main` merge-queue rule and enables strict up-to-date branches.
3. Create one protected standalone PR and one Epic PR (armed and unarmed in separate runs), one approved release-shaped and one dependency-shaped PR, one behind-base PR, and one conflict.
4. Approve from a phone with no session open. Dispatch `sweep.yml` with `head_sha` after removing the signal and observe its fixed failure. Restore the signal, dispatch `update_pr`, wait for `Gate` to pass on the new head, then dispatch `merge_pr` separately. Observe update, merge, and conflict output.
5. **Pass:** keeper posts the missing-signal failure, updates an approved behind PR, and merges an approved green PR without an open session; conflicts stop with the PR number. **Fail / fallback:** sweep reports only; `S5-3` keeps the `main` merge queue and strict updates stay off.

#### A10: keeper release behavior

1. Run one patch release and one Epic release with the keeper App token; compare generated notes, version bump, tag actor, tag immutability, and follow-on events.
2. **Pass:** one intended unit, correct bump, keeper-only tag, and expected events. **Fail / fallback:** keep approved release PRs and owner publish; `S5-5` shrinks to the `C12` first-push scan fix.

### S6A-L: Early Look on winzelle-projects

1. After `S6A-2` implements read-only Look, run Look twice against `wianvdm/winzelle-projects` without writing anything there.
2. Commit public counts and names of issues, rulesets, workflows, and unreadable fields to `docs/overhaul/conversion/look.md`. Send any secret names to the owner in chat only, never in repository files.
3. **Pass:** identical output across both runs, zero writes. **Fail / fallback:** any blocker lacking a design answer revises `S6A-3` through `S6A-6`, or parks `S6C` only.

### S6B-P: Keeper reads and pinned action probes

#### A18: keeper read access for drift

1. Read every desired-state field (`rulesets`, branch settings, environment protections) using the keeper's read-only token and record `403`/`404` responses by field.
2. **Pass:** every field compares cleanly or is flagged unreadable. **Fail / fallback:** named unreadable fields require explicit owner verification, never `match`.

#### A15: pinned action reachability

1. Clear the disposable Actions cache and run the pinned public reusable workflow on Windows, macOS, and Linux.
2. **Pass:** all three platforms resolve the action. **Fail / fallback:** vendor a protected copy under `.groundwork/**` and record which distribution is used.

### S6C-1: Conversion rehearsal (**hard**)

1. First verify that `wianvdm/winzelle-projects#129` is closed (hard entry check; if open, `S6C` waits). Ask the owner about `wianvdm/winzelle-projects#90` if it is still open.
2. Owner creates a disposable copy of `winzelle-projects` on the personal account with no deploy secrets and deploy workflows disabled.
3. Agent adds sample issues (untyped, with parent, with project labels), then runs Look, install PR, On rules, one issue pick-up (adding headings around original text), and the exported rollback test, twice.
4. **Pass:** after every step, the issue export is byte-identical for all issues except the picked-up one, and rollback restores exported rulesets, labels, and settings cleanly. **Fail / fallback:** make zero changes to real `winzelle-projects`; fix the defect in `S6A` via a new standalone issue, or park `S6C`.
