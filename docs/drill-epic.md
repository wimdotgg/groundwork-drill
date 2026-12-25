# Classic Epic drill

Epic #43 exercises the current reviewed Epic path in the disposable drill repository. Its merged plan lives at `docs/plans/43.md`; plan PRs #46 and #49 established the goal, ordered children, sync and landing rules.

## Completed stages

- Owner acceptance approved the Epic, and draft landing PR #59 opened from `epic/43` to `main`.
- Sync PR #60 merged `main` into `epic/43` once, as merge commit `4c743031f4fe1a1ff801211a325dd203ece0122c`, before the protected-change child. The sync had no conflicts.
- Protected-change child #44 merged through PR #61 as squash `908ce6ec341db4cc8c41ced71a9d3124ce6a3080`. It added one comment-only line to `.github/workflows/deploy.yml` without changing deployment behavior.
- Integration child #45 adds this document after #44 completed. Plan version 3 records the corrected order while #45 is open, making the stale-branch refusal observable before #45 updates and merges.

## Execution order

The drill order is plan, owner acceptance, landing draft, sync, #44, #45, then plan version 3. The first two plan versions placed the sync after #44; version 3 corrects that record to match the rule change on `main` and the order that ran.

## Remaining landing

After #45 and plan version 3 merge, the remaining stage is landing PR #59. It becomes ready only after the current head receives its second-agent review and the owner reviews and approves the protected workflow change and other protected paths. The Epic then lands to `main` as one squash; Epic #43 remains open until the owner's acceptance and closure step.
