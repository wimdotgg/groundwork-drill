# Context part 02: Target workflow
This document describes the target workflow overview, owner waiting points, design questions and decisions, effort comparison, and two-App model agreed on 2026-12-22.

Related parts: `Context part 01: Goal and decisions`, `Context part 03: Decision trees: intake to stuck work`, `Context part 04: Decision trees: change to settings drift`, `Context part 05: Checks, settings and scenarios`, `Context part 07: Live probes`, `Context part 09: Platform facts and rejected ideas`.

## The workflow on one page

```mermaid
flowchart LR
  A["Request in any session"] --> B{"Repository change?"}
  B -- "No" --> O1(["Outcome: answered without an issue"])
  B -- "Yes" --> C["Issue before edits"]
  C --> D{"Standalone or epic?"}
  D -- "Standalone" --> E["Checks and required approval"]
  D -- "Epic" --> F["Plan, children, landing"]
  E --> O2(["Outcome: merged to main; issue closed"])
  F --> O3(["Outcome: whole epic merged; issues closed"])
```

- You ask in any session, and the agent writes an issue before changing tracked files.
- Small work goes straight to `main` once project tests, the rule-checker, and (per the owner's `Q5 = B` decision) a second agent's review of the current head pass.
- Big work is an epic: parts collect on a separate branch (`epic/E`), children merge on checks alone, and `main` gets all of it or none after landing approval and second-agent review.
- You are asked for setup, epic plans, finished epics, protected files, exceptions, releases, outside work, big updates, and when the agent is stuck.
- Every stop says what failed, why it failed, and the exact next step to take.
- One separate **keeper** App posts the **Gate** rule-check from `main`, so PR branch workflows cannot post an authoritative Gate pass.
- Three rules never switch off: every merge has an issue, checks pass, and agents never approve their own exceptions.
- Setup has two stages (**Look** checks safely, **On** enforces rules) and runs on free public GitHub.

Terms used below: **Gate** is the single required merge check; **keeper** is the second GitHub App (separate bot identity) that posts Gate from `main` and publishes releases; **Look** is read-only preflight; **On** is full enforcement; a **PR** (pull request) is a proposed change.

## What needs you

A ruleset is GitHub's server-side branch or tag rule. `CODEOWNERS` names who must review protected paths. A check is an automated pass/fail result required before merge.

*(Note on internal probe and question codes used below: `Q3`, `Q5`, `Q7` refer to the owner design questions in the next section; `A18` and `A19` refer to the live platform probes in `Context part 07: Live probes` for keeper read-only drift checks and in-place ruleset import, respectively.)*

| What is waiting | Why | Exact owner step | What carries on meanwhile |
| :-- | :-- | :-- | :-- |
| First setup or switch to On | Only the owner may install the Apps, store keys, merge the existing-repo install PR and apply rules | Open the printed GitHub pages, create and install the agent and keeper Apps (plus the admin App if `Q7` chose three, though `Q7 = A` chose two), give each machine or session kind its agent App key once, put the keeper key in the `main`-only Actions environment, move any repo-level secrets there, merge any install PR, then import the ruleset file on GitHub's rulesets page (`A19`) (or run the printed command and sign out) | Existing work stays unchanged during Look |
| On drill failed | The rules did not block a forbidden test merge or tag, and must be paused before judging open PRs | Open **Settings → Rules → Rulesets**, set each groundwork ruleset to **Disabled**, repair the named blocker and rerun Look | Existing open PRs were not touched; non-groundwork work continues |
| Epic plan on its ready `plan/E` PR | An epic needs an explicit OK before implementation | Read the plan-only PR, open **Review changes**, choose **Approve**, or request changes; after answering, say `continue` in any session | Unrelated issues; no child implementation |
| Standalone PR touching a protected path | The owner owns that risk | Open the requested review, inspect the current diff, **Approve** | All independent work |
| Finished epic PR | The whole epic needs an explicit landing OK; this is also the one protected-change review | Read the plan, evidence, protected-file list, changed-check list and diff, then **Approve** the current head | Other issues and epics; other children if any remain |
| Exception to size or integrity rules | Agents cannot approve their own exceptions | Read the named exception and **Approve**, or request a split or repair | Independent work; this PR stays blocked |
| Release PR | Releases need an explicit OK (the owner reviews and approves these personally, without second-agent review) | Review generated notes and version, then **Approve** | Development continues |
| Existing deployment approval | The project already requires a person for deployment | Open the run, choose **Review deployments**, then approve or reject | Other development and releases not yet deploying |
| Outside contribution proposed for adoption | Its code and text are untrusted until adopted | Say `adopt N`, `ask N` or `close N` (a PR or an issue); after adoption, approve the new PR | Other work; the outsider need install nothing |
| Fork PR waiting for workflow approval | GitHub will not run a new outsider's checks without you | Open the PR, read its changes, choose **Approve and run workflows** | All other work |
| Major dependency update | The default policy treats a breaking update as a deliberate choice | Review and **Approve** its linked PR, or request changes | Dependency PRs that need no approval |
| Agent question after three failures or a rule conflict | The agent cannot choose within the rules | Reply with the letter of one listed option, or give a new constraint | Everything not dependent on that decision |
| Two epics want incompatible changes | The agent cannot choose between your plans | Reply with the letter of one listed order or scope | Unrelated work |
| Tooling fault or settings drift that only the owner can repair | Neither App has administration rights under the decided two-App setup (`Q7 = A`) | Follow the named settings link or secret page; import the ruleset file on GitHub's rulesets page (`A19`) (or run the printed command and sign out), then approve any repair PR | Work whose required tools still run |
| Broken Gate on `main` | The broken rule also blocks its repair PR | Follow the decided `Q3 = A` recovery: turn the affected ruleset off on the rulesets page, merge a repair PR linked to an issue, turn it on again and rerun the drill | The repository is not On during the gap; unrelated merges stay stopped |
| Owner login exposed to an agent | Sharing the owner login removes separation between author and approver | Sign out, revoke the exposed credentials, and recheck every approval given since exposure | On stays blocked until the identity boundary is restored |

Waiting items never expire into approval. An approval that finishes a merge needs nothing more. After answering a question or approving a plan, say `continue` in any session. GitHub review requests and assigned question issues are the owner inbox; `gw status` prints answered items first, dead work (stale drafts, branches without a PR, stalled green children, and approved epics that did not merge, each with age and next step), then the same waiting list in any session.

### Owner questions and settled decisions (2026-12-22)

The table below preserves all options evaluated during design along with the owner's settled 2026-12-22 decisions. Notice that for `Q5`, the owner decided **B** (keep second-agent review on PRs to `main`, including Dependabot PRs and excluding release PRs), overriding the earlier "off" recommendation.

| Question | Options | Original recommendation | Settled owner decision (2026-12-22) |
| :-- | :-- | :-- | :-- |
| **Q1.** Free private repositories lack the controls On needs. Must private repositories be supported? | **A:** public repositories for enforced On; **B:** private Free remains unadopted after Look; **C:** request a paid plan, which would change the zero-cost boundary | A, with B available during evaluation | **A:** public repositories only for enforced On |
| **Q2.** The release rule must fit projects that deploy on every merge. What is a release needing explicit OK? | **A:** versioned or tagged releases only; **B:** every merge to `main` (changes agreed answers 1 and 3: every small fix would then need your OK); **C:** every production deployment | A, while keeping any existing deployment gate | **A:** versioned or tagged releases only, keeping any existing deployment gate |
| **Q3.** A broken Gate can also block its own repair. How may the owner repair it on `main`? | **A:** turn the affected ruleset off for one linked repair PR, then on again and rerun the drill (suspends the three never-off rules for that gap, and records it); **B:** a standing owner-only bypass on PRs (breaks agreed answer 4: a merge could skip the checks at any time); **C:** no recovery route | A; the gap is explicit and the repository is not On during it | **A:** the affected ruleset off for one recorded linked repair PR, then back on and re-drilled |
| **Q4.** An unwanted epic should stop before coding, but two reviews cost owner time. Which epic approvals are required? | **A:** plan and landing for every epic; **B:** one OK, at landing, for every epic | A; an unwanted plan stops before implementation and every finished epic gets a deliberate landing OK | **A:** plan and landing approval for every epic |
| **Q5.** A second agent can review code, but adds delay and cannot review children. Should it review PRs to `main`? | **A:** off; **B:** on for PRs to `main` | A (off) | **B (overrides recommendation):** second agent reviews PRs to `main`, including Dependabot PRs, and does not review release PRs (which the owner approves personally); epic children merge on checks alone |
| **Q6.** Protected work needs an OK, but the timing changes when the owner sees real code. When is that OK given? | **B:** on the PR with the real change in view; **A:** on the issue before work starts (for epic children this breaks agreed answer 2, one review on the epic PR) | B; work may start before the OK, but cannot merge without it | **B:** approval on the PR with the real diff in view |
| **Q7.** Settings stay in the repo and are checked for drift. Should two Apps or three run them? | **A:** Two Apps: settings stay in the repo and are checked for drift by the keeper (`A18`). You apply each approved change yourself by importing a file (`A19`). Setup: no extra steps. Compromise of the agent key grants code-write access within branch rules; compromise of the keeper key grants Gate and release authority. **B:** Three Apps: settings stay in the repo and are checked for drift. A separate admin App applies each change after you approve it. Setup: 2 extra steps, and compromise of the admin key grants ruleset-disable authority | A: one App and one key fewer to look after | **A:** two Apps (agent and keeper), with settings kept in the repo and checked for drift |

## Today and this design

A step here means an issue, branch, push, PR, review, merge, close or setup action in the decision trees (`T1` to `T13` in `Context part 03: Decision trees: intake to stuck work` and `Context part 04: Decision trees: change to settings drift`). Tree decisions, automatic checks and sweeps add no step. Repairs and syncs add steps as they occur. Today's baseline counts include the owner chat ask and tool calls, while this design's tree counts cover issue, branch, push, PR, review, merge, close and setup actions.

*(Internal codes below: `A8`, `A11`, `A16`, `A19` are live probes in `Context part 07: Live probes`; `T12` is Decision tree 12 for project setup in `Context part 04: Decision trees: change to settings drift`.)*

| Measure | Today (baseline) | This design |
| :-- | :-- | :-- |
| Owner moments: standalone | 3 to 4 (ask, accept wrapper epic, close wrapper, approve if protected) | 1 (ask) plus 1 if protected |
| Owner moments: epic | 3 base (ask, accept, close) plus 1 per protected child | 3 (ask, plan, landing) however many children are protected |
| Owner moments: urgent | 2 to 3 (apply `priority:p0`, approve if protected, approve release) | 1 (ask) plus 1 if protected, plus 1 for the release OK |
| Standalone issue steps | 10 total (3 to 4 owner, 6 to 7 agent/automatic) | 1 owner ask (2 if protected) plus 6 agent/automatic tree steps (issue, branch, push, PR, merge, close) |
| Epic steps (1 / 2 / 3 children) | 18 / 27 / 36 total (9 repeated per child; 3 owner plus 1 per protected child; 15 / 24 / 33 agent/automatic without protected children) | 19 / 25 / 31 including your first ask (today 18 / 27 / 36): one step more for a one-child epic, fewer from two children on; 12 base (2 owner reviews + 10 agent/automatic) + 6 per child (agent/automatic), plus 1 initial owner ask; syncs add 4 |
| Setup: owner steps (account + repo) | 10 org-by-hand (+6 owner wizard), 7 new, 10 conversion | 4 once per account, plus 3 per new repository or 4 per conversion. First-ever new repository: 7 against today's 17. First-ever conversion: 8 against today's 20 |
| Setup: total steps | 29 organization, 18 new, 21 conversion | 4 once per account + 8 per new repo (3 owner, 3 agent, 2 automatic) or 8 core per conversion (4 owner, 3 agent, 1 automatic; +1 per Look-listed open PR) |
| GitHub Apps and settings | Three Apps and a control repository | Two Apps (`Q7 = A`: keeper + agent) and no separate admin control plane; `controlRepo` remains the kit source, with settings kept in the repo and checked for drift |
| Blocking points | 92 blocking points: reason visible in 54, partly in 17, not in 21; next step clear in 8, partly in 17, missing in 67 | Every designed block names `WHAT`, `WHY`, and `NEXT` |

**Recounted setup steps from `T12` (two-App setup, `Q7 = A`):**

- **Once per account (4 owner):** 1. Create and install agent App (`owner`); 2. Create and install keeper App (`owner`); 3. Give each machine or session kind its agent App key/token (`owner`); 4. Remove owner logins from agent sessions (`owner`).
- **Per new repository (8 steps: 3 owner, 3 agent, 2 automatic):** 1. Run Look (`agent`); 2. Store keeper key in `main`-only environment (`owner`); 3. Import ruleset file on GitHub (`A19`) or run command and sign out (`owner`); 4. Open drill issue and `chore:` drill PRs (`agent`); 5. Drill verifies refusals and squash format (`automatic`); 6. Open first issue to replace placeholder test check (`agent`); 7. Approve protected PR replacing placeholder (`owner`); 8. Merge and verify On (`automatic`).
- **Per converted repository (8 core steps: 4 owner, 3 agent, 1 automatic; +1 per open PR):** 1. Run Look and list blockers, secrets and open PRs (`agent`); 2. Resolve non-`main`/collisions and move repo-level Actions secrets to `main`-only environments (`owner`); 3. Open setup issue and install PR adding groundwork files to `main` (`agent`); 4. Merge install PR under existing rules (`owner`); 5. Store keeper key in `main`-only environment (`owner`); 6. Import ruleset file on GitHub (`A19`) or run command and sign out (`owner`); 7. Open drill issue and `chore:` PRs (`agent`); 8. Drill passes (`automatic`), then link Look-listed open PRs to trusted issues (`agent`, 1 per open PR).

The epic base count (12) is epic issue, epic and plan branches, plan push and PR, plan review (owner) and merge, draft epic PR, ready/review request, landing review (owner), epic merge and close. Each child adds 6 agent steps: issue, branch, push, PR, merge and close.

## Why two Apps

Platform facts (`B2-3` in `Context part 09: Platform facts and rejected ideas`, analyzing credential identity, workflow event propagation, and ruleset bypass) show no simpler credential keeps all properties of today's three Apps. With one App (one identity), a PR branch workflow would share the same App identity as the Gate judge and release tagger, leaving traceability, test checks, and owner release approval dependent on instruction compliance rather than platform separation. The second App, the **keeper**, is therefore required for `On`.

Moving from three Apps to two (`Q7 = A`) drops the admin App and separate admin control plane. The `controlRepo` key remains as the kit source for `kit-update`, settings, and config loading. What two Apps gives up: settings changes are no longer applied by a separate App after an approval, so the owner applies them by hand (by importing the ruleset file on GitHub, probe `A19`); and one keeper key covers both judging Gate and releasing, so compromise of that key affects both capabilities rather than one. This is acceptable because the keeper key opens only in a `main`-only Actions environment, no agent, laptop or cloud session holds it, and any PR changing that workflow requires owner `CODEOWNERS` approval. Settings remain kept in the repo and checked for drift (`A18`).

The setup steps are listed under **Today and this design** above.
