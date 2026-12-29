# Context part 09: Platform facts and rejected ideas
This document records vendor-documented GitHub and harness platform facts (`B1-1a` to `B2-6`), unproven assumptions (`A1` to `A19`), target design choices, review history, and rejected ideas agreed on 2026-12-22.

## Research basis

Research window: `2026-12-22T10:22:00Z` to `2026-12-22T10:40:00Z`, measured against baseline `ea45538` (`v0.11.1`). Statements labeled **verified** were read directly from GitHub, release-please, or harness documentation fetched during that run. Statements labeled **inferred** or **not documented** require the live probes in Context part 07: Live probes.

**Identifier legend:** `B1-*` and `B2-*` are platform fact claims; `A1`–`A19` are live probes (Context part 07); `Q4`/`Q5`/`Q7` are settled design questions (epic approvals, second-agent review, two vs. three Apps); `S0`–`S6D` are overhaul stages (Context part 06); `K3` is failure-alert workflow coverage and `C11` is alert run-number ordering (Context part 08).

## Summary of GitHub platform limits for epic branches and personal accounts

- **Public organization Free** supports repository rulesets, required reviews/checks, `CODEOWNERS`, auto-merge, deployment reviewers, secret scanning, and merge queues on `main`. **Private Free** removes those branch and review controls; private merge queues and deployment reviewers require Enterprise Cloud (`B2-1`).
- **Public personal Free** (`wianvdm/winzelle-projects`) supports rulesets, required checks, auto-merge, and `CODEOWNERS`, but has **no merge queue** (`B2-1`), and App installation tokens cannot create or list personal-account issue types (`B1-7b`, though they can assign existing types on repositories where the App has push access, `B1-7a`).
- **`epic/*` rulesets** support required PRs, required checks, linear history, deletion/force-push protection, and App bypass actors; `CODEOWNERS` reads from the PR base and owner review is optional per ruleset (`B1-2`, `B1-4`).
- **Merge queues reject wildcard targets** such as `epic/*` (`B1-1a`). Non-default auto-merge is not documented (`B1-3`).
- **Closing keywords (`Closes #N`) do nothing on non-default bases** (`epic/N`), and a default-branch PR supports at most 10 linked closing issues (`B1-5`). Explicit App closure (`gh issue close`) is therefore required per child merge (`S2-5`).
- **Native linked stacked PRs** evaluate every layer against the stack trunk (`main`), applying `main`'s owner review to children (`B1-13`). Groundwork therefore uses unlinked PRs into `epic/N`.
- **Squash on `epic/N -> main`** controls the release-please bump from the Epic PR title (`B2-2`) unless deliberate release-note paragraphs or `BEGIN_COMMIT_OVERRIDE` supply extra entries.

## Platform facts table (`B1-1a` to `B2-6`)

`B1-*` cover epic branching, checks, issues, and tokens; `B2-*` cover plans, release-please, credentials, and agent harnesses:

