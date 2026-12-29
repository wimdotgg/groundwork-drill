# Context part 01: Goal and decisions
This document records the owner's goals, fixed principles P1 to P8, agreed answers, and dated decisions agreed on 2026-12-22 and 2026-12-23.

Related parts: `Context part 00: Index`, `Context part 02: Target workflow`, `Context part 06: Stages and changeover`, `Context part 08: Defects and dispositions`.

## Owner's words (verbatim, authoritative)

> mainly for me, but it is public for anyone to adopt

> the idea i have for the groundwork repo is to be a template, so it can be used to base a new project on, or to easily convert an existing project.
>
> groundwork is the idea that we setup the environment for an agent so we can trust the outcome from it, this reduces slop that gets through, and gives an agent a "groundwork" to work from so to speak. agents work better when the rules confine them in a specific way of working, so it is important to have strict rules, that does not block agents, but guide them to the next steps. it should never be a silent blocker, always a way to guide the agent to the outcome the user is expecting.
>
> that is were the specific pipelines, and CI jobs and actions come in play. we want to define the template for these rules and actions, so no matter what project, existing or new, can easily adopt them, with the proper guidance on how to setup and configure what is needed (if it cannot just simply be copied).
>
> one of those rules is to base everything that gets merged on issues. everything should be able to trace back to an issue. and issues need a specific way of being formatted before it can be accepted, and a PR should generally be tracked back to 1 issue, basically 1 task per PR to be merged.
>
> epics are another form of issues we'd accept, this is where there is an entire feature, or module, or sub set of tasks that needs to get merged together, so an epic consist of child issues, and we should nest this, so the epic has 1 PR, and all child issues needs to merge their PRs into the main epic PR and never into the main branch if that makes sense?
>
> we want a system where no matter in what session, when the user talks to the agent, to fix something, to add something, to make changes, it automatically creates the associated ticket, before implementation, and when specific actions are required by the user, like accepting a specific issue because it is working on protected areas, ect, it simply gives the agent the autonomy it needs to succeed, while a way to step the user through when it cannot proceed without the user in the loop.

On how strict a check should be: "this depends on the project that adopts this groundwork repo, or the project that is based on this template."

On reviewing and refining the repository and design: "let them go through the repo as it exist, with the understanding of what we want, see what we are lacking, identify the issues (potential and existing) and see if alternative approaches would suit our workflow better", and "let them fix the draft or update it, or refine it further to be coherent and in-depth with the desired outcome, and then how and what they'd suggest to address and fix to get to the desired outcome, knowing that we want to stay on free / zero-cost services".

On creating the overhaul epic:

> i agree with this, and i think we should implement the whole plan and optional stages as suggested. i think you should create one epic with this as the ideal outcome and what we are focused on, and in that epic all the necessary issues. the epic should carry all the context, so no matter on what device, on a new session, we can simply point to the epic and resume with the implementation of the changes as proposed.
>
> i need you to create this epic [...] to make sure no gaps in the epic and issues exist and that it covers everything, all scenarios that could affect this.

On the Stage 6 conversion target:

> we can convert the winzelle-projects project, but that also comes with additional complications, as that also has active issues that should not be overridden

## Agreed answers

1. Asking in chat counts as approval for ordinary work ("yes i agree with this in a sense"). Epics, protected areas and releases need an explicit OK. GitHub cannot verify chat.
2. Child PRs merge into an epic branch on checks alone. The owner reviews protected changes once, on the epic PR. All stages of this epic merge on checks alone into `epic/334`, and the owner approves two landings.
3. A small standalone issue may merge straight to `main`.
4. A project may never switch off: every merge traces to an issue; checks must pass; agents cannot approve their own exceptions.

## Fixed principles (P1 to P8)

The review and design process may not remove these principles. Any proposed change to a principle must go to the owner as a question.

- **P1 Traceability:** every merge traces to an issue in the required format.
- **P2 Guidance:** every block says what failed, why, and the next step, where the agent actually reads it. No silent block.
- **P3 Autonomy by default:** the owner is stepped through the few moments that need them.
- **P4 Any session:** a plain request creates the issue before implementation. No special mode.
- **P5 Epics land as a whole:** `main` never holds half an epic.
- **P6 Project-tunable strictness:** configurable above the three fixed rules in agreed answer 4.
- **P7 Easy adoption:** new or existing repository, easy to adopt, with guidance where copying is not enough.
- **P8 Zero cost:** only free services and free tiers.

