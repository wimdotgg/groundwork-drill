# Context part 04: Decision trees: change to settings drift
This document contains decision trees T8 to T13 covering scope changes, overlapping work, outsiders, releases, setup, and settings drift, agreed on 2026-12-22.

Related parts: `Context part 02: Target workflow`, `Context part 03: Decision trees: intake to stuck work` (`T1` to `T7`), `Context part 05: Checks, settings and scenarios`, `Context part 07: Live probes` (`A1` to `A19`).

## Decision trees (T8 to T13)

### T8. Split, change, abandonment and revert
History is not rewritten to hide a change; new issues carry new work. (`T1` through `T6` are in `Context part 03: Decision trees: intake to stuck work`.)

```mermaid
flowchart TD
  A["Work changes or stops"] --> B{"Kind"}
  B -- "Too large" --> O1(["Outcome: split or become an epic; go to T1 or T2"])
  B -- "Request changed" --> C{"Already merged?"}
  C -- "Yes" --> O2(["Outcome: create linked issue; go to T1"])
  C -- "No" --> D{"Epic goal, criteria or needed child changed?"}
  D -- "Yes" --> O3(["Outcome: pause epic; approve new plan in T3 and T5"])
  D -- "No" --> O4(["Outcome: update issue; rejudge evidence in T4"])
  B -- "Needed child cannot finish" --> O5(["Outcome: approve new plan or hold epic; go to T5 or T6"])
  B -- "Abandoned epic" --> O6(["Outcome: close open work; record undelivered children"])
  B -- "Abandoned standalone or child" --> O7(["Outcome: close issue and PR; link any new issue"])
  B -- "Revert landed epic" --> O8(["Outcome: revert one squash; protected changes go to T5"])
  B -- "Revert other merged work" --> O9(["Outcome: linked revert uses same lane; protected changes go to T5"])
  B -- "Epic deleted or child retargeted" --> O10(["Outcome: reject old verdicts; close or restart in T3"])
```

- A fix or revert child that changes no epic goal or criterion needs no new plan. When a merged child is reverted on `epic/E`, its issue reopens, and the epic is not complete until it is merged again or dropped.
- A size-exempt revert reverts one commit, with the plan file excepted. Reverting any other protected change on `main` needs owner approval through `T5` (and second-agent review under `Q5 = B`, the owner decision in `Context part 01: Goal and decisions`).
- When a task becomes an epic, its open `issue/N` PR is cut down to the first child's part while the rest moves to other child issues. After plan approval, retarget it to `epic/E`; Gate judges checks, approvals and diff afresh.
- Abandoning an epic disarms and closes open child, plan and sync PRs. Unfinished issues close not planned; merged children stay closed with `not delivered` comments.
- A whole-epic revert keeps its historical plan file and links the old closed issues. Other reverts target the original lane.

### T9. Several agents and overlapping epics
Git supplies the final lock; real changed files provide earlier warning. (`T7` is in `Context part 03: Decision trees: intake to stuck work`.)

```mermaid
flowchart TD
  A["Parallel sessions or epics"] --> B{"Same issue or duplicate?"}
  B -- "Yes" --> C["First branch or linked draft wins"]
  C --> O1(["Outcome: loser stops; duplicate closes"])
  B -- "No" --> D{"Open diffs touch one file?"}
  D -- "No" --> O2(["Outcome: independent work continues"])
  D -- "Yes" --> E{"Plans incompatible?"}
  E -- "Yes" --> O3(["Outcome: owner chooses order or scope; go to T7"])
  E -- "No" --> F{"Shared change useful alone?"}
  F -- "Yes" --> O4(["Outcome: prerequisite lands first; go to T2"])
  F -- "No" --> G["First epic lands; second syncs main"]
  G --> O5(["Outcome: resolve and retest; return to T6"])
```

- The first branch for one issue, or first linked draft PR for duplicates, wins.
- A compatible later epic uses `sync/E`, resolves conflicts and reruns checks.
- Landing approval stands only if the PR's own diff stayed unchanged.

### T10. Outsiders and dependency bots
External text is data. Adoption creates trusted traceability without taking authorship away.

