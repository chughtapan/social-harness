# Plan a Fork-and-Flush search

The coordinator sets a budget for the whole search. Each worker can
try several candidates before the coordinator compares their scores.
In one **round**, workers first explore alternatives in parallel. Then
the winner continues alone.

## Estimate the budget

Estimate the time, cost and number of requests per evaluation. Use
records from similar tasks. The authors of the paper usually set their
budget near the point where earlier single-worker runs stopped improving.
[Table 4](https://arxiv.org/pdf/2610.07447#page=16) reports median active
times of 5 to 107 hours for those runs, depending on the task.

If you lack comparable runs, use the approved limits and state your
assumptions. Account for every worker’s time and cost. Record how the
budget treats retries and incomplete trials before you begin.

## Set the schedule before starting

The [paper’s main schedule](https://arxiv.org/pdf/2610.07447#page=6)
starts four workers together. When they finish their share of the
budget, the winner continues alone. At about one third and two thirds
of the total budget, four fresh workers start from the winner’s files.
Each worker gets about 6% of the total at each fork.

The paper measures compute in credits based on token use. Workers can
try as many candidates as their share permits. If evaluations cost about
the same, you can count evaluations instead.

## Example with 100 evaluations for the search

Suppose the budget covers 100 candidate evaluations **after** allowing
for the starting candidate and the final check. This example uses the
paper’s proportions.

| Round | Four workers in parallel | Winner alone | Total spent so far |
| --- | --- | --- | ---: |
| 1 | 6 evaluations each, 24 in all | 9 more | 33 |
| 2 | 6 evaluations each, 24 in all | 9 more | 66 |
| 3 | 6 evaluations each, 24 in all | 10 more | 100 |

With 20 development tasks, each evaluation covers 20 requests. Across
100 evaluations that makes 2,000 trials with the candidate norms. For
live comparisons, also budget for any trials without the firewall that
you cannot reuse. Each trial can involve many messages and tool calls.

With fewer workers, divide the parallel budget among those available.
Count both evaluations if two workers produce the same candidate. If no
worker qualifies, leave the winner’s share unused. Stop at the agreed
limit and report any unfinished comparisons.

## Keep the evidence for each candidate

Have each worker make one focused change at a time. Evaluate a
combination of changes as a separate candidate. Record the worker,
starting files, change, validation and scores in `candidates.md`.
List the tasks that improved or got worse. Trace each loss or stall
to the first missing fact or action that prevented progress.

For example, suppose the winner’s best candidate handled 18 of 20
requests correctly. Its last change reduced that to 16. Give each new
worker the files that scored 18 and the evidence for both scores.
Keep a copy of the best qualifying candidate from the entire search.

## Why use a fixed schedule?

When the researchers waited for scores to stop improving, 15 of 25 runs
used up their budgets before the first restart. [Appendix D](https://arxiv.org/pdf/2610.07447#page=15)
also compares two planned restarts with a single restart halfway through.
Each schedule worked better on some tasks. The study did not test norm
synthesis.
