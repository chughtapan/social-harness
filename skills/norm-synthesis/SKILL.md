---
name: norm-synthesis
description: Design or revise Social Harness norms from a business’s requirements and recorded agent conversations. Use for new norm sets, field descriptions and trials of proposed changes.
---

# Norm synthesis

A customer’s Client Agent sends a request to the business’s Server Agent.
A norm describes how they exchange messages. Design the exchange around
the business’s constraints. Test it with recorded customer requests and
rank acceptable designs by the business’s preferences.

## Inputs

- The service, its policy and the operator’s requirements and preferences.
  Include any current norms and the limits on what you may change.
- Recorded conversations for the task, with each sender’s messages in
  order. Use role instructions, blocked attempts and retries when available.
- The workspace’s validator, replay or live trial tools, and the approved
  budget. When [setup](../setup/SKILL.md) calls this skill, use the
  operator’s checklist and approved evidence.

## Outputs

A candidate is a set of norms a server loads together. Use the caller’s
paths and run ID when supplied. Otherwise choose a fresh run ID.

Give each candidate a directory at `experiments/<run-id>/<candidate>/`.
Save one `norms/<name>.lisp` inside it per norm. Keep the study in
`outputs/<run-id>/`.

| Study file | What to record |
| --- | --- |
| `task-card.md` | The task, roles, constraints, preferences, information each agent has and sources used. |
| `analysis.jsonl` | One record per development conversation, including the turns behind each finding. |
| `candidates.md` | The findings, what each version addresses, validation and trial results, the recommendation and its limits. |
| `language-log.jsonl` | One entry per constraint the norm language cannot express, with the affected turns and the reason. |

Link the recommended directory and `candidates.md` in your reply.
Leave publication to setup.

## 1. Analyze the conversations

### Separate development from evaluation

Keep reserved tasks out of every workspace used to design norms. If
none are reserved for a new norm, set aside whole tasks when you can
still cover each required exchange in development. Keep retries with
their task. For a field description change, use all attempts supplied
for revision. Say when no independent tasks remain.