| ID | Claim | Verdict | Key documented fact and consequence for groundwork |
|---|---|---|---|
| `B1-1a` | Ruleset merge queue accepts wildcard `epic/*` | CONTRADICTED | Repository rulesets and branch protections reject wildcard queue patterns; never configure a queue on `epic/*` (`https://github.blog/changelog/2024-02-27-repository-rules-configure-merge-queue-rule-public-beta/`) |
| `B1-1b` | Ruleset merge queue accepts one exact non-default branch | NOT DOCUMENTED | Exact `refs/heads/epic/N` queue would still need Administration writes per epic within the 75-ruleset limit; dropped in favor of strict `epic/*` updates |
| `B1-2` | `epic/*` rulesets support PR, check, history, ref protections, and App bypass | CONFIRMED | fnmatch targets support required checks, deletion/force-push protection, and GitHub App bypass (`https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets`) |
| `B1-3` | Auto-merge works on a non-default PR base | NOT DOCUMENTED | Docs describe auto-merge generally when protections block immediate merge; agent App merges green children directly unless probe `A3` proves it |
| `B1-4` | `CODEOWNERS` reads from PR base and is optional per ruleset | CONFIRMED | Unlinked child PRs into `epic/N` merge on checks alone; `main` keeps owner review (`https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners`) |
| `B1-5` | Non-default child merges need explicit issue close; `main` PR caps at 10 links | CONFIRMED | Non-default targets ignore `Closes #N`, and `main` PRs cap at 10 linked issues; App token with `Issues: write` closes each child at merge (`https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue`) |
| `B1-6a` | Each parent allows 100 sub-issues and 8 nesting levels | CONFIRMED | Groundwork's 12-child and depth-2/3 limits fit comfortably (`https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-sub-issues`) |
| `B1-6b` | REST, GraphQL, and `gh` support sub-issues | CONFIRMED | `gh issue edit --add-sub-issue`, REST, and GraphQL mutations work natively (`https://docs.github.com/en/rest/issues/sub-issues`) |
| `B1-6c` | Closing every child auto-closes the parent | NOT DOCUMENTED | Docs describe completion progress only; `Gate` explicitly closes/reopens Epics rather than assuming auto-close (probe `A5`) |
| `B1-6d` | Sub-issues work on free personal public and private repos | NOT DOCUMENTED | Public personal Free is inferred full-featured; private personal Free needs live check (probe `A4`) |
| `B1-7a` | Issue types work for personal accounts (25-type limit) | CONFIRMED | Personal accounts have default types and can manage up to 25 (`https://github.blog/changelog/2026-11-11-issue-types-and-fields-are-available-for-personal-accounts/`) |
| `B1-7b` | App installation token can create/list personal-account issue types | CONTRADICTED | `/user/issue-types` accepts User Access Tokens (UAT), not Installation Access Tokens (IAT) (`https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps#user-permissions-for-issue-types`). `S6A-3` adds label-mapped type fallback |
| `B1-8a` | Deleting a merged epic branch retargets open child PRs to `main` | CONFIRMED | `epic/*` deletion protection prevents silent retargeting; `Gate` closes leftover child PRs before epic landing (`https://docs.github.com/en/pull-requests/how-tos/commit-changes/managing-branches-within-your-repository`) |
| `B1-8b` | Changing a PR base fires `pull_request.edited` | CONFIRMED | Workflows omitting `edited` do not re-run on retarget (`https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request`) |
| `B1-8c` | Same-head checks are reused after a base change | NOT DOCUMENTED | Treat reused checks as invalid until probe `A9` proves otherwise; require fresh checks on new base |
| `B1-8d` | Changing PR base dismisses existing approvals | NOT DOCUMENTED | Require fresh owner review after any base change until probe `A9` settles it |
| `B1-9` | Branch/path-skipped required workflows remain Pending forever | CONFIRMED | Job-level `if:` skips report Success, whereas workflow `branches:`/`paths:` filters leave checks Pending (`https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax`). Signal workflow has no filter; keeper sweep catches missing runs |
| `B1-10` | Required checks can pin source App; strict updates are not a queue | CONFIRMED | Pin `Gate` to keeper App; strict `epic/*` requires author/keeper branch updates (`https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets`) |
| `B1-11` | `GITHUB_TOKEN` suppresses downstream runs; App tokens trigger them | CONFIRMED | `GITHUB_TOKEN` PR `opened`/`synchronize`/`reopened` runs need approval and `push`/`closed` trigger nothing; child merges, `sync/E`, releases, and auto-created issues must use App tokens (`https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow`) |
| `B1-12` | Rulesets can enforce squash on `main` and allow merge/squash on `epic/*` | CONFIRMED | Separate rulesets set per-branch merge methods; `epic/*` allows squash (children) and merge commits (`sync/E`), while `main` stays squash-only |
| `B1-13` | Native stacked PRs evaluate against stack trunk (`main`) | CONFIRMED | Native stacking pulls `main` CODEOWNERS onto children and merges atomically to `main` (`https://docs.github.com/en/pull-requests/reference/stacked-pull-requests`); prohibited in groundwork |
| `B2-1` | Public org Free supports core controls; private Free does not | CONFIRMED | See Free-tier matrix below |
| `B2-2` | Squash gives one release unit; plain merge exposes child commits | PARTLY | See release-please verification below |
| `B2-3` | No simpler token preserves all three Apps' identity, event, and bypass properties | CONFIRMED | See credential comparison below |
| `B2-4` | Claude Code has model-readable blocking hooks, session/trust-dependent | CONFIRMED | See harness summary below |
| `B2-5` | Five other harnesses read `AGENTS.md` (Gemini via config) and expose policy hooks | CONFIRMED | See harness summary below |
| `B2-6` | A harness can hard-guarantee issue creation before edits | CONTRADICTED | Hooks can be disabled or fail open on timeouts; client hooks guide locally while server `Gate` enforces traceability at merge |

### `B2-1`: Free-tier boundary matrix

