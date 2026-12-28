# Plan a Fork-and-Flush search

You coordinate the search. Each worker can try several candidates
before you compare scores. A round has two parts. First, workers explore
alternatives independently. Then the winner continues alone.

## How long should the search run?

Look at earlier trials on similar tasks. How long did a single worker
keep improving its score? Estimate the cost of that much work and
compare it with the approved limits.

The researchers usually set their budget near the point where a single
worker stopped improving. [Table 4](https://arxiv.org/pdf/2610.07447#page=16)
reports median active times of 5 to 107 hours for those runs. The
study did not test norm synthesis.

Allow separately for evaluating the starting candidate and the final
choice on reserved tasks. Record the remaining search budget and how
you will account for retries and incomplete trials. If you lack earlier
measurements, state what you assumed.

## Schedule the rounds

The [paper’s main schedule](https://arxiv.org/pdf/2610.07447#page=6)
starts four workers at 0%, 33% and 66% of the search budget. Each
gets about 6% of the total at each fork. The winner continues alone
until the next fork or the end of the search. The paper measures
compute in credits based on token use.

### Example from an independent implementation

The paper used 10,000 credits for its job-shop scheduling task.
Here is how an [independent planner](https://github.com/hetankevin/fork-and-flush/blob/6b78c09783029ba96aecd9ad44346cbd50322a2f/skills/fork-and-flush/scripts/control.py#L16-L42)
divides that budget. To reproduce the example with the planner, run
`python3 control.py plan --budget 10000 --unit credits`.

| Round | Credits spent at start | Credits per worker | Extra credits for winner | Credits spent at end |
| --- | ---: | ---: | ---: | ---: |
| 1 | 0 | 600 | 900 | 3,300 |
| 2 | 3,300 | 600 | 900 | 6,600 |
| 3 | 6,600 | 600 | 1,000 | 10,000 |

In the first round, the four workers together spend 2,400 credits.
Only the winner spends the next 900. How many candidates they can
evaluate depends on the cost of each evaluation.

If only two workers can run at once, follow the [planner’s guidance](https://github.com/hetankevin/fork-and-flush/blob/6b78c09783029ba96aecd9ad44346cbd50322a2f/skills/fork-and-flush/references/budgets.md#L101-L106).
Run two pairs in turn from identical copies of the starting files.
Keep the first pair’s work out of the second pair’s files. Compare all
four together.

## Track the budget

Use the unit the operator approved. If the limit counts evaluations,
count each worker’s evaluations, even when two workers produce the
same candidate. With 20 development tasks, each evaluation covers
20 requests. Also budget for any live trials without the firewall
that you cannot reuse.

Track usage across all workers, including work you discard. In the
paper, workers never see the total or remaining budget. Resume a worker
in the same chat while it has budget left. Start fresh chats only at
the scheduled forks.

If no candidate qualifies in a round, leave the winner’s share unused.
Stop at the approved limit and report any unfinished comparisons.

Keep the schedule fixed even if scores flatten early. When the authors
waited for scores to stop improving, 15 of 25 runs exhausted the budget
before the first restart. [Appendix D](https://arxiv.org/pdf/2610.07447#page=15)
also compares two planned restarts with one restart halfway through.
Each schedule worked better on some tasks.

## Protect the best candidate

Make one focused change at a time. Evaluate a combination of changes
as a separate candidate. Record the worker, starting files, change,
validation and score in `candidates.md`. Mark any unmet requirements
before ranking candidates. List the tasks that improved or got worse.
Trace each loss or stall to the first missing fact or action that
prevented progress.

Keep a read-only copy of the best qualifying candidate and its evidence.
When candidates tie after applying the business’s preferences, keep
the current best. Give each new worker a writable copy. Preserve the
rest of the winner’s workspace, including what it already tried.

For example, the winner handled 18 of 20 requests correctly. Its next
change reduced that to 16. The new workers start from the files that
scored 18 and see the evidence for both scores.

The [authors’ worker instructions](https://arxiv.org/pdf/2610.07447#page=22)
describe this handoff. An [independent implementation](https://github.com/yikerman/fork-and-flush/blob/25a5ededa4b98c68ea5b672d5c6b680c503561ae/src/fork_and_flush/orchestrator.py#L187-L207)
shows how to keep the better of the inherited and new candidates.
