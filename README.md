# groundwork

A template and rules kit for GitHub. AI agents plan, build, review and merge work. Deterministic gates (CI checks, rulesets, a merge queue) decide what lands. One human owner sets the goals and approves the risky steps. Status: `0.x`.

## Who it is for

A solo owner directing AI agents on GitHub:

- You work in a free GitHub organization with public repositories. Rulesets, the merge queue and CodeQL are free only there.
- You want one issue per PR, agents that claim a task and hand it over, and gates that do not rely on an agent's word.
- You run Node 24+ and Claude Code, on Windows, macOS or Linux. Other harnesses can follow [AGENTS.md](AGENTS.md) but lose the hooks and the client-side separation from your own GitHub login; only Windows has been run so far.

Built to run from any organization; only the `wimdotgg` instance has run it so far. Setup writes your org, owner and App names into `.github/groundwork/config.json` and `.github/CODEOWNERS`; nothing else needs a hand edit. The `wimdotgg` and `wianvdm` names left in the spec (its instance-values note says why), `LICENSE`, `CHANGELOG.md`, one example in the triage skill, and the tests and their fixtures describe the instance that built groundwork. The tests read a frozen copy of the config, so they stay green under your values. Whether a cloned CODEOWNERS gates protected paths for a new owner is unconfirmed ([setup.md, Notes](docs/setup.md#notes)).

## What you get

A new project starts with the CI workflows, rulesets, labels and agent scripts already in place. Agents work through a fixed loop (`next`, `claim`, build, `checkpoint`, ready, merge). Epic children merge into `epic/E` on green checks; PRs to `main` use its merge queue. You step in to accept epics, answer `needs-decision` questions, approve admin runs, protected-path PRs and production deploys, and merge releases.

## Get started

1. Once per organization: clone this repository (`git clone https://github.com/wimdotgg/groundwork.git`), open Claude Code in the clone and say `set up groundwork`. The `groundwork-setup` skill asks one consent question, then walks you through the org, three GitHub Apps (agent, admin, release), the agent key and the copy of this repository into the org as the control repo. Under answer B you run the owner wizard, `node scripts/owner/setup.mjs`, in your own terminal; it asks y/N before every write. Without Claude Code, follow part 1 of [docs/setup.md](docs/setup.md) by hand, about an hour, mostly in the browser.
2. For each project: an agent requests a bootstrap, you approve the run in the browser, then you accept the "Project setup" epic.

On Windows, run this JSON command in Git Bash.

```
node scripts/agent/token.mjs exec -- node scripts/admin/request.mjs bootstrap --repo <name> --args '{"description":"..."}'
```

Part 2 of `docs/setup.md` has the full per-project path, including pass 2 and updating a project with `node scripts/agent/token.mjs exec -- node scripts/kit-update.mjs <vX.Y.Z>`.

For chat intake, `node scripts/gw.mjs start --type Feature --size S --title "Add example" --body-file draft.md` validates a draft from `.github/groundwork/templates/`, then creates it through the agent App wrapper. Reuse an issue explicitly with `node scripts/gw.mjs start --issue N`; `--type Feature` also checks its type. Both paths print the claim command; run it before editing. A standalone parentless Feature, Bug, Chore or Spike may leave `## Serves` empty and needs exactly one of `size:S` or `size:M`; a child names `E` criteria of its nearest Epic. In Claude Code only, the `PreToolUse` edit guard refuses tracked-file edits and new non-ignored files outside `issue/N`, `epic/N`, `plan/N` and `sync/N`; other harnesses follow the written intake rule without that hook. `gw.mjs` holds this intake helper and `status`, never a general-purpose CLI.

To see what waits, run `node scripts/agent/token.mjs exec -- node scripts/gw.mjs status` (`--json` for scripts). It only reads: notices first, then answered questions, dead work and owner waits. Exit 1 with `github-unreachable` means the report is incomplete.

```text
Notices
  sweep-down: gate-sweep.yml: the newest full sweep is 30h old: https://github.com/OWNER/REPO/actions/runs/1
    next (agent): Inspect .github/workflows/gate-sweep.yml and its newest run, then start a full sweep: `node scripts/agent/token.mjs exec -- gh workflow run gate-sweep.yml --ref main`.
Answered (1)
  #41 feat: add export
    https://github.com/OWNER/REPO/issues/41
    6h old; answer: "Option B, CSV only"
    next (agent): node scripts/agent/token.mjs exec -- gh issue edit 41 --remove-label needs-decision && node scripts/agent/token.mjs exec -- node scripts/agent/claim.mjs 41 --session SESSION_ID --agent MODEL/HARNESS
Dead work (1)
  #52 fix: round totals
    https://github.com/OWNER/REPO/pull/52
    stale-draft; 11h old; session 3f2a
    next (agent): node scripts/agent/token.mjs exec -- node scripts/agent/claim.mjs 47 --session SESSION_ID --agent MODEL/HARNESS && node scripts/agent/token.mjs exec -- node scripts/agent/resume.mjs 47 --session SESSION_ID
Waiting on the owner (1)
  Protected-path PRs awaiting you (1)
  #55 ci: pin actions
    https://github.com/OWNER/REPO/pull/55
    opened 20h ago
    next (owner): review the changed files, then approve the current head
```

To turn a repository you already have into a project in place, see [docs/adopt.md](docs/adopt.md).

## Docs

- [docs/setup.md](docs/setup.md): one-time organization setup and the per-project path.
- [docs/adopt.md](docs/adopt.md): adopting an existing repository.
- [docs/workflow.md](docs/workflow.md): the flow for humans and where the owner steps in.
- [docs/spec.md](docs/spec.md): the specification; it wins over every other document.

Licensed MIT-0, see [LICENSE](LICENSE). Vulnerabilities: see [SECURITY.md](SECURITY.md).