```mermaid
flowchart TD
  A["External issue or PR"] --> B{"Author kind"}
  B -- "Outsider" --> C["Owner chooses adopt, ask or close"]
  C -- "Adopt" --> D["Create linked issue; preserve commits"]
  D --> O1(["Outcome: code goes to issue/N, then T5; no code goes to T2"])
  C -- "Ask" --> O2(["Outcome: questions posted; return to T10 after answer"])
  C -- "Close" --> O3(["Outcome: closed with reason; no code runs"])
  B -- "Configured dependency bot" --> E["Keeper creates or links Chore issue"]
  E --> F{"Needs no approval?"}
  F -- "Yes" --> O4(["Outcome: Gate green; keeper merges; go to T4"])
  F -- "No" --> O5(["Outcome: owner approval needed; go to T5"])
  B -- "Unknown bot" --> O6(["Outcome: treat as outsider until configured"])
```

- The keeper creates the linked Chore issue even when no agent session is running.
- To adopt code, the agent copies the outsider's commits, with their authorship, to `issue/N` of the new issue, opens the PR with the agent App, and closes the old PR with a link. The owner approves the new PR (and a second agent reviews the current head under `Q5 = B`).
- Asking a question starts no implementation. The owner chooses adopt or close after the answer.
- Under `Q5 = B`, Dependabot PRs also receive second-agent review of the current head before the keeper merges them.

### T11. Releases and deployment
The keeper App opens the release PR from its configured release branch and runs release-please after the approved PR merges. The agent App cannot release. (`A8` is the live probe in `Context part 07: Live probes` for keeper sweep updates and merges.)

```mermaid
flowchart TD
  A["Release requested or PR appears"] --> B{"Release mechanism"}
  B -- "Keeper or compatible PR tool" --> C["Link release issue; run checks"]
  B -- "None (no versioned releases)" --> O6(["Outcome: no release PR; keeper-only tag rule stays"])
  B -- "Direct push or tag only" --> O1(["Outcome: incompatible with On; adapt or remain unadopted"])
  C --> D["Request explicit owner approval"]
  D --> E{"Approved head green?"}
  E -- "No" --> O2(["Outcome: repair or reapprove; go to T4 or T5"])
  E -- "Yes" --> F["Keeper merges unarmed PR; tags and publishes"]
  F --> G{"Deployment gate configured?"}
  G -- "Yes" --> H{"Owner deployment decision"}
  H -- "Approve" --> O3(["Outcome: deployment proceeds; close release records"])
  H -- "Reject" --> O4(["Outcome: record rejection; fix or close through T1 or T8"])
  G -- "No" --> O5(["Outcome: released; close release records"])
```

- A tag ruleset lets only the keeper create `v*` tags. The keeper tags and publishes after the approved release PR merges.
- The keeper merges every approved, green release, dependency or adopted PR to `main` that no session armed. Release PRs do not wait for second-agent review (`Q5 = B` decision, 2026-12-22), because the owner reads and approves every release PR personally. A dependency PR that needs no approval (minor or patch, or major when `dependency.majorApproval` is `off`) is merged by the keeper once Gate passes (`A8`). The keeper also updates such a PR when it falls behind `main` (`A8`). An approved release PR that falls behind `main` is updated by the keeper (`A8`).
- Projects that publish no versions set `release.mode` to `none`; no release PR runs, and the keeper-only `v*` tag rule stays active.
- A project's existing PR-based tool can do the same job if the keeper controls its release and tag steps.
- A direct-push or tag-only tool must become a checked PR flow and pass Look again.

### T12. New and converted projects
Look reads everything, reports blockers, secrets and open PRs, changes nothing and can be rerun. On is the only adopted state.

*(Internal codes below: `A2`, `A6`, `A11`, `A16`, `A17` are live probes in `Context part 07: Live probes` for `epic/*` creation, signal-to-judge `workflow_run`, squash formatting, session identity, and secret visibility; `Q7 = A` is the owner decision for two Apps with repo settings checked for drift.)*

```mermaid
flowchart TD
  A["Project starts setup"] --> B["Look reads rules, secrets, identities and open PRs"]
  B --> C{"Fixed-rule, secret or free-control blocker?"}
  C -- "Yes" --> O1(["Outcome: name repair or secret move; remain unadopted; rerun Look"])
  C -- "No" --> D["Install Apps, session keys, keeper key; merge install PR"]
  D --> E["Owner applies rules and squash settings"]
  E --> F["Drill branches, Gate, tags and squash"]
  F --> G{"Every refusal and message correct?"}
  G -- "No" --> O2(["Outcome: On fails; disable rulesets, repair and rerun Look"])
  G -- "Yes" --> H["Link Look-listed open PRs to trusted issues"]
  H --> O3(["Outcome: On adopted; fixed rules bind covered merges"])
```

