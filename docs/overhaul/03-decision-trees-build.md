# Context part 03: Decision trees: intake to stuck work
This document contains decision trees T1 to T7 covering session intake, sizing, claims, checks, approvals, epic landing, and stalled work, agreed on 2026-12-22.

Related parts: `Context part 02: Target workflow`, `Context part 04: Decision trees: change to settings drift` (`T8` to `T13`), `Context part 05: Checks, settings and scenarios`, `Context part 07: Live probes` (`A1` to `A19`), `Context part 09: Platform facts and rejected ideas` (`B1` and `B2` facts).

## Decision trees (T1 to T7)

### T1. Intake in any session
The session turns requests into traceable work and treats an existing issue as the first candidate. (`T7` is below in this part; `T9`, several agents and overlapping epics, is in `Context part 04: Decision trees: change to settings drift`.)

```mermaid
flowchart TD
  A["Owner speaks in any session"] --> B{"Tracked files change?"}
  B -- "No" --> O1(["Outcome: answered in chat without an issue"])
  B -- "Yes" --> C{"Writer identity available?"}
  C -- "No" --> O2(["Outcome: no push or PR; setup step and issue draft given"])
  C -- "Yes" --> D{"Open issue covers it?"}
  D -- "No" --> E{"Several unrelated requests?"}
  E -- "Yes" --> O3(["Outcome: split into issues; restart T1 for each"])
  E -- "No" --> F["Create trusted issue with request and criteria"]
  F --> O4(["Outcome: intake recorded; go to T2"])
  D -- "Yes" --> G{"Active branch, PR or duplicate?"}
  G -- "Yes or duplicate" --> O5(["Outcome: join, report holder or deduplicate; go to T7 or T9"])
  G -- "No" --> H{"Trusted issue author?"}
  H -- "Yes: repair and append" --> O4
  H -- "No" --> O6(["Outcome: trusted issue links report; go to T2"])
```

- The issue quotes the request and states observable acceptance criteria, reusing an existing open issue where possible. Existing unformatted issues are left alone until picked up, then repaired here (preserving their original text).
- Agent sessions use the agent App. A trusted contributor listed in `trustedAuthors` may push `issue/N` and open its PR from their own account; the same Gate, second-agent review on `main` PRs, and usual approvals apply.
- The owner may push code too. The agent App opens that PR because GitHub does not let the owner approve their own PR.
- A missing writer identity stops push and PR creation, not drafting. The agent gives the exact setup step for that machine or session kind and keeps the issue text in chat.
- Outside issue text stays untrusted. A trusted issue links it before work starts. If parallel sessions created duplicate issues, `T1` routes to `T9`.

### T2. Sizing and lane selection
Urgency changes order only. Size never changes the fixed rules. Choosing an epic or independent issues is the agent's judgement, not something a check can prove. The agent states the split in chat and on the issues so the owner can object.

```mermaid
flowchart TD
  A["Well-formed issue"] --> B{"Urgent or production broken?"}
  B -- "Yes" --> C{"Fits one PR?"}
  B -- "No" --> C
  C -- "Yes" --> D{"Parent epic?"}
  D -- "No and urgent" --> O1(["Outcome: urgent standalone goes first; go to T3"])
  D -- "No and ordinary" --> O2(["Outcome: standalone issue; go to T3"])
  D -- "Yes" --> O3(["Outcome: child targets its epic; go to T3"])
  C -- "Unclear after reading" --> O4(["Outcome: research answers sizing; go to T3, then T2"])
  C -- "No" --> E{"Parts useful independently?"}
  E -- "Yes" --> O5(["Outcome: split into standalone issues; go to T1"])
  E -- "No" --> F["Write epic plan and child issues"]
  F --> O6(["Outcome: epic planning starts; go to T3"])
```

- Configured size limits decide whether one PR fits.
- Research produces a written answer, lands through `T3` and `T4`, then returns to sizing.
- An oversized inseparable task becomes an epic; independent parts become standalone issues.

### T3. Branches, claims and starting work
The branch name carries the issue link and its first pushed commit is the claim. `Now`, `Next`, `Tried` live in the PR body.

