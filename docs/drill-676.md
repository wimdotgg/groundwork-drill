# Environments without a deployment

A trial for [wimdotgg/groundwork#676](https://github.com/wimdotgg/groundwork/issues/676). [PR 217](https://github.com/wimdotgg/groundwork-drill/pull/217) gave the jobs of Gate, its sweeps and the release workflows `deployment: false` on their environment. It merged on 2026-12-30 at 18:59:31Z as 8af9d8b8. Every run below but the last used that commit.

| Question | Run | Result |
|---|---|---|
| Does Gate post on a new head? | [gate 52818955959](https://github.com/wimdotgg/groundwork-drill/actions/runs/52818955959) | Yes, on PR 219: the check and the comment by `wimdotgg-release` |
| Does Gate pass a PR that is in order? | [gate 52821041197](https://github.com/wimdotgg/groundwork-drill/actions/runs/52821041197) | Yes, on PR 219 at head ea8f5d20 |
| Does the full sweep run? | [gate-sweep 52818686262](https://github.com/wimdotgg/groundwork-drill/actions/runs/52818686262) | Green; `drift` got its key |
| Does the sweep post? | [gate-sweep 52819356055](https://github.com/wimdotgg/groundwork-drill/actions/runs/52819356055) | Yes, on PR 219, with the key passed to the called workflow |
| Does the release job get its key? | [release-please 52818593638](https://github.com/wimdotgg/groundwork-drill/actions/runs/52818593638) | Yes, from `release` |
| Is a forbidden branch still refused? | [probe 52811825842](https://github.com/wimdotgg/groundwork-drill/actions/runs/52811825842), before PR 217 | Yes, for `main` and `release`, without a runner |

The newest deployment before the merge is 8967014974, of 18:58:25Z. It was still the newest after the second sweep.

Not seen: the job `act` of `gate-sweep.yml` and the job `release` of `release-sweep.yml`. Both were skipped, because there was nothing for them to do.
