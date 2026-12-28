---
name: norm-synthesis
description: Design or revise Social Harness norms from a business’s requirements and recorded agent conversations. Use for new norm sets, field descriptions and trials of proposed changes.
---

# Norm synthesis

A customer’s Client Agent asks a repair shop’s Server Agent for an
estimate. The shop quotes $30. The customer can decline or approve the
quote. The shop can confirm the work only after approval.

A norm describes how the agents exchange messages. The shop’s norm
permits a confirmation only for the price the customer approved.
If the customer approves $30, the firewall blocks a confirmation for
$39. If the shop confirms $30 but records $39, only the work order
reveals the mistake.

For a first draft, follow steps 1 and 2. To evaluate one candidate,
continue through step 3. To improve a norm, use all five steps.

## Inputs

- The business’s policy and preferences, any existing norms and what
  you may change.
- Recorded conversations with each sender’s messages in order. Include
  role instructions, blocked messages, retries and business records
  when available.
- A configuration validator. To compare candidates, you also need
  replay or live trial tools and a budget.

## Outputs

A **candidate** is a set of norms the server uses together. Return
links to the recommended candidate directory and `candidates.md`.

Use any supplied paths and run ID. Otherwise choose a fresh run ID.
Save each candidate in `experiments/<run-id>/<candidate>/` with one
`norms/<name>.lisp` per norm.

The **study** consists of four files in `outputs/<run-id>/`. Keep all
four even for a first draft.

| File | What it answers |
| --- | --- |
| `task-card.md` | What does the business require? What does each agent know? |
| `analysis.jsonl` | What happened in each conversation? Which turns show it? |
| `candidates.md` | What did you try? What worked? Which candidate do you recommend? |
| `language-log.jsonl` | Which checks can’t the norm express, and why? |

## 1. Find what a norm can fix

Use **development tasks** to design and compare candidates. Keep
**reserved tasks** in a separate workspace for the final evaluation.
Keep each task and its retries together.

Even for a first draft, set aside whole tasks if none were reserved
and the remaining tasks still cover every required exchange. If each
task is the only example of a required exchange, use them all and
report that no independent tasks remain.

[Analyze each development conversation](references/trace-analysis.md)
before looking at grades. What did the agents agree to? Where did they
stall? Check the business’s policy. A refusal or referral may be the
right outcome.

Count recurring problems. Separate gaps in the exchange from agent
mistakes, tool failures and errors in the trial.

## 2. Prepare the starting candidate

Start with the existing norms or write a first draft. Explain which
exchanges it covers and which it leaves out.

### Decide who can send each message

Keep steps that depend on the same facts in one
[norm instance](../../docs/concepts/norms.md#instances-and-facts).
For the repair shop, one instance covers the whole estimate.

| Sender | Message | What the norm requires |
| --- | --- | --- |
| Client | Request an estimate | Give the ticket number from the receipt. |
| Server | Quote a price | Save the amount in cents as a fact. |
| Client | Approve or decline | Approval must match the quote. Declining ends the instance. |
| Server | Confirm work | Require approval and match the approved amount. |

Give messages with different permissions separate message types. Use
the [norm language](../setup/sections/norms.md) to express the sequence
with preconditions and effects. Compare values to saved facts and use
`:max-per-instance` to limit repetition.

### Choose the fields

Group details the sender already knows. Let it supply other values
later. Use identifiers the agents can discover, such as the ticket
number. Keep evaluator-only keys out of messages.

Use field types, formats and bounds for exact checks. For free-form text,
[check each text rule](references/field-descriptions.md). If only field
descriptions may change, preserve the rest of the norm.

Explain when to use each norm in its `:description`. Add a short Lisp
comment where agents might confuse two message types or need to recover
from a missing reply.

### Validate the configuration

For every candidate, walk through a normal request, a refusal and a retry
after a block. Check who can speak next and whether starting another
instance or choosing a different norm could bypass a required step.

Run `sharness validate-config <candidate>` on the directory containing
`norms/`. Confirm that it lists every norm.

**For a draft alone, stop here.** Report coverage, validation and what
remains unverified. Label messages you wrote from plain conversations
as examples.

## 3. Choose how to evaluate candidates

One **evaluation** covers one candidate on all the development tasks.
Use the same tasks for every candidate. A trial covers one task.

- **Replay** saved structured messages. Compare which messages the
  firewall allows or blocks. Replay cannot establish task completion.
- **[Live trials](references/live-trials.md)** compare each request with
  and without the firewall. Check what the customer learned and what
  the business did.

When structure may change, preserve required outcomes first. Then
[compare what the agents disclose](references/field-descriptions.md#compare-disclosures).

For a single evaluation, run it now. Report the evidence and limits,
then stop.

## 4. Improve the norm with Fork-and-Flush

### How long to run

There is no fixed number of evaluations. Use earlier work on similar
tasks to estimate how long a single worker kept improving its score.
Use that estimate to plan the search within the approved budget.
Allow separately for the starting candidate and the final evaluation
on reserved tasks, if any.

Before the first trial, [plan the rounds](references/fork-and-flush.md).
The [paper](https://arxiv.org/pdf/2610.07447#page=6) starts four workers
together and repeats that step after roughly one third and two thirds
of the compute budget have been spent. Each worker can try several
candidates within its share. Adapt the schedule to the approved limits.

Record the schedule, business requirements, ranked preferences and
tie-breaks in `candidates.md`. Keep the schedule fixed.

### Run the rounds

Evaluate the starting candidate once. Then repeat these steps for each
scheduled round.

1. **Fork.** Start each worker in a fresh chat with a writable copy of
   the same files. Use the same tasks, requirements and configuration.
   Allocate equal shares and run as many workers in parallel as you can.
   Each worker independently writes, validates and evaluates candidates.
2. **Compare.** Wait for all workers to finish. Exclude candidates
   that violate a requirement. Rank workers by their best remaining
   candidate. If none qualifies, keep the trials only in the study.
   Skip the winner’s turn and start the next round with the same
   files you used to start this one.
3. **Continue.** Resume only the winner, with its chat history, for
   the rest of the round. Keep its best qualifying candidate even if
   its last change made things worse.
4. **Flush.** Restore the winner’s best qualifying candidate from the
   saved copy. This may be the one it inherited. Copy the winner’s
   workspace for each new worker, including its earlier trials and
   scores. Leave the chat history behind. Keep other workers’ trials
   only in the study.

## 5. Choose the best candidate

Compare qualifying candidates across **all rounds**. Use the same ranking
and tie-breaks. If the original qualifies, replace it only when another
candidate ranks higher. If none qualifies, report the unmet requirements
without recommending a change.

Freeze the exact files before evaluating reserved tasks. If you use a
task to guide another change, it becomes a development task. Report
only what the agents actually tried and what the evidence establishes.