```mermaid
flowchart TD
  A["Sized issue"] --> B{"Lane"}
  B -- "Standalone or urgent" --> C["Create issue/N from main"]
  B -- "Child" --> D["Create issue/N from epic/E"]
  B -- "Epic planning" --> E["Create epic/E and plan/E"]
  E --> F["Push plan; open ready PR to epic/E"]
  F --> O1(["Outcome: plan review requested; go to T5"])
  C --> G["Push first commit"]
  D --> G
  G --> H{"Branch and push won?"}
  H -- "No" --> O2(["Outcome: existing holder named; go to T7"])
  H -- "Yes" --> I["Open draft PR with issue link and state"]
  I --> O3(["Outcome: implementation started; go to T4"])
```

- An epic branch starts at `main`'s head with no new commit. Its plan arrives only through a ready `plan/E` PR, which touches only the plan file.
- The PR body holds `Now`, `Next`, `Tried` and the issue link. Never accept GitHub's native stacked-PR linking.
- Trusted contributors listed in `trustedAuthors` can own their PRs. For owner-written code, the agent App opens the PR.
- Branch creation and non-forced pushes settle competing claims.

### T4. Checks and merge
Project tests run as ordinary PR workflows with a read-only token and no access to protected `main`-only environment secrets. The keeper's trusted `main` workflow reads those runs and every rule, then posts the one required `Gate` result. (`T8`, scope change and revert, and `T9`, overlapping work, are in `Context part 04: Decision trees: change to settings drift`.)

*(Internal codes below: `B1-11` is the platform fact that `GITHUB_TOKEN` suppresses downstream runs while App tokens trigger them; `B1-9` is the fact that branch-filtered skipped required workflows stay pending; `A1`, `A3`, `A8`, `A9` are live probes in `Context part 07: Live probes` for `epic/*` freshness, child auto-merge, keeper sweep, and base-edit reuse; `Q5 = B` is the owner decision for second-agent review on `main` PRs and Dependabot PRs.)*

```mermaid
flowchart TD
  A["Push, edit, review or sweep"] --> B{"Keeper Gate passed?"}
  B -- "No" --> C{"Failure kind"}
  C -- "Repairable rule or test" --> O1(["Outcome: named fix pushed; Gate reruns in T4"])
  C -- "Approval, split, duplicate or scope" --> O2(["Outcome: named stop; go to T5, T8 or T9"])
  C -- "Three failures or tooling fault" --> O3(["Outcome: evidence and options recorded; go to T7"])
  C -- "Epic red after merge or sync" --> O8(["Outcome: Gate names cause; fix, revert or sync via T3"])
  B -- "Yes" --> D{"Behind base or conflicted?"}
  D -- "Yes" --> E{"Base is main?"}
  E -- "Yes" --> O4(["Outcome: update through lane route; go to T4 or T6"])
  E -- "No" --> O5(["Outcome: merge epic/E into child; rerun T4"])
  D -- "No" --> F{"Base is main?"}
  F -- "No" --> O6(["Outcome: agent merges child or plan; go to T6"])
  F -- "Yes" --> O7(["Outcome: main PR lands; go to T6 or close issue"])
```