For [trace collection](../trace-collection/SKILL.md#orchestrator), match
the repository and revision in `run.json`. The IntellAgent event describes
intent. Its execution records what reached the service. Older `request`,
`goal` and `success` fields describe the proposal. Keep live traffic
separate from isolated runs.

### Find what the norm can change

[Describe the task and analyze each conversation](references/trace-analysis.md)
before looking at grades. Identify what the agents settled, where they
stalled and what each knew at that turn. Check earlier behavior against
policy. A required refusal or handoff can resolve a request.

Summarize recurring problems and how often they occur. Separate gaps in
the exchange from agent errors, tool failures and flaws in the trial.
For example, a norm can require acceptance before a confirmation. Only
service evidence can show what the business actually booked.

## 2. Design a candidate

For a first draft, cover the required exchanges. When revising a norm,
use [Fork-and-Flush](#3-iterate-with-fork-and-flush) from the first trial.
If only field descriptions may change, preserve the rest of the norm and
follow [Check field descriptions](references/field-descriptions.md).

### Choose the exchanges

State which findings the candidate addresses and what it leaves out.
Keep steps that depend on the same facts in one
[norm instance](../../docs/concepts/norms.md#instances-and-facts).
For example, keep an offer and the choice of an offered time together.
An independent inquiry can have its own norm. Check what either agent
can do by starting another instance or choosing a different norm.

### Write the messages

Use the [norm language](../setup/sections/norms.md). Explain when to
start each norm in its `:description`. Give messages with different
permissions separate message types. Add a short Lisp comment where agents
might confuse two types or need to recover if a reply never arrives.

Group details the sender already knows. Let it supply other facts as it
learns them. Use references both agents can discover. Keep evaluator-only
keys and invented ID mappings out of agent inputs.

Use facts and preconditions to enforce order, comparisons to tie a reply
to a previous value and `:max-per-instance` to limit repetition. Prefer
types, formats and bounds for exact checks. Describe what belongs in each
free-form field and [check its text rule](references/field-descriptions.md).

### Validate the whole set

Walk through an ordinary request, a refusal and a retry after a block.
Check who can speak next and how the exchange ends under the trial’s
turn rules. Before evaluating each version, run
`sharness validate-config <candidate>` on the directory containing
`norms/`, or `node dist/main.js validate-config <candidate>` in a built
checkout. Verify that the output names every candidate norm.

Plain conversations support drafting. Label any structured messages
you write from them as examples. For a draft alone, report validation
and what remains unverified. For a single trial, go directly to
[Evaluate one candidate](#evaluate-one-candidate).

## 3. Iterate with Fork-and-Flush

In [Fork-and-Flush](https://arxiv.org/pdf/2610.07447#page=5), workers
explore alternatives in parallel. The winner continues alone. At the
next fork, new workers inherit its files and start with empty chats.

### Plan the rounds

You coordinate the search. Before the first trial, record the constraints,
ranked preferences, tie-breaks and schedule in `candidates.md`. Set the
number of rounds, workers per round, evaluations per worker and extra
evaluations for the winner. Keep the schedule fixed.

One evaluation covers one candidate on the development tasks. Count
every worker’s evaluations against the budget. Allow for the original
and the independent evaluation. If fresh sessions or trials are
unavailable, report which steps you could run and what remains unverified.

### Run each round

1. Fork the starting workspace into separate copies. In the first round,
   use the supplied inputs. Start fresh sessions in parallel with the
   same requirements, tasks, settings and initial budget. Each worker
   independently designs, validates and [evaluates its revisions](#evaluate-one-candidate).
   It returns the files and results to you.
2. Wait for all workers to finish that budget. Exclude revisions that
   violate a constraint. Rank each worker by its best qualifying result.
   If none qualifies, carry the starting workspace to the next scheduled
   fork and skip the winner’s turn.
3. Resume only the winner, with its chat history. Let it use the remaining
   evaluations for this round. Keep its best qualifying files even if a
   later revision does worse.
4. At the next fork, copy the winner’s workspace with its best qualifying
   version as the starting point. Keep the development results, including
   losses. Flush the chat by starting fresh sessions. Other branches
   stay in the study, outside the workers’ copies.

For example, six evaluations can fund two rounds.

| Round | In parallel | After comparison |
| --- | --- | --- |
| 1 | A and B each evaluate one revision of the original. | B wins. Resume B for one more evaluation. |
| 2 | C and D each evaluate one revision from separate copies of B’s files. | C wins. Resume C for one more evaluation. |

If C’s first revision scored highest, select it even if C’s last revision
scored lower.

### Evaluate one candidate

Use the same development tasks for every candidate, including the
original when available. For a revision, make one focused change.
Evaluate a combination of changes as a separate candidate.

- With structured messages, replay the saved attempts. Compare which
  messages pass and which are blocked. Replay alone leaves task completion
  unverified.
- For [live trials](references/live-trials.md), compare each request with
  and without the firewall. Record what the customer learned and what
  the service changed.

Link each version to its worker, starting files, change and results in
the study. Record outcomes gained and lost. Trace a loss or stall to
the first decision or missing fact that prevented progress. Use this
evidence to choose the next change.

### Compare disclosures

When structure may change, reduce free-form text after preserving required
outcomes. For each candidate, count every field path per message type where
a sender can introduce arbitrary text. Include optional and nested fields
and count list items once per path. Length limits and descriptions still
count. Exclude checked formats, fixed choices and values restricted to
earlier messages. Combining several values into a catch-all field does
not count as a reduction.

When a field disappears, compare what each agent disclosed on tasks that
succeeded under both versions. Check whether the same values moved
elsewhere.

## 4. Select and report

Across all rounds, choose the best measured candidate that meets the
constraints. Keep the original if no revision improves it. If none
qualifies, report the unmet constraints without recommending a change.

Freeze the exact choice before evaluating reserved tasks. If a result
guides another revision, that task becomes development data. Claim
coverage only for decisions the agents reached.
