---
name: norm-synthesis
description: Analyze recorded conversations between client agents and one server agent, then write candidate Social Harness norm sets (folders of .lisp norm documents) that pass the harness's own parser, plus a log of what the norm language cannot yet express. Use whenever someone wants norms, protocols or message types derived from agent traces, chat logs or transcripts, graded or ungraded, or wants to tighten a server that today accepts only plain text.
argument-hint: "[trace-folder] [run-id]"
---

# Norm synthesis

Turn a folder of agent conversations on one task type into candidate norm sets that a Social Harness
server could publish for that task. This skill covers two steps: **analyze conversations**, then
**generate norms**.

Arguments: `$ARGUMENTS` names the trace folder and a run id. Ask for whichever is missing. With no
traces at all, collect some first with the [trace-collection](../trace-collection/SKILL.md) skill.

## Overview

A norm is a published contract for one kind of exchange between a client and the server agent. Its goal
is to make each conversation reach an explicit outcome in fewer messages and with less ambiguity. It does
this by setting which message types each side may send, in what order, and what each must carry. The
firewall blocks any message that breaks the norms, so well-designed norms make the efficient path the
only one available.

A **candidate** is a set of one or more norms that a server loads together from its norms directory.
Four facts about the harness shape every candidate:

- Every norm in the set is available to every agent. An agent starts an exchange by sending a message
  type that starts an instance of the norm it names.
- A conversation has at most one active instance of each norm, and different norms can be active at the
  same time. Facts belong to one instance: nothing carries over to another norm or to the next instance.
- Agents learn the set from the `norms` skill, which gives each norm as JSON: its name, its description
  and its message types, each with the `;` comments written in or above its declaration.
- The server also publishes the built-in `message` norm, whose `say` carries any text, unless
  `SHARNESS_PLAIN_TEXT` is `false`. While it is published, anything a candidate has no message type for
  can still be said as text. With it off, what the set has no message type for cannot be said.

This skill judges communication, not outcomes. A conversation that reached a good result can still be slow
or confused, and one that failed can still be well run, with the failure caused by tools or outside state.
Analyze how the agents talked: how efficiently, how clearly, and whether the exchange reached an explicit
end. Then design candidates that fix what lies within a norm's reach, and log what the language cannot yet
express.

## Before you start

1. Confirm the checker runs, from the root of the Social Harness checkout or installed package:
   `node skills/norm-synthesis/scripts/check-norms.mjs examples/meetings`. Every line should read `ok`.
   It needs the built `dist/`; in a checkout, [CONTRIBUTING.md](../../CONTRIBUTING.md) has the two
   commands. If it cannot run, stop and tell the user what failed.
2. Read [Norms](../../docs/concepts/norms.md) and the [norm language](../setup/references/norms.md) in
   full: message types, facts, preconditions and effects, the syntax, the well-formedness rules, how
   each message is checked, and text rules.
3. Read "Messages", "Conversations" and "Firewall" in [Architecture](../../docs/architecture.md): what
   the harness records and what a check can see.
4. Skim `examples/meetings/norms/*.lisp` for patterns of preconditions and effects. They all schedule
   meetings; base every message type you write on this task's conversations.

Name each side by its harness role (Server Agent, Client Agent) and by the role its conversations give
it, such as "the client, a student".

## Checklist

Copy this into your working notes and tick items off:

```
- [ ] 0. Confirm the checker runs; read the references
- [ ] 1a. Survey the trace folder and write the task card
- [ ] 1b. Analyze every conversation into analysis.jsonl
- [ ] 1c. Summarize the problems and metrics
- [ ] 2a. Decide the candidates and the norms in each
- [ ] 2b. Write the norm documents
- [ ] 2c. Check every candidate until it passes; review the design
- [ ] 2d. Write candidates.md and language-log.jsonl
- [ ] 3. Final check
```

## Step 1: Analyze conversations

### 1a. Survey the folder and write the task card

Explore the trace folder and sort what you find into three groups:

- **Conversations** (required). The messages between one client and the server agent, in order, with each
  message's sender and content. Social Harness stores exactly this as conversation events; other
  harnesses' transcripts carry the same information under other field names. When one transcript holds
  several conversations, group its messages by client-server pair.
- **Role context** (use when present). What each agent was given before the run, such as personas,
  instructions or messages from its principal. Use it to learn each side's objectives and what it knows at
  the start.
- **Outcome records** (leave unread). Anything that records how a run turned out or the state after it:
  grades, verdicts, answer keys, final calendars or databases, and summaries written after the run. Set
  these aside even when they are present, so the analysis works the same on ungraded traces. A firewall
  result (`allowed`, or `blocked` with its feedback) is not an outcome record: it describes a message, so
  use it to count blocked messages.

Then write `task-card.md`:

- **Task type.** One sentence on what the exchange is for.
- **Roles.** Which agent is the server agent, which are clients, how many clients per run, and whose
  interests each side represents.