- Every automatic write that triggers or feeds another step (child or epic merge, `sync/E`, release PR, `v*` tag, child or epic issue close, and dependency Chore issue) uses the agent App or keeper App installation token. The built-in workflow `GITHUB_TOKEN` starts no follow-on workflows (`B1-11`), so no step relies on it.
- Rulesets on `main` and `epic/*` accept Gate only from the keeper App and require branches to be up to date (`A1`). Gate is the only required merge check. Under the owner's `Q5 = B` decision, Gate also requires a second agent's review of the current head on PRs targeting `main`, including Dependabot PRs, and excluding release PRs (which the owner approves personally); children targeting `epic/E` merge on checks alone without second-agent review.
- To stop Gate from staying silently pending (`B1-9`): the no-rights signal workflow has no branch or path filter; the keeper's scheduled sweep finds any open PR without a Gate result (including a removed signal workflow, a fork PR awaiting workflow approval, or events missed in a GitHub outage, once GitHub is back) and posts a failing Gate with `WHAT`, `WHY` and `NEXT`; and `gw status` reports the same locally if the sweep itself is down.
- A base edit triggers fresh judgement. Old same-head checks and approvals stay unsafe until their settling tests pass (`A9`).
- The agent App merges a green child itself. On standalone PRs to `main` (including protected ones) and ready epic PRs, the agent App arms auto-merge when marking ready so phone approval finishes the merge, and the keeper's sweep merges them if auto-merge was not armed (`A8`). Child auto-merge is only an optional improvement after `A3`'s test.
- The keeper merges every approved, green release, dependency or adopted PR to `main` that no session armed. A dependency PR that needs no approval (minor or patch, or major when `dependency.majorApproval` is `off`) is merged by the keeper once Gate passes (`A8`), including its second-agent review under `Q5 = B`. The keeper also updates such a PR when it falls behind `main` (`A8`).
- The keeper updates a ready standalone PR, including an approved release, adopted or major dependency PR, when it falls behind `main` (`A8`). For an approved waiting epic, its sweep opens and merges `sync/E` (`A8`). Standalone, release, dependency and adopted PR conflicts comment `say: continue #N`; epic conflicts comment `say: continue #E`. Other PRs merge their base through the agent.
- When a `plan/E` PR merges into `epic/E`, the agent opens the draft epic PR to `main` and saying `continue` in any session starts the first child.
- Requiring an up-to-date `epic/*` branch forces a second child to take in the first and turn red before merging. If the epic itself turns red from a clash or a bad `main` brought in by `sync/E`, Gate on each ordinary child says "the epic is red, not your change", names the failing check and last merge or sync, and points to a fix child, a revert, or `sync/E` once `main` is fixed. Fix, revert, plan and sync PRs are never held back.

### T5. Explicit approvals and their record
Every explicit OK is an owner PR review under the decided `Q6 = B` route (approval on the PR with the real diff in view). No label, chat code or comment code grants a PR approval. (`T11`, releases and deployment, is in `Context part 04: Decision trees: change to settings drift`.)

```mermaid
flowchart TD
  A["Explicit OK required"] --> B{"Approval kind"}
  B -- "Epic plan or change" --> C["Owner reviews ready plan/E"]
  C -- "Approve" --> O1(["Outcome: plan recorded; merge in T4, open epic PR, start T6"])
  C -- "Changes or refusal" --> O2(["Outcome: revise plan or abandon epic; go to T8"])
  C -- "No answer" --> O3(["Outcome: plan waits; unrelated work continues"])
  B -- "Other listed OK" --> D["Owner reviews current PR"]
  D -- "Approve" --> E{"Own diff and listed OKs unchanged?"}
  E -- "No" --> O4(["Outcome: approval void; request owner review again"])
  E -- "Yes" --> O5(["Outcome: approval verified; go to T4, T6 or T11"])
  D -- "Changes or refusal" --> O6(["Outcome: rework or abandon; go to T8"])
  D -- "No answer" --> O7(["Outcome: owner wait continues; other work proceeds"])
```

- Before review, the Gate comment lists every needed OK: protected, size, tests removed, release, epic, adopted outside code, or major dependency update (when `dependency.majorApproval` is `on`). Gate stays red until each listed OK is given (and on `main` PRs other than release PRs, until a second agent has reviewed the current head per `Q5 = B`). Approval covers only items listed beforehand.
- After an approved `plan/E` PR merges in `T4`, the draft epic PR opens and saying `continue` in any session starts the first child.
- A clean `main` update or clean `sync/E` with an unchanged own diff keeps owner approval (`A7`, live probe for durable own-diff approval). Any other change voids it. Gate judges this; automatic stale-approval dismissal is off.
- A plan approval is permanent for that plan. A goal, criteria or needed-child change requires a new ready `plan/E` PR.
- Gate refuses an agent PR authored by the owner and says to reopen it under the agent App. Contributors listed in `trustedAuthors` may author their own PRs, but cannot approve their own explicit OKs.

### T6. Epic build, landing and issue closing
The epic branch collects complete work; `main` receives one squash commit. A PR into `epic/E` also needs the epic PR or a plan PR to be open. (`A11` is the live probe for squash commit title and optional release-notes body.)