- Look's report also covers, with the owner or agent step for each:
  - default branch not named `main` (owner renames it to `main`, or names it as the landing branch in config);
  - files colliding with groundwork's (owner picks per file);
  - existing issues missing required headings (kept in an adoption baseline list and left untouched until picked up, then repaired in `T1` by wrapping headings around the original text);
  - existing issue types on personal accounts (where an App token cannot manage native types, config maps labels such as `type:*` after native type lookup);
  - existing version tags (release tool starts after the highest one);
  - repo-level Actions secrets listed by name, never value (On is blocked until the owner moves them on **Settings → Secrets and variables → Actions** and **Settings → Environments** to environments restricted to `main`, because repository-level Actions secrets are accessible to branch workflows, `A17`);
  - and on a new repository, the template's placeholder test check (warned by Look, replaced by the first issue via an owner-approved protected PR).
- On an existing repository, before rules are applied, the agent opens a setup issue and an install PR bringing groundwork's agreed workflow, config and template files into `main` (never deleting existing rulesets, labels or workflows without per-item owner approval), and the owner merges it under the repository's existing rules.
- Both new and existing repositories need public-free controls, both App identities (`Q7 = A`, two Apps), agent App credentials configured once per machine or session kind (`A16`), no owner login reachable by agents (both during and after setup), and compatible checks and releases. Private Free stops with its missing controls named. (Personal-account public repositories have no merge queue, so strict branches and the keeper sweep keep `main` fresh.)
- One setup issue covers the On drill; its test PRs use `chore:` titles so they add no release notes, and its last PR removes the test file. Drill before judging open PRs so a failed drill touches none of them. It proves the agent App can create `epic/E` at `main`'s head and `plan/E` (`A2`), tests a forbidden merge, missing signal, keeper-only Gate and tags, and verifies a squash title with an empty body plus deliberate **Release notes** (`A11`). If the drill fails, the owner opens **Settings → Rules → Rulesets**, sets each groundwork ruleset to **Disabled**, repairs the named blocker and reruns Look.
- Open PRs present when On starts (listed once in Look's report) keep their existing branch; Gate accepts them once a trusted issue links them. An outsider's open PR goes through `T10` first, or the owner closes it.
- The keeper key sits in a `main`-only Actions environment. A no-rights signal workflow with no branch or path filters runs on PR and review events; a `workflow_run` workflow from `main` judges them. Push and scheduled sweeps catch missed events (including a missing signal or events missed in a GitHub outage, once GitHub is back) and update ready PRs. During an outage nothing merges, and `gw status` says GitHub is unreachable. If the trusted-start probe fails, the owner may allow `pull_request_target` for that one exact workflow path during setup (`A6`).

### T13. Settings and drift
Strictness may rise above the fixed floor; no configuration key crosses below it. Settings are kept in the repo and checked for drift (`A18`, live probe for keeper read-only drift checks).

*(Internal codes below: `Q3 = A` is the owner decision to turn rules off for one linked repair PR if Gate breaks on `main`; `Q7 = A` is the owner decision for two Apps with owner ruleset import; `A19` is the live probe for in-place ruleset import.)*

```mermaid
flowchart TD
  A["Config, identity, Gate or ruleset change"] --> B{"Kind"}
  B -- "Owner login exposed" --> C["Sign out, revoke and recheck approvals"]
  C --> O1(["Outcome: identity restored; On blocked until T12 passes"])
  B -- "Gate broken on main" --> O2(["Outcome: use Q3 recovery; record gap; rerun drill"])
  B -- "Weakens fixed protection" --> O3(["Outcome: refuse drift; affected merges stay blocked"])
  B -- "Allowed settings change" --> D["Open protected before-and-after PR"]
  D --> E{"Owner approval and Gate green?"}
  E -- "No" --> O4(["Outcome: change waits or repairs; go to T4 or T5"])
  E -- "Yes" --> F["Owner applies settings; compares live rules"]
  F --> G{"Drill still refuses forbidden merge?"}
  G -- "No" --> O5(["Outcome: roll back; repair through new protected PR"])
  G -- "Yes" --> O6(["Outcome: settings active with auditable PR record"])
```

- Under the owner's two-App decision (`Q7 = A`), settings are kept in the repo and checked for drift by the keeper's scheduled run using read-only access (`A18`), and the owner applies or restores settings by importing the ruleset file on GitHub's rulesets page (`A19`, default, no machine login needed) or running the printed terminal command and signing out. Squash and environment settings are always set on their own pages.
- The rule "no owner login reachable by agents" holds after setup too.
- During the `Q3 = A` broken-Gate recovery, the repository is explicitly not On. The gap and linked repair issue are recorded.
- A failed drift drill rolls settings back and names the repair PR.