`PF` = personal Free; `OF` = organization Free (`https://docs.github.com/en/get-started/learning-about-github/githubs-plans`):

| Feature | Public PF | Public OF | Private PF | Private OF | First paid tier if private |
|---|---|---|---|---|---|
| Repository rulesets & branch protection | Yes | Yes | No | No | Pro (personal), Team (org) |
| Required PR reviewers & `CODEOWNERS` | Yes | Yes | No | No | Pro, Team |
| Merge queue | **No** | **Yes** | No | No | No personal route; org private needs Enterprise Cloud |
| Auto-merge & environments/secrets | Yes | Yes | No | No | Pro, Team |
| Environment required reviewers & attestations | Yes | Yes | No | No | Enterprise Cloud |
| Actions compute + artifact storage | Standard runners free; 500 MB | Standard runners free; 500 MB | $12 compute + 500 MB | $12 compute + 500 MB | Pro: $18 + 1 GB; Team: $18 + 2 GB; 10 GB cache |
| Concurrent standard-hosted jobs | 20 (5 macOS) | 20 (5 macOS) | 20 (5 macOS) | 20 (5 macOS) | Pro 40; Team 60 |
| Secret scanning, push protection, CodeQL | Yes | Yes | No | No | Org: Team/Enterprise + Advanced Security add-ons |
| Dependabot security updates | Yes | Yes | Yes | Yes | All repositories |
| Issue types & sub-issues | No plan gate stated | No plan gate stated | No plan gate stated | No plan gate stated | Needs `A4` verification for private Free |
| GitHub Apps | Yes | Yes | Yes | Yes | Install on orgs or personal accounts |

### `B2-2`: `release-please` commit parsing behavior

Verified against `release-please` 17.13.1 (`parseConventionalCommits` and `DefaultVersioningStrategy`):

| Input history since last release | Parsed entries | Bump from `1.2.3` |
|---|---|---|
| Merge commit `Merge pull request...` + blank line + `feat: epic nine` + `fix:`/`feat:` child commits | Epic `feat`, child `fix`, child `feat` | `1.3.0` (double-counted) |
| Merge commit + blank line + `feat!: epic nine` + `fix:` child | Child `fix` only (`feat!:` missed after blank-line split) | `1.2.4` (breaking marker lost) |
| Non-conventional merge message + `feat!:` child | Child breaking `feat` only | `2.0.0` |
| Single squash commit titled `fix: epic nine` (body empty) | One `fix` | `1.2.4` (regardless of child `feat` commits) |

`BEGIN_COMMIT_OVERRIDE` works only on squash commits, not plain merges (`https://raw.githubusercontent.com/googleapis/release-please/main/README.md`). Groundwork sets `PR_TITLE` and `BLANK` by default (`settings.json`), letting the Epic PR title control the single release entry unless a deliberate **Release notes** body supplies footers (`A11`).

### `B2-3`: Credential comparison

| Credential | Identity & self-approval | Workflow events | Ruleset bypass | Expiry & rate limit |
|---|---|---|---|---|
| GitHub App installation | `<app>[bot]`; cannot self-approve own PR | Triggers workflows normally | Direct App actor | 1 hour; 5,000+/hr installation limit |
| `GITHUB_TOKEN` | GitHub Actions; cannot self-approve | Suppresses most downstream events; PRs need approval | No direct App bypass | Job lifetime; 1,000/hr/repo |
| Fine-grained / classic PAT | Owning user; breaks owner/agent separation | Triggers workflows | Through user role | User-scoped; 5,000/hr shared |
| Deploy key | Repo SSH key; not an issue/PR REST identity | Push-trigger behavior undocumented | None | No expiry |
| Machine user + PAT | Separate user (no self-approval) | Triggers workflows | Through user/team | 5,000/hr; spam-flag risk (`wianvdm-agent` was flagged) |

Therefore the two-App keeper model (agent App + keeper App, with the keeper token held only in a `main`-only Actions environment) is the minimal credential boundary that keeps `Gate` and releases out of branch control.

### `B2-4`, `B2-5`, `B2-6`: Harness policy support

