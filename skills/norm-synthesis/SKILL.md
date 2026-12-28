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

Start with the existing norms or write a first draft. Keep a request
and its follow-ups in one norm. Two repairs on one ticket can have
separate approvals. Ask for the ticket number once and let the client
approve one repair and decline the other.

### Decide who can send each message

Keep steps that share facts in one
[norm instance](../../docs/concepts/norms.md#instances-and-facts).
Split off an exchange only if it needs no facts from the first.
For one repair, give the offer, approval and report separate message types.

| Sender | Message | What the norm requires |
| --- | --- | --- |
| Client | Request an estimate | Give the ticket number from the receipt. |
| Server | Offer a repair | Save the proposed work and the price in cents as facts. |
| Client | Approve or decline | Repeat the work and price to approve. Declining ends this estimate. |
| Server | Report what happened | After approval, confirm the agreed terms or explain what went wrong. |

If choosing a complete option counts as approval, check that the
choice matches an offer. The server can then report what it did
without asking for approval twice.

Let the server explain a denial. If the policy calls for a transfer,
have the server say what it found and why a person needs to take over.

Use [preconditions and effects](../setup/sections/norms.md) to check
the sequence and compare values to saved facts. Limit repetition
with `:max-per-instance`.

### Choose the fields

Put details the client knows and the server needs in the first request.
Allow a lookup by email if the shop accepts it in place of a ticket
number. Keep evaluator-only keys out of messages.

Use field types and formats for exact checks. Set a limit only when
you can point to a business rule or a constraint of the service.

For questions and troubleshooting,
[define what the text may contain](references/field-descriptions.md).
Let agents try different checks before naming a cause.

If only field descriptions may change, preserve the rest of the norm.

Explain when to use each norm in its `:description`. Add a short Lisp
comment where agents might confuse two message types or need to recover
from a missing reply.

### Validate the configuration

Walk through each recorded agreement the policy permits, a refusal
and a retry after a block. Can the agents handle a second request
after deciding the first? Can a new instance or another norm bypass
a required step?

Run `sharness validate-config <candidate>` on the directory containing
`norms/`. Confirm that it lists every norm.

**For a draft alone, stop here.** Report coverage, validation and what
remains unverified. Label messages you wrote from plain conversations
as examples.

## 3. Choose how to evaluate candidates

One **evaluation** covers one candidate on all the development tasks.
Use the same tasks for every candidate. A trial covers one task.

- **Replay** saved structured messages. Compare expected and observed
  firewall results. Count matching tasks, failed tasks and skipped
  attempts separately. Replay cannot establish task completion.
- **[Live trials](references/live-trials.md)** compare each request with
  and without the firewall. Check what the customer learned and what
  the business did.

When structure may change, preserve required outcomes first. Then
[compare what the agents disclose](references/field-descriptions.md#compare-disclosures).

For a single evaluation, run it now. Report the evidence and limits,
then stop.

## 4. Improve the norm with Fork-and-Flush

Record the business’s requirements, preferences and tie-breaks in
`candidates.md`. Evaluate the starting candidate once and set aside
enough budget for the final evaluation on reserved tasks.

By default, split the remaining budget equally across three rounds.
Each worker can try as many revisions as its share permits.

1. **Fork.** Start four workers in fresh chats with separate copies of
   the same files. Give each about 6% of the total search budget per
   round. Each worker independently revises, validates and evaluates
   candidates on the same tasks.
2. **Choose.** Exclude candidates that fail a requirement. Rank each
   worker’s best remaining candidate by the business’s preferences.
   Only the winner continues in the same chat for the rest of the round.
   If none qualifies, start the next round from the same files.
3. **Flush.** Give each new worker the winner’s best qualifying files
   and all of that winner’s trials and scores, including changes that
   scored worse. Leave the chat history behind.

## 5. Choose the best candidate

Compare qualifying candidates across **all rounds**. Use the same ranking
and tie-breaks. If the original qualifies, replace it only when another
candidate ranks higher. If none qualifies, report the unmet requirements
without recommending a change.

Freeze the exact files before evaluating reserved tasks. If you use a
task to guide another change, it becomes a development task. Report
only what the agents actually tried and what the evidence establishes.