How each principle is achieved is open to improvement, including branch strategy, one PR per issue, the merge queue, the number of GitHub Apps, public-only repositories, the control repo and the script loop. Simpler is better; deletion is valid.

## Dated owner decisions (2026-12-22)

This section records the owner's decisions of 2026-12-22; "Further dated owner decisions" below adds one more from that day and the later ones. Both override recommendations in `Context part 02: Target workflow` and `Context part 06: Stages and changeover` wherever they differ.

### Answers in question dialogs (verbatim labels)

- **Second-agent review (`Q5`, design question 5 on whether a second agent reviews PRs to `main`):** "Yes, keep a reviewer (Recommended)". This selects **Q5 = B** (on for PRs to `main`), overriding the "off" recommendation in `Context part 02: Target workflow`. Epic children still merge into the epic branch on checks alone. (Refined below: Dependabot PRs receive second-agent review; release PRs do not.)
- **Stage 2 interim trade-off (`D5`, roadmap decision 5 on accepting Stage 2's temporary limit until Stage 4 builds Gate):** "Accept it for now (Recommended)" (**D5 = A**). Until Gate exists, a PR workflow in an epic runs from the epic head; the owner's landing review of workflow changes on the epic PR is the interim guard.
- **Temporary public repository and test Apps (`D1`, roadmap decision 1 on disposable live test resources):** "Yes, plan for it (Recommended)" (**D1 = A**). The owner creates and deletes the disposable test repositories and test Apps, guided step by step.
- **Pre-publish review:** "Show me first (Recommended)". Nothing goes on GitHub before the owner has seen the drafts and approved publishing.
- **Protected-labels event policy (`K2`, the defect where public-repository event policies block `protected-labels` PR runs):** "Policy kept as code (Recommended)". This overrides the roadmap suggestion to skip or defer K2, and brings policy-as-code into Stage 1b so an early settings apply does not overwrite a manual policy.
- **Low-exposure defect dispositions (`C7`, stale protected-label event race; `C9`, additions-only threshold file edits; `C10`, removing `integrity-exception` without rerunning CI; `C11`, older deploy rerun closing a newer failure alert):** "Accept all four (Recommended)". No repair task is created for these four; `C7` and `C10` disappear when `S4B-9` (`#397`) deletes `protected-labels` automation (moved to Stage 6D on 2026-12-23).

### Scope and design questions (from "the whole plan and optional stages as suggested")

- **All stages in scope (`D2 = A` and `D3 = full target`):** Roadmap stages 0 through 6 are all in scope, overriding the roadmap verdict that recommended approving only Stages 1a, 1b and 2. This includes all eight Stage 3 defect repairs plus the `K2` policy fix (`D2`, defect-repair scope) and building the full Gate, unattended finishing, and adoption target rather than waiting for an external adopter (`D3`, target scope).
- **Incremental project opt-in (`D4 = A`, roadmap decision 4):** Existing generated projects opt in one at a time via their own Chore issues after stage releases, rather than bulk-migrating all projects at once.
- **Public repositories for enforced `On` (`Q1 = A`, design question 1):** Enforced `On` mode targets public GitHub repositories so free GitHub controls cover all requirements; private Free repositories remain unadopted after read-only `Look`.
- **Versioned releases only (`Q2 = A`, design question 2):** Explicit release approval applies to versioned or tagged releases only, while keeping any existing project deployment gate.
- **Broken Gate recovery (`Q3 = A`, design question 3):** If a broken Gate rule blocks its own repair on `main`, the owner sets only the affected ruleset off for one linked repair PR, records the gap, turns it back on, and reruns the drill.
- **Two epic approvals (`Q4 = A`, design question 4):** Every epic requires an explicit owner OK on its plan and an explicit owner OK at landing.
- **Protected-work timing (`Q6 = B`, design question 6):** Owner approval for protected files happens on the PR with the real diff in view; work may start before approval, but cannot merge without it. (Under agreed answer 2, protected children of an epic merge into the epic branch on checks and receive their one owner approval at epic landing.)
- **Two Apps with repo-stored settings (`Q7 = A`, design question 7):** Recommend and use two Apps (agent and keeper) once migration finishes, keeping settings in the repository and checked for drift (`A18`, live probe for keeper read-only drift checks), with the owner importing ruleset files on GitHub (`A19`, live probe for in-place ruleset import).

### Epic shape accepted without objection

- One epic, 12 stage issues of type Feature under it, and tasks under those stage issues (respecting the 12-child-per-parent limit and depth-3 allowance past 12 tasks).
- The epic body carries the goal, decisions, workflow summary, stage order, and step-by-step resume instructions so any session on any device can continue from the epic link alone.
- The detailed design parts are posted as context comments on the epic and committed to `docs/overhaul/` by the first task (`S0-1`).
- All issues exist from the start; later stages are locked by blocker edges until the preceding stage finishes and passes its checks. Each stage opens with a gate check (or a probe/rehearsal task carrying the gate check) that re-reads its tasks against current `epic/334`.
- Applying the `accepted` label to the epic approves the plan. Landings, settings runs, releases, and live probes still go to the owner when reached; since 2026-12-23 protected child PRs merge on checks alone.

### Six further answers (2026-12-22)

Asked with a recommendation each; the owner answered verbatim: `"1. yes 2. yes 3. yes 4. yes 5. i agree 6. yes"`.

1. **Name the conversion target publicly:** Yes, the public epic names `wianvdm/winzelle-projects` and its relevant issue numbers (`wianvdm/winzelle-projects#129`, `wianvdm/winzelle-projects#90`, `wianvdm/winzelle-projects#154`, `wianvdm/winzelle-projects#155`). Stage 6C is titled "Stage 6C: convert winzelle-projects".
2. **Finish `wianvdm/winzelle-projects#129` before converting:** Yes. "`wianvdm/winzelle-projects#129` is closed" is an entry condition of Stage 6C, checked by `S6C-1` before anything else; if `wianvdm/winzelle-projects#129` is still open, Stage 6C waits and nothing behind it moves. Issue `wianvdm/winzelle-projects#90` was not part of this answer. Planner detail, not an owner answer: it stays untouched, and `S6C-1` asks the owner if `wianvdm/winzelle-projects#90` is still open when Stage 6C starts.
3. **Keep `winzelle-projects` on the personal account:** Yes, do not move it to the organization. Stage 6A therefore includes support for mapping label-based issue types when native issue types cannot be managed by an App token, and personal-account setup avoids relying on a merge queue.
4. **Approve the Claude Code pre-edit hook (`S1B-H`):** Yes, Claude Code only. `S1B-H` is a normal task and does not wait for a `needs-decision` question. Other harnesses continue to rely on written rules and merge-time `PR metadata` / `Gate` enforcement.
5. **Scope of second-agent review (`Q5 = B`):** Agree that the second agent reviews Dependabot PRs and does not review release PRs, because the owner reads and approves every release PR personally.
6. **Retire the old admin runner at the end:** Yes. Stage 6D deletes the admin runner and setup wizard (about 11,000 lines), only after `winzelle-projects` has run cleanly without it. Planner detail, not an owner answer: one release, one epic, and one dependency update must land there without the admin runner before `S6D-1` starts (checked by `S6D-G`).

### Stage reviews, legacy readiness, and context documents

- **One owner review per stage where safe:** Yes. Stages 3, 4A, 5, 6A, and 6B collect build tasks on `epic/<stage issue number>` and land through one reviewed squash. Stages 0, 1a, 1b, 2, 4B, 6C, and 6D stay on `main`; stage-specific exceptions stay there too. The owner accepted that during stages 3 and 4A a branch task could change checks later children use, so the landing review explicitly covers workflows, validators, local rules, tests, and evidence. Replaced on 2026-12-23: one branch `epic/334`, two landings.
- **Keep this epic's `accepted` label valid:** Yes. The protected `legacyEpics` list carries the existing label through Gate readiness migration, and `S6D-F` removes that bridge last.
- **Commit the context documents as one PR:** Yes. `S0-1` commits the overhaul documents together and the owner applies one `size-exception` to that pull request. The alternative split is no longer an open choice.

## Further dated owner decisions

- 2026-12-22: Work may start on protected files before approval, other work continues while one item waits, an oversized task becomes an epic, and one child of an epic may be dropped with a reason.
- 2026-12-23: The owner approved publishing this epic and applied `accepted`.
- 2026-12-23: The body of epic #334 was rewritten so that it is a complete briefing on its own, after a new session used most of its context reading the comments.
- 2026-12-23: Owner: one branch `epic/334` collects every task, starting with PR `#441`. It replaces the stage-branch part of "One owner review per stage from stage 3 where safe".
- 2026-12-23: Stage branches of this epic are dropped. Not planned: `#368`, `#378`, `#386`, `#407`, `#417`, `#439`.
- 2026-12-23: `main` receives this epic twice: `#426` just before the conversion, because that needs a release, and `#440` at the end. The Gate cutover is drilled in the drill repository and switched on here in `#389`, after `#426`. `#397` then deletes the old checks.
- 2026-12-23: `epic/*` is protected now by a manually imported ruleset, and merge commits are allowed for syncs.
- 2026-12-23: Children merge on checks alone; each stage gets one second-agent review at its closing task; the owner approves landings.
- 2026-12-23: PR `#333` waits for `#426` and is recovered in `#389`.

## Stage 6 conversion target: `wianvdm/winzelle-projects`

Read-only facts observed on 2026-12-22 (re-read before acting in Stage 6A and Stage 6C; secret values and security-sensitive operational details are never committed):

- Public repository on the owner's personal account (`wianvdm`), default branch `main`, last push 2026-12-19, latest release `v0.4.0`.
- 24 open issues, all authored by the owner, none with a native issue type, 22 with a parent. Two parent issues: `wianvdm/winzelle-projects#129` (`[P0]`, the v4 home page, with child issues titled `P1` to `P21`) and `wianvdm/winzelle-projects#90` (`[R0]`, redesigned home page).
- Open Dependabot PRs `wianvdm/winzelle-projects#154` and `wianvdm/winzelle-projects#155`; no other open PR.
- Live site with workflows: `deploy-production`, `production-smoke`, `rollback`, `cloudflare-check`, `design-gate`, `ci`, `pr-metadata`, `failure-alert`, `release-please`. (The production deploy runs on published releases and waits on a protected environment; `release-please` only opens/updates a release PR on pushes to `main`. Before the install PR, the owner also confirms in the hosting dashboard that no external Git-push auto-deploy integration exists.)
- Existing rulesets already named `main`, `release-tag-creation`, and `release-tag-immutability` (the same names groundwork uses).
- Own `AGENTS.md`, `CLAUDE.md`, `CODEOWNERS`, issue templates, PR template, release-please config, and labels (`type:*`, `area:*`, `priority:*`, `blocked`, `needs-info`).

Hard additive-only constraints:

- Active issues stay completely untouched until someone picks one up; then only that single issue gets the missing headings wrapped around its original text (preserving every line), while keeping its parent, labels, and siblings.
- Never run bulk edits, label sweeps, bulk closes, bulk retypes, bulk reparenting, or the old destructive settings sync (which deletes undeclared labels and rulesets).
- Export rulesets, labels, settings, and issues first; rehearse on a disposable personal-account copy with sample issues; verify a tested way back; decide same-named rulesets, workflows, templates, `AGENTS.md`, `CODEOWNERS`, and release config one item at a time with the owner; and run an early read-only `Look` check before building the Stage 6A adoption features.

## Known baseline facts (2026-12-22)

- At baseline commit `ea45538`, `docs/spec.md` enforces `D7` (the rule requiring every PR to target `main`), which conflicts with `P5` (epics land as a whole). A standalone issue needs an accepted epic unless it is a `priority:p0` bug.
- Baseline validators write failure details only to the GitHub step summary (`scripts/lib/ci.mjs`, `runValidator`); the job log shows only the exit code.
- `docs/adopt.md` notes that existing-repo adoption has never run live.
- Baseline findings identified 12 primary review gaps (numbered `RE1` to `RE12` in `Context part 08: Defects and dispositions` to avoid confusion with this epic's criteria `E1` to `E10`) and 22 defects (initially deferred as "None for now" before the 2026-12-22 decision to include all stages and repairs).

## Open questions still waiting for the owner

The epic's `## Open questions` section is the current list. The entry below is the one recorded on 2026-12-22.

1. **Live probe and admin-apply authorizations:** No answer needed to begin. The default (authorizing each disposable probe or settings sitting at its stage gate) already applies; pre-authorizing all sittings stays available to the owner. Earlier stages proceed; the relevant probe or apply task pauses with `needs-decision` until its owner sitting begins. A failed earlier probe can change or park later work.