- **Claude Code (`B2-4`):** `PreToolUse` returning `"deny"` with `permissionDecisionReason` feeds the explanation back to the model; static `permissions.deny` blocks matching calls without guaranteed model-facing reason text (`A13`). Repository hooks and `deny`/`ask` rules load in interactive trusted folders, headless `-p` (without `--bare`), and single-repo cloud sessions (not multi-repo cloud, project cloud threads, or Claude Tag sessions). Users can pass `disableAllHooks: true`, so hooks provide earliest local guidance (`S1B-H`) while `Gate` enforces merge compliance.
- **Other harnesses (`B2-5`):** Codex CLI (`.codex/hooks.json`, `PreToolUse`), Cursor (`.cursor/hooks.json`, `preToolUse`), Copilot coding agent (`.github/hooks/*.json` on default branch; timeouts fail open), Gemini CLI (`.gemini/settings.json` `BeforeTool`; reads `AGENTS.md` when `context.fileName` includes it; folder-trust default docs conflict), and OpenCode (`opencode.jsonc` `permissions` deny + `.opencode/plugins/`). None hard-guarantees issue creation before external edits (`B2-6`).

## Still unproven before live probes

All 19 live assumptions (`A1` through `A19`) are summarized here with full probe steps and fallbacks in Context part 07: Live probes:

- **Stage 0 (`S0-2`):** `A13` (Claude static deny text).
- **Stage 2 (`S2-P`):** `A1` (`epic/*` up-to-date enforcement), `A2` (agent App creating `epic/E` and `plan/E`), `A3` (non-default auto-merge, non-blocking), `A4` (sub-issues on public/private personal Free), `A5` (parent auto-close on last child close), `A11` (squash message title + blank/notes body), `A14` (competing branch/PR claims), `A16` (session-kind App identity).
- **Stage 4A (`S4A-P1`, `S4A-P2`):** `A6` (no-rights signal + `workflow_run` `main` judge), `A7` (own-diff approval survival across clean base updates), `A9` (base-retarget check/approval reuse), `A12` (App manifests and `main`-only environment on org and personal accounts), `A17` (repo-level secret visibility to branch workflows), `A19` (ruleset JSON re-import without duplication).
- **Stage 5 (`S5-P`):** `A8` (keeper sweep updates, merges, and conflicts), `A10` (keeper release-please notes, bumps, and tags).
- **Stage 6B (`S6B-P`):** `A15` (pinned reusable action across Windows, macOS, Linux), `A18` (keeper read-only permissions across all settings fields).

### Answers most likely to change after live tests

1. Issue types, sub-issues, and GitHub Apps on free private personal repos (docs state no plan gate rather than an explicit free guarantee).
2. Deploy-key push workflow triggering (not documented on fetched pages).
3. Static Claude `permissions.deny` model-facing text (`A13`).
4. OpenCode and Gemini default folder-trust prompts (Gemini docs conflict across pages).
5. Same-head check reuse (`A9`), approval survival after base updates (`A7`), and non-default auto-merge (`A3`).

## Design choices and alternatives considered

| Choice | Alternatives rejected | Why chosen | Cost |
|---|---|---|---|
| One PR approval gesture for every explicit OK | Comment `/ok` codes; owner-only labels | GitHub verifies owner identity natively; `Gate` checks own diff and pre-listed OKs | Changing own diff voids prior approval |
| Separate `plan/E` PR and landing OK per epic (`Q4 = A`) | Plan on draft epic PR; landing OK only | `plan/E` preserves plan approval permanently and stops unwanted epics early | Two owner reviews per epic |
| Explicit child close at merge into `epic/N` | Wait for epic landing (10-link cap); child `Closes` (ignored on non-default) | Scales past 10 children and keeps open/closed status accurate (`B1-5`) | Abandoning an unlanded epic adds `not delivered` comments |
| Strict up-to-date `main`/`epic/*` + direct child merges | Merge queues everywhere (unsupported on `epic/*` and personal accounts) | Works on public personal Free (`winzelle-projects`); keeper sweep handles `main` updates and unarmed approved merges | More rebases/merges from base; conflict resolution |
| Two Apps (agent + keeper, `Q7 = A`) | One App (cannot isolate `Gate`/releases); always keeping 3rd admin App | Drops the separate admin control plane and admin App; keeps `controlRepo` as kit source; settings stay in repo with keeper drift checks (`A18`) and owner ruleset import (`A19`) | Owner imports ruleset files manually on GitHub |
| No-rights signal + `workflow_run` judge (`A6`) | Branch workflow judging itself; default `pull_request_target` | `main` judge holds keeper key and never executes PR code; sweep catches missing signals | Two-workflow event plumbing; `pull_request_target` fallback only for one exact path |
| Read-only project tests aggregated by `Gate` | Dedicated privileged test runner | Minimizes privileged code; child test edits are listed for owner epic-landing review | `Gate` must match every required check name |
| Durable own-diff approval across clean base updates | Dismiss on every `main` advance; never dismiss | Avoids repeated owner clicks during parallel work while keeping own-diff integrity | Requires proven diff comparison (`A7`) |
| Minimal branch/PR claim + broader stale takeover | Complex session-lease ceremony | First push settles races; PR `Now`/`Next`/`Tried` enables cold takeover | Quiet active stale drafts can be taken over |
| `Look` and `On` only (no permanent `Watch` mode) | Permanent partial-enforcement mode | `Look` is repeatable and read-only; `On` enforces the three non-switchable rules | Real cutover step; rollback disables rulesets |
| Second-agent review on `main` including Dependabot, excluding release PRs | No second-agent review; reviewing children; reviewing release PRs | Owner decision (`Q5 = B`, 2026-12-22): catches main-bound defects and Dependabot trailers while owner personally reviews release PRs | Extra review session latency on `main` PRs |