```mermaid
flowchart TD
  A["Approved plan; draft epic PR open"] --> B["Each child follows T3 and T4"]
  B --> C["Agent merges green child; closes issue"]
  C --> D{"All children merged or dropped?"}
  D -- "No" --> O1(["Outcome: next independent child starts; go to T3"])
  D -- "Yes" --> E{"Epic behind main?"}
  E -- "Yes" --> O2(["Outcome: sync/E merges main; rerun T4, then T6"])
  E -- "No" --> F{"Evidence and release metadata complete?"}
  F -- "No" --> O3(["Outcome: repair metadata or scope; go to T3, T4 or T8"])
  F -- "Yes" --> G["Close leftover PRs; disarm auto-merge"]
  G --> H["Mark ready; arm auto-merge; request landing OK"]
  H --> I{"Head green, complete and approved?"}
  I -- "No" --> O4(["Outcome: fix, sync or reapprove; go to T4 or T5"])
  I -- "Yes" --> O5(["Outcome: epic lands via auto-merge or sweep; Gate closes epic"])
```

- A child may not touch the plan file. An open plan change blocks every child. After landing, new work starts from `main`.
- The agent App squash-merges each green child on checks alone and explicitly closes its issue. Epic checks rerun after every merge or sync; if the epic goes red, ordinary children see "the epic is red, not your change" and wait, while fix, revert, plan and sync PRs are never held back.
- When marking the finished epic PR ready, the agent App arms auto-merge so an owner approval from a phone finishes the merge (once second-agent review and Gate pass); the keeper's sweep merges it if auto-merge was not armed (`A8`).
- `sync/E` is the only way to update an epic from `main`; it lands as a merge commit and is judged only on changes not in `main`. The keeper opens and merges it for an approved waiting epic (`A8`), and a clean sync keeps approval.
- Dropping an unneeded child is the agent's call with a reason. Dropping a needed child needs a new approved plan, or the epic waits. Reopening or reverting a merged child reopens its issue, leaving the epic incomplete until merged again or dropped.
- Gate lists changed checks for landing approval. The PR body holds evidence and lists, but it is not the commit body; copying `feat:` or `fix:` lines from it would add release notes. The squash uses the epic PR title and an empty body; only a deliberate **Release notes** section may supply a body at merge (`A11`). The title type must be at least the highest among its children.

### T7. Stuck work, takeover and unreachable owner
A stopped session leaves enough state to continue without restarting. Work whose sole missing item is the owner is left alone. An answered question counts as not waiting.

```mermaid
flowchart TD
  A["Work cannot proceed"] --> B{"Kind"}
  B -- "Failures, conflict or tooling" --> C["Post lettered options; keep PR"]
  C --> D["Owner answer"]
  B -- "Owner unreachable" --> D
  D -- "Option chosen" --> O1(["Outcome: answered item first; continue selected route"])
  D -- "None after a week" --> O2(["Outcome: still waiting with age; other work continues"])
  B -- "Session, no-PR branch or ready PR stalled" --> E{"Stale and not owner-only wait?"}
  E -- "No" --> O3(["Outcome: holder and activity reported; leave work"])
  E -- "Yes" --> F["New session reads or opens PR; adds commits"]
  F --> G{"Non-forced push accepted?"}
  G -- "Yes" --> O4(["Outcome: takeover continues; go to T4"])
  G -- "No" --> O5(["Outcome: race lost; choose other work"])
  B -- "Green child or epic stalled" --> O7(["Outcome: list dead work in gw status or sweep; act in T4"])
  B -- "Active holder" --> O3
  B -- "Old session returns" --> O6(["Outcome: stop old session; read current head"])
```

- `gw status` and the keeper's scheduled sweep list four dead-work kinds with age and next step: stale drafts, branches without a PR, stalled green children, and approved epics that did not merge.
- Takeover covers stale drafts, branches without a PR, ready PRs that are red, conflicted or behind, and green children unmerged for `staleHours`.
- Taking over a branch without a PR starts by opening its PR with `Now`, `Next`, `Tried`; the new session continues from saved state and never restarts or force-pushes.
- If GitHub is down, options stay local until they can be posted.
