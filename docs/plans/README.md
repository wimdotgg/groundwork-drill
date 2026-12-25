# Epic plans

An Epic numbered E has exactly one plan file: `docs/plans/E.md`. For Epic #50, that is `docs/plans/50.md`.

The file is required for a landing from `epic/E` and for nothing else. An `issue/N` PR neither needs nor edits a plan.

Checked from #363, used for new Epics from #367 ([spec 7.1](../spec.md#71-epic-branches)): the ready, plan-only `plan/E` PR to `epic/E` changes only `docs/plans/E.md`. It carries no closing keyword.

A plan states:
- the goal and the criteria it covers;
- the children and their order;
- the risks and the way back.

The owner reads the **merged** file, then applies `accepted` to the Epic. In this interim design the label is not tied to a plan SHA, so a later plan edit does not void it.

A changed goal, criterion or needed child goes through a new `plan/E` PR. The session tells the owner, who re-reads the merged change and removes `accepted` if they disagree.

Overhaul Epic #334 predates plan files and has no `docs/plans/334.md`. Overhaul logs, probes and gate records stay in `docs/overhaul/`, outside this contract.
