# Epic plans

An Epic numbered E has exactly one plan file: `docs/plans/E.md`. For Epic #50, that is `docs/plans/50.md`.

An Epic outside `legacyEpics` needs the file before its children can start, for their order and for its landing. An `issue/N` PR neither needs nor edits a plan.

Checked from #363, used for new Epics from #367 ([spec 7.1](../spec.md#71-epic-branches)): the ready, plan-only `plan/E` PR to `epic/E` changes only `docs/plans/E.md`. It carries no closing keyword.

A plan states:
- the goal and the criteria it covers;
- the children and their order, as list items or table rows that start with `#N`: `next` follows it. The plan names every task, not only the grouping issue above it, because the landing compares them;
- the risks and the way back.

The owner approves the current head of the `plan/E` PR, then it merges. The children can start when the file on `epic/E` is that approved version. Until #389, `PR metadata` also asks for the owner's `accepted` label on the Epic.

Every later version goes through a new `plan/E` PR with the owner's approval. While it is open, no child starts, unless it only moves whole items inside the same list. `next` and the inbox name the step that is missing.

Overhaul Epic #334 predates plan files and has no `docs/plans/334.md`. Overhaul logs, probes and gate records stay in `docs/overhaul/`, outside this contract.
