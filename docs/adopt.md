# Adopting an existing repository

Three steps: **Look** reads and reports, **install** adds groundwork's files in one pull request, **On** makes the rules binding. What exists stays as it is unless you decide otherwise for that item. The contract is spec 14.5. Placeholders follow [setup.md](setup.md), whose Part 1 comes first; `<account>/<repo>` is the repository to adopt, in an organization or on a personal account. On any account other than the organization of Part 1 the Apps have to be public first, or the account needs a pair of its own ([setup.md](setup.md#existing-repositories), step 1).

A repository counts as adopted only when the drill of On has passed. Look and the install enforce nothing; the rules bind from the import on, and the drill proves them. All three steps have run once from start to end, on a fresh personal repository, on 2026-12-29: [log](overhaul/log.md), "stage 6A closing".

**Which projects still use the admin runner:** every project made by `bootstrap`, and every repository converted with `adopt: true` ([the older way](#the-older-way-bootstrap-with-adopt), which replaces rulesets and labels). They keep it until Stage 6D (#346). A repository adopted by the three steps here never needs it.

## Look

- **Agent:** runs `node scripts/agent/token.mjs exec -- node scripts/look.mjs <account>/<repo>`. It only reads and can be repeated at any time. On a personal account, which has only the types Task, Bug and Feature, it adds one `--type-label LABEL=Type` for each type that a label stands for, such as `--type-label type:maintenance=Chore`.
- **Owner:** reads the first line. `BLOCKED` names what stops On, each with its next step. `NOT PROVEN` means no blocker, but fields that Look could not read; today that is the best result. Follow the `NEXT` of every line under `unreadable`: most name a page for you to check, some name work for the agent.
- **Owner:** also checks what Look does not read: who may bypass the existing rulesets, classic branch protection, and the environments.
- **Verify:** the report lists every open issue, open pull request, label, ruleset, workflow and tag. A second run prints the same text.

Common blockers: the repository is private, the default branch is not `main`, a repository-level secret exists (GitHub refuses that list to the agent App, so you read the page that Look names), a push to `main` deploys, releases do not go through a pull request, or a ruleset has the name of one of ours. They do not stop the install.

## Install

- **Agent:** opens a setup issue in `<repo>`, clones `<repo>`, and in a groundwork checkout at a release tag runs `node scripts/gw.mjs install <account>/<repo> --clone <folder> --issue <N>`. The first run writes the decision file, `.artifacts/adoption/<account>-<repo>.json`, with `keep` for every collision, and lists the words that are possible for each. It refuses first when something of yours is in the way of `.github/groundwork/config.json` or `kit-version.txt`: move that, then run it again.
- **Owner:** decides each row. The agent puts the words into the file:

| Your file | `keep` | `merge` | `add-beside` |
|---|---|---|---|
| `.gitignore`, `.github/CODEOWNERS` | yes | our lines above yours, so yours win | yes |
| `AGENTS.md`, `CLAUDE.md` | yes | our marked block below your text | yes |
| `.github/workflows/ci.yml` and other workflows we ship | yes | no | yes |
| Issue and pull request templates, `SECURITY.md`, `.github/dependabot.yml` | yes | no | yes |
| `LICENSE`, your readme, your release files | yes, the only choice | no | no |

`keep` leaves your file alone, now and in later kit updates. `add-beside` puts ours in `.groundwork/groundwork/`, where nothing uses it until you move it. For example:

```json
"files": { ".github/CODEOWNERS": "merge", ".github/workflows/ci.yml": "keep", "AGENTS.md": "merge" },
"leaveOut": [],
"typeLabels": { "type:bug": "Bug", "type:maintenance": "Chore" }
```

A PR template you `keep` is what people get on GitHub's page. Agents' PRs use ours, `.github/groundwork/templates/pull-request.md`. To ask agents your own questions, add them to that file and list it in `.github/groundwork/kept-files.json`, so kit updates leave it alone.

- **Agent:** runs the same command again for the preview, with `--label` for each label the project's own checks want, then once more with `--write`. That opens one pull request from `issue/<N>`.
- **Agent:** adds a second commit to that pull request for what the project's own checks need; not every project needs all of it. A format, lint or test command that covers all files has to skip groundwork's files, or the install itself fails it. Each required check of the project also has to run for pull requests into `epic/*`, because Gate waits for it there too. A check of the project on the text, labels or issues of pull requests has to leave those of the agent App and the release App to Gate.
- **Agent:** names the project's real test in `checks.required` of `.github/groundwork/config.json`, in the same commit. The install leaves that list out, and Gate refuses every pull request without it. Later it needs a pull request of its own with your approval.
- **Owner:** reads the pull request: files with a decision, files added, workflows that start after the merge, what Look found and could not read. Merge it under the rules the repository has now; groundwork never merges it.
- **Verify:** the project's rulesets, labels and settings are unchanged, and so is every issue but the setup issue, which the merge closes. Way back: revert this one pull request.

If the default branch moves before the write, the command refuses: rename the decision file, run again and carry the words over.

## Existing issues

Every issue that existed, open or closed, is on a list, `.github/groundwork/adoption.json`, and stays as it is. `issue-format` does not check it and `next` does not offer it. The list never changes.

To work on one, the agent picks it up: `node scripts/gw.mjs pick-up --issue 103 --type Chore --size S --sections <file>` shows the new text, and the command it prints at the end writes it. An issue #103 before:

```markdown
The contact page still shows the old phone number.
```

After, shortened:

```markdown
<!-- groundwork:picked-up -->
## Outcome

The contact page shows the current phone number.

(the other required headings, filled in)

## Original text

The contact page still shows the old phone number.
```

- The original text is unchanged and stays last.
- The parent stays. If #103 hangs under #90 and no Epic stands above it, #103 is a standalone task and still hangs under #90.
- A native issue type wins. Without one, a label counts that `issueTypeLabels` names exactly, such as `type:maintenance` for `Chore`; two such labels are refused.

## On

The order matters: rules that require Gate before it has passed a pull request there would stop every merge.

- **Owner:** the steps under "Existing repositories" in [setup.md](setup.md#existing-repositories): both Apps, the keeper key in an environment that only `main` can use, and `GATE_MODE`.
- **Agent:** once Gate has passed one pull request, runs `node scripts/gw.mjs on <account>/<repo>`. It writes the rulesets as files, named `groundwork-main` and so on, and lists the labels of ours that are missing; `--create-labels` adds them.
- **Owner:** imports the files under Settings, Rules, Rulesets, and reads each bypass list before **Create**: only `groundwork-release-tag-creation` has an entry, the release App. Your own rulesets stay.
- **Agent:** runs the drill at once, `node scripts/gw.mjs drill <account>/<repo>`, with each `--name` that `gw on` got. It takes several runs, as described below the table, and each run first reads the live rules and that the agent App can bypass no branch ruleset of On. It proves that a forbidden merge and a forbidden tag are refused, that a missing or forged Gate does not count, that Epic branches can be created, and that the squash text is right.
- **Owner:** if the drill fails, Settings, Rules, Rulesets: set each ruleset that its way back names to **Disabled**, and no other. The repository is not On, and your own rulesets go on protecting it. The agent repairs the cause and runs Look and `gw on` again; you set the rulesets back to **Active** when it asks for that, and the drill starts over.
- **Agent:** only after the drill has printed `passed`, handles each pull request that is older than the adoption (`adoptedAt` in `adoption.json`), one at a time. Gate may judge them earlier, but nobody takes them on before that:

| Open pull request | What happens |
|---|---|
| Yours or a trusted author's | Keeps its branch, commits and author; it links an open trusted issue and needs evidence and reviews like any other |
| Dependabot's | The same, with an issue of type Chore |
| An outsider's | You adopt it through a new issue, or close it, first |
| An unknown bot's | Treated as an outsider's |

### The drill with one person and one computer

Every run prints which of the six steps are proven and what comes next. Rerun it until its last line says `passed`; until then it exits 1. The owner leaves `GATE_SWEEP_LANES` unset until then, because a lane may merge or update the pull requests of the drill before their proof is made. After `passed` they switch the lanes on, one at a time.

1. The first run makes two drill issues, and a rerun a minute later tries to merge a commit whose Gate is a forged commit status. The drill closes that pull request itself.
2. A worker claims the first issue in a clone of the project. The last commit of its pull request has `[skip actions]` in the message. Mark it ready and rerun the drill, which tries to merge it without a Gate result. Leave it alone for 30 minutes, then start the sweep with `node scripts/agent/token.mjs exec -- gh workflow run gate-sweep.yml`, because the scheduled one can take hours. When it has finished, rerun the drill.
3. Once step 5 is proven, the worker pushes an ordinary empty commit. The review comes from a second top-level session on the same machine with its own session ID, started with `Review the open groundwork PRs`. Merge with the command that the drill prints.
4. The second issue removes the file again, with Release notes and the same kind of review. Rerun the drill.

## The older way: bootstrap with `adopt`

Bootstrap can turn a repository that already holds code and history into a groundwork project in place, instead of creating a new one (owner decision Q4 C in the onboarding epic). It never does so by default: you opt in per run. The contract is spec 14.4; the pass 1 steps around it are spec 14.2. This guide assumes `<org>` is set up and has a release tag ([setup.md](setup.md) Part 1). Placeholders follow setup.md: `<org>`, `<owner>` (your login, `accounts.owner` in `config.json`), `<repo>` the repository to adopt.

Supported on any OS Claude Code runs on (owner decision Q7 A); nothing here has run live yet, so treat each step as expected and verify it.

Each gap below names what you do (**Owner**), what the agent does (**Agent**) and how to check it (**Verify**). Work through them before the opt-in run: every failing preflight row stops `apply` before any write.

## 1. The opt-in command

- **Owner:** move `<repo>` into `<org>` if it lives elsewhere: https://github.com/<owner>/<repo>/settings, "Transfer ownership". Bootstrap only looks in `<org>`, and a repository outside it fails as `absent or private`, which does not say why.
- **Owner:** make `<repo>` public if it is private. Groundwork runs on public repositories only (spec D1: rulesets, environment reviewers, CodeQL and secret scanning are free there), and bootstrap reads the target with tokens that see public data only, so a private repository looks absent and is refused. Going public exposes the whole history and every issue, and a clone made while it is public cannot be recalled: check the history for secrets first and rotate any you find.
- **Verify:** https://github.com/organizations/<org>/settings/installations lists the agent, admin and release Apps with "All repositories", and https://github.com/<org>/<repo> shows "Public".
- **Agent:** runs `node scripts/agent/token.mjs exec -- node scripts/admin/request.mjs bootstrap --repo <repo> --args '{"description":"...","adopt":true}'`, with `"replaceRulesets":[...]` added once the plan lists repository rulesets (section 5). `adopt` takes `true` only; any other value fails with `adopt must be true when given`. On Windows, run this command in Git Bash.
- **Owner:** open the run URL and read the `plan` job summary before you approve. It prints `Adoption preflight against vX.Y.Z: N failing row(s)`, the target head, one `ok` or `FAIL` line per row and the `report` lines. With failing rows the outcome line reads `Apply stops before any write`; fix the rows and request a new run instead of approving.
- **Verify:** the summary shows `0 failing row(s)` and the outcome `If the target is still foreign when apply runs, apply merges the kit into main at the target head`.

How the opt-in reads each target state:

| State | Without `adopt` | With `adopt: true` |
|---|---|---|
| absent | creates a new repository | refused: `adopt: <org>/<repo> is absent or private (these tokens read public data only), nothing to adopt` |
| private (inspects as absent) | tries to create it and fails on the taken name | refused, same message as absent |
| fresh (`auto_init` only) | resumes bootstrap | refused: `adopt: <org>/<repo> is fresh, nothing to adopt` |
| groundwork project | resumes bootstrap | resumes bootstrap; `plan` says `the target is a groundwork project` |
| anything else | refused: `<org>/<repo> exists and is neither a groundwork project nor a fresh auto_init repository` | preflight, then the kit merge |

## 2. Preflight rows

Failing rows (any one stops `apply`):

| Row | Fails when | Fix |
|---|---|---|
| `default branch` | not `main` (`<branch>, must be main`) | section 3 |
| `empty repository` | no commits | push a first commit; without one there is nothing to merge into |
| `archived` | archived | unarchive in Settings, General |
| `protected main` | `main` is protected; the detail names the source: `set by a classic branch protection rule`, `set by a ruleset: <names>` or `set by a ruleset outside this repository` | section 5 |
| `collisions` | a kit path exists with other content, a kit path or one of its folders exists in another case (`<path> differs only in case from a kit path`) or as another type (`<path> is a tree`, `<path> is a symlink`), or a root or `docs/` CODEOWNERS exists without `.github/CODEOWNERS` (`<path> would be shadowed by .github/CODEOWNERS, move it there`) | section 4 |

Long lists in a row are cut at 120 characters to `and N more`, so a row is a hint, not the whole list. Reported rows, which never fail: `rulesets the sync deletes` (one uncut row per repository ruleset: name, enforcement, target; `none` when there is none), `labels the sync deletes`, `v* tags`, `environments`, `open issues failing issue-format`, `license`, `secrets` (`not read; check them in the browser`) and `merge settings` (`not read; pass 1 sets squash-only`). `apply` reruns the failing rows itself and stops with `adopt preflight failed: <row>: <detail>` on any of them.

## 3. Default branch named `main`

- **Owner:** in the browser, https://github.com/<org>/<repo>/settings, "Default branch", rename it to `main`. GitHub moves open PRs and redirects the old name. Local clones need `git branch -m <old> main` and `git fetch`.
- **Agent:** nothing until the rename is done; then reruns the request.
- **Verify:** the preflight row reads `ok default branch: main`.

## 4. Kit merge into the existing tree

The kit tree is the one a new project gets (spec 14.2 step 5): the release tag's tree without the control-repo paths, owners and placeholders filled, plus `kit-version.txt`, `version.txt` (`0.0.0`), an empty `CHANGELOG.md`, `.release-please-manifest.json` (`{}`), the `scripts/verify` stubs, the deploy stubs under `scripts/stubs/deploy/` and `docs/README.md`. Adopt writes it over the head apply's own preflight read (section 10), as one commit `chore: bootstrap from groundwork vX.Y.Z`.

- **Kept:** every project path the kit does not ship, byte for byte; any root readme or license file in any case, whatever its type (the kit `README.md` goes in only when the root holds no readme in any case or extension). Adopt never adds a `LICENSE`, beside a license file or in place of a missing one (owner decision in the onboarding epic); the `license` row names the project's files or says `none; adopt adds none, the repository owner picks one`.
- **Appended:** `.github/CODEOWNERS`. The project's lines stay and the kit lines, naming `@<owner>`, go after them, so the kit rules match last and win on kit paths.
- **Refused:** any other kit path the project holds with different content. Likely ones: `.gitignore`, `.gitattributes`, `AGENTS.md`, `CLAUDE.md`, `SECURITY.md`, `CHANGELOG.md`, `version.txt`, `release-please-config.json`, `scripts/verify`, `scripts/verify.cmd`, `docs/README.md`, `.claude/settings.json`, `.github/dependabot.yml`, `.github/pull_request_template.md` and files under `.github/workflows/` and `.github/ISSUE_TEMPLATE/`. A kit path or folder the project spells in another case (`.github/PULL_REQUEST_TEMPLATE.md`, `.github/issue_template/`, `docs/readme.md`) is refused: a case-insensitive checkout would merge the two. A symlink at a kit path is refused, `.github/CODEOWNERS` included, because the merge would rewrite it into a regular file. Both rules exempt `README.md` and `LICENSE`, which the merge never writes over a project entry. A root or `docs/` CODEOWNERS is refused too: GitHub reads `.github/CODEOWNERS` first, so the kit file would shadow it.

- **Owner:** decide per collision: rename the project file (`CHANGELOG.md` to `HISTORY.md`) or delete it, and the kit writes its own. Copying the file from the release tag does not help: several kit paths are built, not copied (`CHANGELOG.md` empty, `version.txt` `0.0.0`, `scripts/verify` and `docs/README.md` stubs, workflow references pinned to the tag's commit), so the tag's blob still collides. Move a root or `docs/` CODEOWNERS to `.github/CODEOWNERS`, keeping its rules. Commit to `main` through the project's own process; groundwork rules do not apply yet.
- **Owner:** rewrite every owner in the project's CODEOWNERS lines to `@<owner>`, or drop those lines. The closing `check` has a `codeowners` row that fails while any line names another owner, a team or an email, and a failed row fails the bootstrap run (spec 14.2 step 10). Do it before adoption; if a line slips through, the rest of pass 1 has applied by then, so fix the file by PR and run `check --repo <repo>`.
- **Agent:** lists the collisions from the `plan` summary (it cuts long lists to `and N more`; the agent can diff the target tree against the release tag for the whole list), then reruns the request once `main` is fixed.
- **Verify:** `ok collisions: none`. After apply, https://github.com/<org>/<repo>/commits/main shows the bootstrap commit with the preflight head as its parent, and the project's files unchanged.

## 5. Rulesets replace branch protection

Pass 1 applies the kit rulesets (`main`, `issue/*` branches, `v*` tag creation and immutability) last. Anything that already protects `main` would fight them, and removing it is a destructive admin action, so it stays yours. The sync also deletes every repository ruleset the kit does not declare and overwrites one named like a kit ruleset. Organization rulesets are left alone. Bootstrap deletes only the rulesets you name in `replaceRulesets`, on the first run and on any rerun (spec 14.4).

- **Owner:** read the `protected main` row. A classic rule: delete it at https://github.com/<org>/<repo>/settings/branches. A ruleset of `<repo>`: disable it at https://github.com/<org>/<repo>/settings/rules, and the run replaces it once named. A ruleset outside this repository: exclude `<repo>` from the organization ruleset first (expected to fail the row, not verified).
- **Owner:** read the `rulesets the sync deletes` rows. To keep a ruleset, export it before you approve (its menu on the rules page has "Export"; that is the full copy, bypass actors included) and add it to `.github/groundwork/rulesets/` by PR after adoption. A ruleset named like a kit one in other case fails pass 1 after the kit commit (`differs from desired ... only by case; rename one`): rename or delete it first.
- **Agent:** copies the name literals from those rows into `replaceRulesets` as they stand (a long name spans `ruleset name part i/n` rows: join the bracket contents in order) and requests the run again, `[]` when the row reads `none`. With any repository ruleset on the target and no `replaceRulesets`, apply refuses.
- **Verify:** the preflight row reads `ok protected main: not set`; when the live rulesets changed after `plan`, apply refuses before its first write, naming the difference (reason and advice first, then `named but absent: ...` and `not named: ...`); a finished run's summary lists `- rulesets named for replacement:` with the name literals in one code span. After apply, the rules page lists only the kit rulesets and `request.mjs probe --repo <repo>` prints `push probe rejected: main is protected`.

## 6. Label sync deletes the project's labels

`labels.json` is the whole list. Before the kit merge, apply only creates the kit labels `<repo>` lacks (`dependencies` included), so a refused commit changes no project label. After the commit lands, the full sync runs: kit-named labels (compared case-insensitively) get the kit colour and description, and every other label is deleted, which removes it from every issue and PR. There is no undo and no keep list.

- **Agent:** before the request, works out the full list itself, because the `plan` row is cut: `node scripts/agent/token.mjs exec -- gh label list --repo <org>/<repo> --limit 1000 --json name,color,description`, minus the names in the release tag's `.github/groundwork/labels.json` (case-insensitive). For each remaining label it saves `gh issue list --repo <org>/<repo> --label "<name>" --state all --limit 1000 --json number,title` and the same with `gh pr list`, each through the wrapper. Everything goes to `.artifacts/adopt-<repo>/` in the agent's clone of the control repository (gitignored there, on your machine), and the agent names the path to you.
- **Owner:** read the export before you approve and keep a copy outside the clone. A label that must survive goes into `.github/groundwork/labels.json` by PR after adoption; `apply-settings` recreates it, and the export says which issues and PRs to label again.
- **Verify:** `.artifacts/adopt-<repo>/` holds the label list and one issue list and one PR list per deleted label before you approve; after apply, the summary shows `- labels (missing kit labels): N created`, then the full sync line and `- labels (final pass): ...`; https://github.com/<org>/<repo>/labels matches `labels.json`.

## 7. Squash-only merges through a queue

Pass 1 sets squash merge only (merge commits and rebase merges off, auto-merge on) and the `main` ruleset adds the merge queue and squash as the only merge method, whatever the project used before. Branches merge by squash commit titled after the PR.

Pass 1 changes more repository settings from `.github/groundwork/settings.json` (spec 10): wiki, projects and discussions off, branches deleted on merge, the default workflow token read-only, and actions pinned to a full commit SHA. The project's own workflows are kept and keep running under those settings: one that uses an action by tag (`actions/checkout@v4`) or writes with the default token fails until it pins SHAs or declares `permissions:`. The kit `ci.yml` security job (actionlint, zizmor) also scans them.

- **Owner:** tell contributors; open PRs built for merge commits land as one squash commit each. Merges go through the queue: `gh pr merge <n> --auto --squash`. Export wiki pages and project boards you want to keep before the run.
- **Agent:** after adoption, a Chore pins the project's workflows to SHAs and adds `permissions:` where the security job flags them.
- **Verify:** `check --repo <repo>` passes; a PR page offers only "Squash and merge" via "Merge when ready".

## 8. Existing issues fail `issue-format`

Groundwork issues need the headings of `.github/groundwork/templates/`. `issue-format` runs on issue events (opened, edited, reopened, typed, untyped), so an old issue gets `needs-format` the next time it is touched. Either way `next` never offers it: it has no accepted epic, no required sections and no size label.

- **Owner:** decide which old issues matter. Accept the "Project setup" epic first (setup.md Part 2), then ask a planner to turn the ones you keep into epics and tasks from the templates, linking the old issue as context. Close the rest or leave them as backlog.
- **Agent:** the planner writes new issues from the markdown twins and links the originals; it never edits an untrusted author's issue into a task.
- **Verify:** the `open issues failing issue-format` count in `plan` is the size of the backlog; `next` lists only the new tasks.

## 9. Existing tags and secrets

**Tags.** After apply, the tag rulesets let only the release App create `v*` tags and block deleting or moving them, existing ones included. Release-please starts from `.release-please-manifest.json`, which the kit writes as `{}`, with `version.txt` at `0.0.0` and `initial-version` `0.1.0` in `release-please-config.json`. Expected, unproven: with `v*` tags already present it may propose a version that already exists.

- **Agent:** names the highest `vX.Y.Z` from `git ls-remote --tags` on `<repo>`, compared as versions; the `v* tags` row is cut and sorted as text (`v0.10.0` before `v0.2.0`).
- **Owner:** with tags, accept the "Project setup" epic (the Chore needs an accepted epic to be ready), then approve a Chore PR that sets `.release-please-manifest.json` to `{".": "X.Y.Z"}` and `version.txt` to `X.Y.Z` (both are code-owner paths). Approve no release PR until that Chore has merged: any merged PR dispatches release-please, so a release PR can open first, and a release on an existing tag would publish at the old commit and start `deploy.yml` (expected, not verified). With no tags, the first release is `v0.1.0`.
- **Agent:** claims that Chore as soon as the epic is accepted.
- **Verify:** the next release PR by the release App proposes the version after `vX.Y.Z`.

**Secrets.** Bootstrap holds no Secrets grant, so `plan` neither reads nor moves them. Groundwork keeps secrets in environments restricted to `main` (`release`) or `v*` tags (`production`); repository secrets reach any workflow on any branch. Pass 1 creates `release` and `production` and leaves the project's other environments in place.

- **Owner:** in the browser, https://github.com/<org>/<repo>/settings/secrets/actions, note the repository secrets. After pass 2 prints the deploy secret names, enter each in the `production` environment and delete the repository-level copy. Retire or merge the project's own environments listed in `environments`.
- **Agent:** lists the production secret names in `settings.json` (setup task 04), so pass 2 prints them.
- **Verify:** the repository secrets page is empty; `check --repo <repo>` passes after pass 2.

## 10. Apply order and recovery

Apply runs, in order (spec 14.4):

1. Reads the target again and repeats the failing rows; stops on any. This read, not the `plan` you approved, pins the head: a push to `main` between `plan` and approval is merged over without a refusal, and the reported rows are not read again, so a label added after `plan` is deleted unlisted.
2. Validates the kit settings files, so a bad file fails before any write.
3. Checks `main` is still the head step 1 read, then reads the repository rulesets and refuses unless their names equal `replaceRulesets`.
4. Creates the missing kit labels only.
5. Checks the head again, posts the kit blobs and a tree over step 1's tree, commits with that head as parent and moves `main` with `force: false`.
6. Full label sync, then settings, rulesets, `GROUNDWORK_READY`, the "Project setup" epic, a final labels pass and `check`, as for a new project.

- **Owner:** freeze `main` (no merges, pushes or new labels) from the request until the run ends.
- **Verify:** `- target head:` in the apply summary equals `target head:` in `plan`. If not, compare the two commits and the label export before going further.

If `main` moved after step 1, apply refuses with `<org>/<repo> main moved from <old> to <new> after the adopt preflight; no commit was made, rerun bootstrap`, or, when it moves between the commit and the ref update, `<org>/<repo> main moved during the commit; no ref update was made, rerun bootstrap`. Nothing of the project changed, but kit labels created in step 4 stay; a rerun reuses them. Request a new run: it reads the new head and prints a fresh preflight. A failure after step 5 is resumed by running the same command again: the target is then a groundwork project and every later step is idempotent. Rerun with the same `adopt` and `replaceRulesets` arguments: its `plan` lists the repository rulesets again, marking the kit's own as `kit ruleset, kept` (naming one is harmless), and the rulesets step refuses, changing no ruleset, while one the kit does not declare is not named. Until pass 1 has finished, recover with this bootstrap rerun only, never `apply-settings --repo <repo>`: run as its own op it has no `plan` rows and deletes every undeclared repository ruleset, named or not.

After pass 1, continue with setup.md Part 2 from step 2 (the probe). When step 3 defines `.github/groundwork/hotspots.json`, use exact paths or directory prefixes: `next` and `plan-lint` match a path equal to an entry or under its directory prefix, not glob patterns.