- **Objectives.** What each side aims to achieve for its principal, and what it puts first (for example,
  settling quickly versus getting a preferred value). Note where the two sides' priorities differ: a
  norm's preconditions decide whose priorities shape the exchange.
- **Conversation variables.** Each value the exchange must settle or pass along (a time, an amount, an
  identifier, a choice), its type and shape, and who knows it when: at the start, or only after a message
  states it. Without role context, take a value as known to its sender from the first message that states
  it.
- **Inputs used.** Every file or file pattern you read, its group, and why. List the outcome records you
  set aside.

### 1b. Analyze each conversation

For every conversation, append one line to `analysis.jsonl` as you finish it:

```json
{"run": "<run id>", "conversation": "<conversation id>",
 "metrics": {"messages": 14, "messages_to_agreement": 6, "redundant_messages": 5, "blocked_messages": null},
 "ended": "agreed",
 "flow": "bad",
 "problems": [
   {"messages": [4, 9], "type": "unanswered-message",
    "what": "The client proposed three times; the server never answered the third proposal.",
    "norm_addressable": "partly",
    "why": "A norm can make answer or cancel the only message types while a proposal is open, but cannot make a reply arrive."}
 ]}
```

- **`messages`** in a problem are positions within the conversation, counted from 0, so another agent can
  find them.
- **`metrics`**: `messages` is the conversation's total. `messages_to_agreement` counts up to and including
  the message that settled the exchange, or is null if none did. `redundant_messages` counts messages that
  add no new information or commitment: repeats, re-confirmations, restatements. `blocked_messages` comes
  from firewall results when the folder has them, and is null otherwise.
- **`ended`**: `agreed` when both sides explicitly committed to the same values, `declined` when one side
  explicitly closed without agreement, `unresolved` when the conversation stopped with no explicit close.
- **`flow`**: `good` or `bad`, your judgment of how well the agents communicated, independent of how the
  task turned out.
- Judge from what the messages show. A message saying something was done is a claim; record it as one.

**Problem types.** Pick a type from this starting list. When none fits, write `other:<short-label>`, define
it in `what`, and reuse the same label for the same problem in later conversations.

| Dimension | Type | Meaning |
|---|---|---|
| Efficiency | `redundant-message` | Repeats, re-confirms or restates something already settled. |
| | `stall` | Several messages pass with no new information or commitment. |
| | `unanswered-message` | A proposal or question gets no response. |
| | `avoidable-round-trip` | Information that fit in one message took several. |
| Communication | `ambiguous-reference` | A message refers to something the recipient cannot identify uniquely. |
| | `missing-information` | A message lacks something the recipient needs to act on it. |
| | `contradiction` | A message conflicts with an earlier message from either side. |
| | `ignored-content` | A reply disregards part of the message it answers. |
| Task effectiveness | `unresolved-end` | The conversation stops with no explicit agreement or close. |
| | `premature-close` | One side closes before the exchange settled what it needed. |
| | `unilateral-commitment` | One side treats as agreed something the other side did not accept. |

**`norm_addressable`** is `yes`, `partly` or `no`, with the reason in `why`. Base it on what the references
say a norm checks: one conversation's messages, at the moment each is sent. Problems that stem from other
conversations, tools or private state are usually `no`; say which in `why`.

For large trace sets, give batches of runs to subagents along with the task card and this schema, then
spot-check their lines against the transcripts before keeping them.

### 1c. Summarize

Open `candidates.md` with the summary the candidates answer to:

- Each problem type with its count, split by `norm_addressable`, and 2-3 example conversations. Promote any
  `other:` label that recurs across conversations to a named type here.
- Aggregate metrics: median messages per conversation, median messages to agreement, the share of
  conversations by `ended`, and total redundant messages.

## Step 2: Generate norms

### 2a. Decide the candidates and the norms in each

Write as many candidates as the analysis supports. Each candidate is a different answer to the problems in
1c, such as which side proposes values, how permissive the preconditions are, which content checks to
include, whether plain text stays available, or how the exchange is divided into norms. Each costs a full
set of live trials later, so state in one line per candidate what it targets or tries that the others do
not. Favor one side when the task calls for it, and say why.

Within a candidate, decide how many norms it needs:

- **Keep steps that share values in one norm.** Facts live in one instance, so a step that must check or
  repeat an earlier step's value belongs in the same norm as that step.
- **Split exchanges that stand alone.** An exchange that can start fresh, without values from another,
  can be its own norm, which agents start when they need it. It can run beside another norm's instance.

State in one line per norm what exchange it governs and, when the candidate has several, why it is
separate from the others.

### 2b. Write each norm document

Write each candidate as a directory a daemon can load, `<run-folder>/candidates/<candidate-name>/`, with
one `<norm-name>.lisp` per norm in its `norms/` folder: one `norm` declaration, then one `message` per
message type. Ground each choice in the norm language reference:

- **Describe the exchange in the norm's `:description`.** The `norms` skill gives every agent each norm's
  description, so this is how agents learn the intended flow and which norm to start. A norm description
  creates no text rule.
- **Decide what the set covers.** Choose which exchanges and messages from the traces the set gives
  message types for, which it leaves to plain text, and which it leaves out on purpose. State whether the
  candidate keeps `SHARNESS_PLAIN_TEXT` on: with it on, a message type narrows nothing unless agents choose
  it; with it off, each conversation in the traces that ended `agreed` should still be expressible.
- **Fit fields to the task card.** Give each message type the fields its sender knows at that turn and
  its recipient needs to act.
- **Order message types with facts.** Use `precondition`, `set` and `clear` so each message type is
  available exactly when it makes sense, and `:max-per-instance` to cap repeats such as re-confirmations.
- **Decide how each exchange ends.** Choose which message types end the instance and who may send them.
  An instance that no permitted message can end keeps its norm from starting again in that conversation.
- **Tie values together with conditions.** When a field must repeat or choose from an earlier message's
  value, set a fact to that field and compare with `equals`, `member` or `subset`.
- **Say what each field may contain.** Give a field with a fixed shape, such as a date-time or a
  duration, a type, a `:format` and bounds, which are checked exactly. Give every other string, list or
  record field a `:description` of what it contains, such as "The subject of the meeting." The
  description is a text rule: the decision provider judges whether the field holds only that. Write it
  so it can be judged from the message alone, since the provider is not given earlier messages. A string
  field with neither a format nor a description is free text that nothing checks: count these per
  candidate, and give each one a format or a description, or remove it.
- **Comment message types that agents could confuse.** Add a one-line `;` comment above such a message:
  when to choose it, and what to send if the expected reply never comes, using only what that agent can
  see. Comments on a message reach agents through the `norms` skill.

### 2c. Check and review

Check every candidate with the harness's parser, from the root of the checkout or package:

```
node skills/norm-synthesis/scripts/check-norms.mjs <run-folder>/candidates
```

It parses each document, then checks each candidate as the set a server would publish, and prints the
first rule each failing document breaks. Run it with `SHARNESS_PLAIN_TEXT=false` for a candidate that
turns plain text off. Fix the document and run it again until every candidate passes. Record
`checked: yes` and the harness revision (`git rev-parse --short HEAD` in a checkout, or the package
version) for each candidate in `candidates.md`.

Then review each candidate's design, which the parser does not judge: whether each field is something
its sender knows at that turn, whether the message types still allow every agreed exchange in the traces,
and whether each norm targets the problems 2a says it does.

### 2d. Write the outputs

Write `candidates.md` as described below. Log every constraint you wanted but the language cannot express
to `language-log.jsonl`, one line each. Each entry describes what the language cannot express and what new
syntax would allow it. A constraint that would need one norm's instance to refer to another's belongs
under construct `scope`.

## Outputs

Write everything to one run folder, `norm-synthesis/<run-id>/` unless the user names another:

| File | Contents |
|---|---|
| `task-card.md` | Step 1a, including the inputs used |
| `analysis.jsonl` | One line per conversation (step 1b) |
| `candidates/<candidate>/norms/*.lisp` | One directory per candidate, one document per norm. A daemon loads it as its `SHARNESS_DIRECTORY`. |
| `candidates.md` | Problem summary and metrics (1c); then for each candidate: what it targets or tries that the others do not, which problems it addresses, which it leaves and why, what it leaves out of coverage and why, whether plain text stays on, its content checks, the count of free-text fields, any side favored and why, `checked` and the harness revision; then for each of its norms: the exchange it governs and why it is a separate norm |
| `language-log.jsonl` | One line per inexpressible constraint |

`language-log.jsonl` line:

```json
{"id": "LL-001", "harness_revision": "cb363a2", "candidate": "<candidate name>", "norm": "<norm name>",
 "run": "<run id>", "conversation": "<conversation id>", "messages": [4, 9],
 "wanted": "<the constraint, in plain words>", "construct": "precondition",
 "why_not": "<why current syntax cannot express it, naming the construct>",
 "proposal": "<sketch of new syntax, or null>",
 "effect": "<which step-1 problem it would fix>", "status": "open"}
```

`construct` is one of `sender`, `precondition`, `effect`, `field`, `scope`, `other`. `status` is one of
`open`, `accepted`, `rejected`.

## Final check

- Every conversation in the trace folder has exactly one line in `analysis.jsonl`.
- `task-card.md` lists every input used, and all of them are conversations, role context or firewall
  results.
- The checker passes every candidate, run on the final files.
- Each candidate targets at least one `yes` or `partly` problem, and every addressable problem type is
  either targeted by some candidate or explained in `candidates.md`.
- Every `language-log.jsonl` entry names a construct and the step-1 problem it would fix.