## How the design and route were reviewed

1. **Target workflow design:** three independent candidate designs (simplest, best for one owner, easiest to adopt) were merged into one candidate and refined across two blind comparison rounds (three fresh review sessions per round) plus two independent verification passes checking every scenario, principle, and GitHub doc citation.
2. **Overhaul roadmap:** three reviewers in fresh sessions evaluated value for size, stage order/changeover, and coverage/evidence across two blind comparison rounds plus a final independent verification pass. That review established the early `S1A`/`S1B` split, moving `S2` whole epics ahead of `Gate`, and keeping `Gate` cutover safe (`S4B-8` -> owner apply `S4B-A` -> `S4B-9`).
3. **Owner resolution (2026-12-22):** the owner approved the full scope (`S0`–`S6D`), `S1B-H`, `S1B-K2`, `Q5 = B` (second-agent review on `main` and Dependabot PRs, not release PRs), accepting `C7`/`C9`/`C10`/`C11`, and converting `wianvdm/winzelle-projects` additively before retiring the admin runner in `S6D`.

**Review limits:** earlier comparison rounds reused model families between candidate generation and review, and no live GitHub tests ran during design or baseline inspection (all GitHub runtime claims remain marked for the probes in Context part 07).

## Ideas turned down and fixed-principle boundaries

### Ideas turned down

| Rejected idea | Why turned down |
|---|---|
| One GitHub App for everything | Branch runs could spoof `Gate` or create release tags without owner OK |
| Approving by typing `/ok` codes in comments | Duplicates native PR approvals and needs comment-history policing |
| Keeping owner-only labels permanently | Requires extra label-stripping automation; `Gate` reads owner PR reviews directly |
| Closing child issues only at epic landing | Hits GitHub's 10-link PR limit and leaves finished child tasks looking open |
| Wildcard `epic/*` or per-epic merge queues | Wildcard queues are unsupported (`B1-1a`) and personal accounts lack queues (`B2-1`) |
| Universal pre-edit guarantee across all harnesses | Client hooks can be disabled or fail open (`B2-6`); server `Gate` is the real boundary |
| Permanent `Watch` mode between `Look` and `On` | Invites staying half-adopted; repeatable `Look` + verified `On` is cleaner |
| Running project tests in a privileged `main` runner | Unnecessary privilege and attack surface |
| Freezing an entire epic when checks go red | Blocks its own repair PR; strict `epic/*` plus epic-red guidance handles it cleanly |
| Replacing open PRs when adopting an existing repo | Adds churn; linking existing branches to trusted issues is sufficient |
| Letting agents share the owner's CLI login | Breaks independent approval separation (`B2-3`) |
| Building `Gate` before whole epics (`S2`) | Delays whole-epic relief behind 4,000+ lines of `Gate` work unnecessarily |
| Full clean rewrite | 11,814 code lines and 14,150 test lines already work and are reusable locally |
| Changing required checks and dropping old jobs in one PR (`B10`) | Would remove the required checks the PR itself is waiting on (bridge `B10` in Context part 06) |
| Broadening `failure-alert` beyond release/deploy (`K3`) or `C11` ordering | Unneeded noise/complexity; deferred outside this Epic |
| Generating fixtures to delete historical logs/specs | High line-deletion churn with zero daily relief |

### Fixed boundaries (changes require a new owner principle or decision)

Do not introduce any of these without an explicit owner decision: one shared App for agent and `Gate`; merging to covered branches without a linked issue; an `off` switch for required checks; agent-approved exceptions; mandatory owner review on every epic child; native stacked PRs; private Free `On` without required rulesets/reviews; or weakened epic/release approval gates.
