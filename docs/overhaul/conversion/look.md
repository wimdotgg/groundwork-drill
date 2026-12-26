# Early Look at winzelle-projects

First run of Look, the read-only adoption check, on `wianvdm/winzelle-projects` (#411). It changed nothing there. It is input for the adoption tasks, not evidence for the conversion, which waits for `wianvdm/winzelle-projects#129`.

## Result

**`BLOCKED`: 10 blockers, 5 fields that could not be read.** Both runs gave the same bytes.

- 3 blockers are false alarms. Look calls three workflows deploys that a push to `main` starts; none of them deploys on a push (B1 to B3).
- 7 blockers are real, and each has a task or a recorded decision that removes it (B4 to B10). No blocker is without an answer.
- `READY` is out of reach today. Without any blocker the verdict would be `NOT PROVEN`: Look found nothing wrong but could not see everything. Only the release App's own key shows where that App is installed, and GitHub refuses secret names to the agent App. The owner checks those points by hand (U1 to U5).

## How it was run

| Item | Value |
|---|---|
| Script commit | `1daeefd516e2e758c7c35ad099009224076a1b20` on `epic/334` |
| Review before the first read | [Comment review on #511](https://github.com/wimdotgg/groundwork/pull/511#pullrequestreview-6511786595), 2026-12-26T02:10:26Z, by `kimi-coding/k3.1-pro/pi`, session `01a2b015-ba78-7567-8c83-9e8d5efad389`: safe to run, two notes, nothing to fix first |
| Identity | Agent App `wimdotgg-agent`, with a token for the `wimdotgg` installation |
| Command, both runs | `node scripts/agent/token.mjs exec -- node scripts/look.mjs wianvdm/winzelle-projects --type-label type:bug=Bug --type-label type:feature=Feature` |
| Run 1 | 2026-12-26T02:14:18Z to 02:15:26Z, exit 0 |
| Run 2 | 2026-12-26T02:15:26Z to 02:16:49Z, exit 0 |
| Comparison | `cmp` found no difference; both reports have SHA-256 `3c4d84a3f315f85cf7a60b035c6549f60cd1752608167469941533c259392a56` |
| Target `main`, before and after | `e1606ee7b75f22cd6adb5bd02bbb8b0cf9569829` |

The two `--type-label` options name the only labels there that have the same name in groundwork's `issueTypeLabels`.

**Nothing changed on the target.** A snapshot at 02:14:06Z and one at 02:17:47Z are byte-identical. They hold the head of all 3 branches, the 24 open issues with labels, parent and time of last change, the 2 open pull requests with their heads, 3 rulesets, 11 workflows, 35 labels, 6 tags, 6 releases and the latest deployment. Secret names were refused with 403 both times, so that list could not be compared. Look and the snapshots send only GET requests.

## Target facts, 2026-12-26

| Fact | Recorded 2026-12-22 | Now |
|---|---|---|
| Account and visibility | personal, public | same |
| Default branch | `main` | same |
| Open issues | 24 | 24 |
| Issues with a native type | 0 | 0 |
| Issues with a parent | 22 | 22: 21 under `#129`, 1 under `#90` |
| Open Dependabot pull requests | 2 | 2: `#154` and `#155` |
| Colliding rulesets | `main` and the release tag rules | `main`, `release-tag-creation`, `release-tag-immutability` |
| Colliding workflow files | named without a list | `ci.yml`, `failure-alert.yml`, `pr-metadata.yml`, `release-please.yml` |
| Colliding templates | named without a list | `bug.yml`, `config.yml`, `pull_request_template.md`; 5 more issue forms exist only there |
| Live deployment | named without a list | `deploy-production.yml` runs when a release is published; `rollback.yml` is started by hand |

No recorded fact has changed. The lists are new.

## Blockers

| | Look says | What is true | Next step | Who |
|---|---|---|---|---|
| B1 | `failure-alert.yml` deploys on a push | False alarm. It opens and closes alert issues; "deploy" stands in its messages and in a check for the name of another workflow | Repair Look in #540; leave the workflow as it is | agent |
| B2 | `release-please.yml` deploys on a push | False alarm. It keeps the release pull request up to date; the matching text is `deployment: false` | Repair Look in #540; leave the workflow as it is | agent |
| B3 | `rollback.yml` deploys on a push | False alarm. It does change production, but only when a person starts it. The word "deployment" in an input description reads as an event | Repair Look in #540; leave the workflow as it is | agent |
| B4 | Type `Chore` is missing | True: a personal account has no issue types | Decide in #429 to map `type:maintenance` to `Chore`; the installer (#415) writes the mapping, #430 installs it | agent; choice recorded in #429 |
| B5 | Type `Epic` is missing | True, and no label there stands for it | Decide in #429 to add the label `type:epic`; #415 writes the mapping, #430 installs it | agent; choice recorded in #429 |
| B6 | Type `Spike` is missing | True, and no label there stands for it | Decide in #429 to add the label `type:spike`; #415 writes the mapping, #430 installs it | agent; choice recorded in #429 |
| B7 | groundwork's `main` ruleset asks for a merge queue | True: personal accounts have none | #404 removes the queue from the ruleset | agent |
| B8 | Ruleset `main` exists on both sides | True | Keep theirs and add ours as `groundwork-main` (#416, #429) | owner imports |
| B9 | Ruleset `release-tag-creation` exists on both sides | True; see "Two tag rulesets" | Decide in #429 which App creates tags, then keep one ruleset | owner |
| B10 | Ruleset `release-tag-immutability` exists on both sides | True. Both block deleting, moving and updating `v*` tags; who may bypass theirs is not readable | Keep theirs, because ours adds no rule (#429); the owner reads the bypass list | owner reads, choice recorded in #429 |

Look's own advice for B1 to B3, to start the workflow from a published release instead, would break the target's alerts, releases and manual rollback. Do not follow it.

## Could not be read

| | Field | Why | Next step | Who |
|---|---|---|---|---|
| U1 | Agent App installation | Look cannot tell which account its token belongs to. The App is not installed there yet, on purpose | Install it in #430; then run Look with `GITHUB_REPOSITORY=wianvdm/winzelle-projects` | owner installs, agent runs |
| U2 | `allow_auto_merge` | GitHub shows it only to accounts with more access | Read it under Settings, General (#429) | owner |
| U3 | `allow_squash_merge` | As U2. The `main` ruleset there already allows squash only | Read it under Settings, General (#429) | owner |
| U4 | Release App installation | Only that App's own key can show it | Open the App's installation page (#430) | owner |
| U5 | Secret names | 403 for the agent App | Check that no repository-level secret exists (#429); #430 moves any that does. Every workflow file there that reads a stored secret does so in a job with an environment, which suggests there is none | owner |

## Other findings

| | Finding | Next step | Who |
|---|---|---|---|
| F1 | 6 `v*` tags, the highest is `v0.4.0` | Keep the target's release-please files, so numbering goes on from there (#429) | agent |
| F2 | Dependabot pull requests `#154` and `#155` are open | Leave them alone; link each to an issue after On, if wanted (#416, #429) | agent |
| F3 | `ci.yml` runs on a push to `main` | Read for this report: it only runs checks and uses no stored secret. Choose `keep` or `merge` in #429 | agent |
| F4 | 36 names or files need `keep`, `merge` or `add-beside`: 24 files, 9 labels, 3 rulesets | One row each in the decision table (#429) | agent prepares, owner decides what cannot be undone |
| F5 | The four `priority:*` labels and `no-issue` already have a meaning there | Treat them as the project's own until #429 decides | agent |

## What this means for the adoption tasks

Each point is a dated note in the task it names.

- **Issue types (#415).** The target has six type labels: `type:bug`, `type:content`, `type:docs`, `type:feature`, `type:maintenance` and `type:security`. groundwork has `type:bug`, `type:chore`, `type:epic`, `type:feature` and `type:spike`. Two match. With only those two mapped, 22 open issues resolve to `Feature` and 2 have no type: `#103` and `#133`, both `type:maintenance`.
- **The install pull request (#415).** The target's own `PR metadata` check wants exactly one of its six type labels, at least one `area:*` label and an open issue without sub-issues. The install pull request has to meet that, or it cannot merge.
- **Retired file (#415).** Look asks for a decision on `pr-metadata.yml`, a file the installer never offers. The answer is always `keep`.
- **Two tag rulesets (#416).** GitHub applies all matching rulesets together. With two `release-tag-creation` rulesets, an App needs a bypass in both, or no release can be tagged. The bypass list there is not readable for the agent App.
- **Bypass on `main` (#416).** groundwork's `main` ruleset names `OrganizationAdmin` as bypass, a role a personal account does not have.
- **Parents that are not Epics (#414).** All 22 parent links lead to `#129` or `#90`, both `Feature` by label. None of the open issues belongs to an Epic.
- **Issues made by a workflow (#414).** `failure-alert.yml` opens issues as `github-actions[bot]`, with the label `type:bug` and none of the required headings, also after the baseline. The format check already skips that author and `next` skips untrusted authors. #414 should keep a test for both.

## Limits of Look seen in this run

- The deploy check matches words, also inside messages, descriptions and `deployment: false`. That caused B1 to B3. #540 repairs it before #428, which compares its own runs with this report.
- `--type-label` accepts a label that does not exist on the target. The mapping then removes the blocker, although no issue can carry the label. #540 repairs this too.
- The files are compared with groundwork's `main` (`ea4553817f56eee70614b9ffd25901169e0cba28`), but the rulesets and labels with the checkout Look runs from. Until #426 lands these are two versions of the kit, so the list of files can still change.
- An issue whose type label differs only in case, or that has two labels of one type, still gets a type here, while the other scripts refuse it. #504 adds this to the report. The saved issue list shows neither case: each of the 24 issues has exactly one `type:*` label, in lower case.
- Ties between releases with the same time, or tags that differ only in build data, would follow GitHub's order (note R2 of the review). This target has neither.

## Full report

Both runs printed exactly this text.

```text
Look wianvdm/winzelle-projects: BLOCKED (10 blockers, 5 unreadable)
facts:
  visibility: public
  account kind: User
  default branch: "main"
  latest release: "v0.4.0"
  open issues: 24
  open pull requests: 2
findings:
  [blocks: yes] WHAT deploy workflow ".github/workflows/failure-alert.yml" runs on a push to "main" WHY branch code can deploy before the fixed release gate NEXT owner start it from a published release instead, then rerun Look
  [blocks: yes] WHAT deploy workflow ".github/workflows/release-please.yml" runs on a push to "main" WHY branch code can deploy before the fixed release gate NEXT owner start it from a published release instead, then rerun Look
  [blocks: yes] WHAT deploy workflow ".github/workflows/rollback.yml" runs on a push to "main" WHY branch code can deploy before the fixed release gate NEXT owner start it from a published release instead, then rerun Look
  [blocks: yes] WHAT issue type "Chore" is missing or disabled WHY groundwork requires every fixed issue type NEXT owner personal accounts cannot add types; rerun Look with --type-label LABEL=Chore, naming the label that stands for it
  [blocks: yes] WHAT issue type "Epic" is missing or disabled WHY groundwork requires every fixed issue type NEXT owner personal accounts cannot add types; rerun Look with --type-label LABEL=Epic, naming the label that stands for it
  [blocks: yes] WHAT issue type "Spike" is missing or disabled WHY groundwork requires every fixed issue type NEXT owner personal accounts cannot add types; rerun Look with --type-label LABEL=Spike, naming the label that stands for it
  [blocks: yes] WHAT merge queue is unavailable on a personal account WHY a kit ruleset contains merge_queue, which GitHub refuses here NEXT agent install a kit version whose main ruleset has no merge_queue rule
  [blocks: yes] WHAT ruleset "main" from "wianvdm/winzelle-projects" collides with kit ruleset "main" WHY the existing name needs an adoption decision NEXT owner open https://github.com/wianvdm/winzelle-projects/rules and decide its row under decisions: keep, merge or add-beside
  [blocks: yes] WHAT ruleset "release-tag-creation" from "wianvdm/winzelle-projects" collides with kit ruleset "release-tag-creation" WHY the existing name needs an adoption decision NEXT owner open https://github.com/wianvdm/winzelle-projects/rules and decide its row under decisions: keep, merge or add-beside
  [blocks: yes] WHAT ruleset "release-tag-immutability" from "wianvdm/winzelle-projects" collides with kit ruleset "release-tag-immutability" WHY the existing name needs an adoption decision NEXT owner open https://github.com/wianvdm/winzelle-projects/rules and decide its row under decisions: keep, merge or add-beside
  [blocks: no] WHAT existing v* tags: highest version "v0.4.0", 0 not ranked WHY releases must start above every version in use NEXT agent check https://github.com/wianvdm/winzelle-projects/tags and start release numbering above them
  [blocks: no] WHAT open Dependabot pull requests: #154, #155 WHY they stay on their own branches during adoption NEXT agent open https://github.com/wianvdm/winzelle-projects/pulls and link each to a trusted issue before adoption
  [blocks: no] WHAT push workflow ".github/workflows/ci.yml" does not look like a deploy WHY a push to the default branch can start it NEXT owner review what it does before the first merge
unreadable:
  WHAT agent App installation WHY cannot tell which account the installation list belongs to NEXT owner install the agent App on that account and repository if it is not there yet, then rerun with GITHUB_REPOSITORY=wianvdm/winzelle-projects set for the wrapper command; token.mjs then refuses by name when the App is missing
  WHAT allow_auto_merge WHY the answer holds no value Look knows NEXT owner open https://github.com/wianvdm/winzelle-projects/settings and verify allow_auto_merge
  WHAT allow_squash_merge WHY the answer holds no value Look knows NEXT owner open https://github.com/wianvdm/winzelle-projects/settings and verify allow_squash_merge
  WHAT release App "wimdotgg-release" installation WHY only its own key can prove installation NEXT owner verify it at https://github.com/apps/wimdotgg-release/installations/new
  WHAT secrets WHY 403 Resource not accessible by integration NEXT owner open https://github.com/wianvdm/winzelle-projects/settings/secrets/actions and move every secret there to an environment restricted to main
secrets: unreadable
issues:
  #90 | native type: none | resolved type: "Feature" | labels: ["area:frontend", "type:feature"] | parent: none | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #103 | native type: none | resolved type: none | labels: ["area:content", "type:maintenance"] | parent: #90 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #129 | native type: none | resolved type: "Feature" | labels: ["area:frontend", "type:feature"] | parent: none | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #130 | native type: none | resolved type: "Feature" | labels: ["area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #131 | native type: none | resolved type: "Feature" | labels: ["area:content", "area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #132 | native type: none | resolved type: "Feature" | labels: ["area:forms", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #133 | native type: none | resolved type: none | labels: ["area:ci", "type:maintenance"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #134 | native type: none | resolved type: "Feature" | labels: ["area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #135 | native type: none | resolved type: "Feature" | labels: ["area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #136 | native type: none | resolved type: "Feature" | labels: ["area:content", "area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #137 | native type: none | resolved type: "Feature" | labels: ["area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #138 | native type: none | resolved type: "Feature" | labels: ["area:content", "area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #139 | native type: none | resolved type: "Feature" | labels: ["area:content", "area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #140 | native type: none | resolved type: "Feature" | labels: ["area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #141 | native type: none | resolved type: "Feature" | labels: ["area:content", "area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #142 | native type: none | resolved type: "Feature" | labels: ["area:content", "area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #143 | native type: none | resolved type: "Feature" | labels: ["area:content", "area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #144 | native type: none | resolved type: "Feature" | labels: ["area:content", "area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #145 | native type: none | resolved type: "Feature" | labels: ["area:content", "area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #146 | native type: none | resolved type: "Feature" | labels: ["area:content", "area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #147 | native type: none | resolved type: "Feature" | labels: ["area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #148 | native type: none | resolved type: "Feature" | labels: ["area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #149 | native type: none | resolved type: "Feature" | labels: ["area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
  #150 | native type: none | resolved type: "Feature" | labels: ["area:ci", "area:frontend", "type:feature"] | parent: #129 | author: "wianvdm" | trusted: yes | baseline eligible: yes
pull requests:
  #154 | head: "dependabot/github_actions/actions-f008c5d056" | author: "dependabot[bot]" | outsider handling: no
  #155 | head: "dependabot/npm_and_yarn/npm-dependencies-86924eb65c" | author: "dependabot[bot]" | outsider handling: no
labels:
  "area:ci"
  "area:cloudflare"
  "area:content"
  "area:dependencies"
  "area:forms"
  "area:frontend"
  "area:release"
  "area:repo"
  "area:seo"
  "automated"
  "autorelease: pending"
  "autorelease: tagged"
  "blocked"
  "bug"
  "dependencies"
  "documentation"
  "duplicate"
  "enhancement"
  "good first issue"
  "help wanted"
  "invalid"
  "needs-info"
  "no-issue"
  "priority:p0"
  "priority:p1"
  "priority:p2"
  "priority:p3"
  "question"
  "type:bug"
  "type:content"
  "type:docs"
  "type:feature"
  "type:maintenance"
  "type:security"
  "wontfix"
rulesets:
  "main" | target: "branch" | enforcement: "active" | source: "wianvdm/winzelle-projects"
  "release-tag-creation" | target: "tag" | enforcement: "active" | source: "wianvdm/winzelle-projects"
  "release-tag-immutability" | target: "tag" | enforcement: "active" | source: "wianvdm/winzelle-projects"
workflows:
  "CI" | path: ".github/workflows/ci.yml" | state: "active"
  "Cloudflare check" | path: ".github/workflows/cloudflare-check.yml" | state: "active"
  "CodeQL" | path: "dynamic/github-code-scanning/codeql" | state: "active"
  "Dependabot Updates" | path: "dynamic/dependabot/dependabot-updates" | state: "active"
  "Deploy production" | path: ".github/workflows/deploy-production.yml" | state: "active"
  "Design gate" | path: ".github/workflows/design-gate.yml" | state: "active"
  "Failure alert" | path: ".github/workflows/failure-alert.yml" | state: "active"
  "PR metadata" | path: ".github/workflows/pr-metadata.yml" | state: "active"
  "Production smoke" | path: ".github/workflows/production-smoke.yml" | state: "active"
  "Release Please" | path: ".github/workflows/release-please.yml" | state: "active"
  "Rollback production" | path: ".github/workflows/rollback.yml" | state: "active"
tags:
  v* count: 6
  highest v* version: "v0.4.0"
  "v0.1.0"
  "v0.2.0"
  "v0.2.1"
  "v0.2.2"
  "v0.3.0"
  "v0.4.0"
decisions:
  ".gitattributes" | differs | decision: open (keep, merge or add-beside)
  ".github/CODEOWNERS" | differs | decision: open (keep, merge or add-beside)
  ".github/ISSUE_TEMPLATE/bug.yml" | differs | decision: open (keep, merge or add-beside)
  ".github/ISSUE_TEMPLATE/config.yml" | differs | decision: open (keep, merge or add-beside)
  ".github/ISSUE_TEMPLATE/content.yml" | existing asset | decision: open (keep, merge or add-beside)
  ".github/ISSUE_TEMPLATE/investigation.yml" | existing asset | decision: open (keep, merge or add-beside)
  ".github/ISSUE_TEMPLATE/maintenance.yml" | existing asset | decision: open (keep, merge or add-beside)
  ".github/ISSUE_TEMPLATE/release.yml" | existing asset | decision: open (keep, merge or add-beside)
  ".github/ISSUE_TEMPLATE/task.yml" | existing asset | decision: open (keep, merge or add-beside)
  ".github/dependabot.yml" | differs | decision: open (keep, merge or add-beside)
  ".github/pull_request_template.md" | differs | decision: open (keep, merge or add-beside)
  ".github/workflows/ci.yml" | differs | decision: open (keep, merge or add-beside)
  ".github/workflows/failure-alert.yml" | differs | decision: open (keep, merge or add-beside)
  ".github/workflows/pr-metadata.yml" | differs | decision: open (keep, merge or add-beside)
  ".github/workflows/release-please.yml" | differs | decision: open (keep, merge or add-beside)
  ".gitignore" | differs | decision: open (keep, merge or add-beside)
  ".release-please-manifest.json" | differs | decision: open (keep, merge or add-beside)
  "AGENTS.md" | differs | decision: open (keep, merge or add-beside)
  "CHANGELOG.md" | differs | decision: open (keep, merge or add-beside)
  "CLAUDE.md" | differs | decision: open (keep, merge or add-beside)
  "LICENSE" | differs | decision: open (keep, merge or add-beside)
  "README.md" | differs | decision: open (keep, merge or add-beside)
  "SECURITY.md" | differs | decision: open (keep, merge or add-beside)
  "release-please-config.json" | differs | decision: open (keep, merge or add-beside)
  label "automated" | same name as kit label "automated" | decision: open (keep, merge or add-beside)
  label "autorelease: pending" | same name as kit label "autorelease: pending" | decision: open (keep, merge or add-beside)
  label "autorelease: tagged" | same name as kit label "autorelease: tagged" | decision: open (keep, merge or add-beside)
  label "dependencies" | same name as kit label "dependencies" | decision: open (keep, merge or add-beside)
  label "no-issue" | same name as kit label "no-issue" | decision: open (keep, merge or add-beside)
  label "priority:p0" | same name as kit label "priority:p0" | decision: open (keep, merge or add-beside)
  label "priority:p1" | same name as kit label "priority:p1" | decision: open (keep, merge or add-beside)
  label "priority:p2" | same name as kit label "priority:p2" | decision: open (keep, merge or add-beside)
  label "priority:p3" | same name as kit label "priority:p3" | decision: open (keep, merge or add-beside)
  ruleset "main" from "wianvdm/winzelle-projects" | same name as kit ruleset "main" | decision: open (keep, merge or add-beside)
  ruleset "release-tag-creation" from "wianvdm/winzelle-projects" | same name as kit ruleset "release-tag-creation" | decision: open (keep, merge or add-beside)
  ruleset "release-tag-immutability" from "wianvdm/winzelle-projects" | same name as kit ruleset "release-tag-immutability" | decision: open (keep, merge or add-beside)
```
