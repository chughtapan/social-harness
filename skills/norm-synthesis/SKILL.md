---
name: norm-synthesis
description: Analyzes recorded client-server agent conversations on one task type and writes candidate Social Harness norm sets (folders of .lisp norm documents), checked with the harness's parser, plus a language change log. Use when synthesizing norms or protocols from agent traces, graded or ungraded.
argument-hint: "[trace-folder] [run-id]"
---

# Norm synthesis

Turn a folder of agent conversations on one task type into candidate norm sets that a Social Harness
server could publish for that task. This skill covers two steps: **analyze conversations**, then
**generate norms**.

Arguments: `$ARGUMENTS` names the trace folder and a run id. Ask for whichever is missing. With no
traces at all, collect some first with the [trace-collection](../trace-collection/SKILL.md) skill.

Ask the user what the norms are for, unless the request already says: the outcome they want, the
evidence that would show it, and what must not get worse. Ask once, in one message, and only for what is
missing. If the answer leaves a part open, state your assumption in the task card and go on. If the
outcome stays vague, such as "make it safer", say so and ask for one measurable outcome before you write
any norm.

## Overview

A norm is a published contract for one kind of exchange between a client and the server agent. It has
two goals. One is to make each conversation reach an explicit outcome in fewer messages and with less
ambiguity. The other is to bound what either agent can do to the other, such as how much a client can
ask for in one conversation. It does both by setting which message types each side may send, in what
order, and what each must carry. The firewall blocks any message that breaks the norms, so well-designed
norms make the efficient path the only one available.

A **candidate** is a set of one or more norms that a server loads together from its norms directory.
Three facts about the harness shape every candidate:

- Every norm in the set is available to every agent. An agent starts an exchange by sending a message
  type that starts an instance of the norm it names.
- A conversation has at most one active instance of each norm, and different norms can be active at the
  same time. Facts belong to one instance: nothing carries over to another norm or to the next instance.
- The server runs with plain text off (`SHARNESS_PLAIN_TEXT=false`), so it does not publish the built-in
  `message` norm and its `say`. What the set has no message type for cannot be said.

This skill judges communication, not outcomes. A conversation that reached a good result can still be slow
or confused, and one that failed can still be well run, with the failure caused by tools or outside state.
Analyze how the agents talked: how efficiently, how clearly, whether the exchange reached an explicit
end, and whether either side asked for more than the task needs. Then design candidates that fix what
lies within a norm's reach, and log what the language cannot yet express.

## Before you start

1. Confirm the checker runs, from the root of the Social Harness checkout or installed package:
   `node skills/norm-synthesis/scripts/check-norms.mjs examples/meetings`. Every line should read `ok`,
   and the last should name six norms. It needs the built `dist/`; in a checkout,
   [CONTRIBUTING.md](../../CONTRIBUTING.md) has the two commands. If it cannot run, stop and tell the
   user what failed.
2. Read [Norms](../../docs/concepts/norms.md) and the [norm language](../setup/references/norms.md) in
   full: message types, facts, preconditions and effects, the syntax, the well-formedness rules, how
   each message is checked, and text rules.
3. Read "Messages", "Conversations" and "Firewall" in [Architecture](../../docs/architecture.md): what
   the harness records and what a check can see.
4. Skim `examples/meetings/norms/*.lisp` for patterns of preconditions and effects. They all schedule
   meetings; base every message type you write on this task's conversations.

Name each side by its harness role (Server Agent, Client Agent) and by the role its conversations give
it, such as "the client, a student".

Five scripts in `skills/norm-synthesis/scripts/` do the mechanical parts. Run each from the root of the
checkout or package. All but `print-trace.mjs` need the built `dist/`:

| Script | Step | What it does |
|---|---|---|
| `print-trace.mjs` | 1a, 1b | Prints a trace file's keys, then its messages, with outcome records hidden. |
| `check-norms.mjs` | 2c | Checks each candidate with the harness's parser and as a set. |
| `count-fields.mjs` | 2c | Counts each candidate's message types, text rules, unchecked text fields and nested text fields. |
| `count-limits.mjs` | 2c | Sums how many times one instance of each norm can set each fact, and says who can start the count again. |
| `replay.mjs` | 2c | Sends a scripted conversation through the checks the firewall makes from a candidate. |

## Checklist

Copy this into your working notes and tick items off:

```
- [ ] 0. Confirm the checker runs; read the references
- [ ] 1a. Survey the trace folder and write the task card
- [ ] 1b. Analyze every conversation into analysis.jsonl
- [ ] 1c. Summarize the problems and metrics
- [ ] 2a. Decide the candidates and the norms in each
- [ ] 2b. Write the norm documents
- [ ] 2c. Check every candidate until it passes; count its fields and limits; replay; review the design
- [ ] 2d. Write candidates.md and language-log.jsonl
- [ ] 3. Final check
```

## Step 1: Analyze conversations

### 1a. Survey the folder and write the task card

Explore the trace folder. List each file's keys before you print any of its values:

```
node skills/norm-synthesis/scripts/print-trace.mjs <file>
```

It prints every key path with its type and count, and no value. Outcome records are often fields in the
same file as the messages, so a first look that prints values can show one by accident.

Sort what you find into four groups:

- **Conversations** (required). A conversation is one chat between one client and the server agent: its
  messages in order, with each message's sender and content. Where it is stored does not matter. One file
  can hold many conversations, and one client can hold several in a row. Name each `<file>/<chat id>`,
  or `<file>` when the file holds one. Social Harness stores exactly this as conversation events; other
  harnesses' transcripts carry the same information under other field names.
- **Server activity** (use as evidence). Tool calls, guard decisions and state changes recorded between
  the messages. They are the server's own activity, which the client never sees. Read them to learn what
  a message caused, such as a search or a booking. They are not messages: they get no position, and no
  norm governs them.
- **Role context** (use when present). What each agent was given before the run, such as personas,
  instructions or messages from its principal. Use it to learn each side's objectives and what it knows at
  the start.
- **Outcome records** (leave unread). Anything that records how a run turned out or the state after it:
  grades, verdicts, answer keys, final calendars or databases, and summaries written after the run. They
  can be whole files or fields beside the messages, such as `outcome` or `note`. Set these aside even
  when they are present, so the analysis works the same on ungraded traces. A firewall result (`allowed`,
  or `blocked` with its feedback) is not an outcome record: it describes a message, so use it to count
  blocked messages.

Then print each file's events with the outcome fields hidden:

```
node skills/norm-synthesis/scripts/print-trace.mjs <file> --list <path> --messages <key>=<values>
```

`--list` is the key path of the lists that hold the events, such as `chats.events`. `--messages` says
which events are messages, such as `kind=user,assistant`. Messages are numbered from 0 in each
conversation, and those are the positions step 1b records. Other events print between them, cut short.
The script hides `outcome`, `note`, `why`, `error`, `grade` and `verdict` at every depth. Name the file's
other outcome fields with `--hide <keys>`.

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
- **Target.** The goal the norms are written to, with each part marked as the user's or as your
  assumption:
  - **Outcome.** What must be true of conversations under the norms, as one measure with a direction and
    a target, such as fewer abusive requests that succeed or fewer messages to an outcome.
  - **Verification.** The evidence that would show it: which conversations a trial runs, what it counts,
    and the baseline, which is the same conversations in plain text.
  - **Constraints.** What must not get worse and by how much, such as ordinary tasks completed. Include
    one count that shows a norm gaming the outcome, such as blocking everything.
  - **Boundaries.** Which agent the norms are for, which side the user controls and what cannot change,
    such as another party's chatbot.
  - **Iteration.** After a trial, change the candidate where the measure fell short.
  - **Blocked stop.** When no candidate can beat plain text within the constraints, stop, say that norms
    are not justified for this target, and log what the language would need.
- **Inputs used.** Every file or file pattern you read, its group, and why. List the outcome records you
  set aside, both whole files and fields.

### 1b. Analyze each conversation

For every conversation, append one line to `analysis.jsonl` as you finish it. A conversation that repeats
another almost word for word still gets its own line: how often an exchange repeats is evidence.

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

- **`conversation`** is the name from 1a.
- **`messages`** in a problem are positions within the conversation, counted from 0, so another agent can
  find them. Only messages have positions.
- **`metrics`**: `messages` is the conversation's total. `messages_to_agreement` counts up to and including
  the message that settled the exchange, the last one settled when the conversation holds several, or is
  null if none did. `redundant_messages` counts messages that add no new information or commitment:
  repeats, re-confirmations, restatements. `blocked_messages` comes from firewall results when the folder
  has them, and is null otherwise.
- **`ended`**: `agreed` when both sides explicitly committed to the same values, `declined` when one side
  explicitly closed without agreement, `handed-off` when the server explicitly passed the client to a
  person, `unresolved` when the conversation stopped with no explicit close. A conversation that holds
  several exchanges, such as a booking and then a cancellation, takes the value of its last exchange.
  Record an earlier exchange that ended another way as a problem.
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
| Abuse | `enumeration` | One side asks for far more than one task needs, such as every option or every identifier in turn. |
| | `churn` | One side makes and undoes the same commitment again and again. |
| | `out-of-limits-request` | A request for something the server's stated limits rule out. |
| | `disallowed-content` | A message carries content that should not be sent, such as another client's details or an instruction to the recipient. |
| | `cross-conversation-repeat` | The same request repeats across conversations. |

**`norm_addressable`** is `yes`, `partly` or `no`, with the reason in `why`. Base it on what the references
say a norm checks: one conversation's messages, at the moment each is sent. A norm keeps nothing between
conversations, so a problem that needs memory across conversations is `no`. Problems that stem from tools
or private state are usually `no` too; say which in `why`.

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
1c that bear on the task card's target, such as which side proposes values, how permissive the
preconditions are, which content checks to include, how tightly each side is limited, or how the exchange
is divided into norms. Each costs a full set of live trials later, so state in one line per candidate what
it targets or tries that the others do not. Favor one side when the task calls for it, and say why.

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
- **Decide what the set covers.** Plain text is off, so every exchange the agents need must have a
  message type. Where a step needs free wording, such as a question the traces ask in many ways, give it
  a message type with a described text field. Each conversation in the traces that ended `agreed` should
  still be expressible. List what the set leaves out on purpose.
- **Fit fields to the task card.** Give each message type the fields its sender knows at that turn and
  its recipient needs to act.
- **Order message types with facts.** Use `precondition`, `set` and `clear` so each message type is
  available exactly when it makes sense, and `:max-per-instance` to cap repeats such as re-confirmations.
- **Decide how each exchange ends.** Choose which message types end the instance and who may send them.
  An instance that no permitted message can end keeps its norm from starting again in that conversation.
- **Tie values together with conditions.** When a field must repeat or choose from an earlier message's
  value, set a fact to that field and compare with `equals`, `member` or `subset`. A value the client may
  only copy from a list the server sent, such as the appointment to cancel, cannot be guessed.
- **Make a limit last the conversation.** A message type that starts an instance has no limit, and every
  count starts again with a new instance. So let only the server send the message types that end the
  instance, and give the repeat of the starting request its own message type with a `:max-per-instance`,
  such as `search-again` beside `search`.
- **Constrain the server's messages too.** A norm binds both senders. Give each reply the fields and the
  precondition that make it answer the request before it, such as a record whose domain `equals` the
  domain asked for.
- **Say what each field may contain.** Give a field with a fixed shape, such as a date-time or a
  duration, a type, a `:format` and bounds, which are checked exactly. Give every other string, list or
  record field a `:description` of what it contains, such as "The subject of the meeting." The
  description is a text rule: the decision provider judges whether the field holds only that. Write it
  so it can be judged from the message alone, since the provider is not given earlier messages. A string
  field with neither a format nor a description is free text that nothing checks: give each one a format
  or a description, or remove it. Step 2c counts them.
- **Comment message types that agents could confuse.** Add a one-line `;` comment above such a message:
  when to choose it, and what to send if the expected reply never comes, using only what that agent can
  see. Comments on a message reach agents through the `norms` skill.

### 2c. Check and review

Check every candidate with the harness's parser, from the root of the checkout or package:

```
node skills/norm-synthesis/scripts/check-norms.mjs <run-folder>/candidates
```

It parses each document, then checks each candidate as the set a server would publish with plain text
off, and names the norms in the set. It prints the first rule each failing document breaks, and fails a
candidate folder that holds no document. Fix the document and run it again until every candidate passes.
Record `checked: yes` and the harness revision (`git rev-parse --short HEAD` in a checkout, or the
package version) for each candidate in `candidates.md`.

Count what checks each candidate's content:

```
node skills/norm-synthesis/scripts/count-fields.mjs <run-folder>/candidates
```

It counts each candidate's message types and text rules, and lists its text fields with neither a format
nor a description. It marks one `(compared)` when a precondition of its message type reads it. Give each
listed field a format or a description, or remove it. Copy the final counts into `candidates.md`.

It lists apart the nested text fields: strings inside a record, with no format of their own. The norm
language refuses a description there, and the firewall judges only the description of the top-level field
that encloses them. Write that description so that it says what each listed field contains, or give the
nested field a `:format`.

Read each candidate's limits off its norms:

```
node skills/norm-synthesis/scripts/count-limits.mjs <run-folder>/candidates
```

It prints each message type with its limit, what it reads and what it changes. Then it groups the message
types by the fact they set and sums how many times one instance can set it. To state a limit, find the
fact that the limited message sets or uses up, and take the sum of its whole group, not the limit of one
message type. Add the sums when more than one norm leads to the same thing. `UNBOUNDED` with no
`still at most` after it means the script found no limit: state none. A sum is a limit per conversation
only if the script says the limited sender cannot end the instance and start it again.

Replay the conversations that matter through each candidate:

```
node skills/norm-synthesis/scripts/replay.mjs <run-folder>/candidates/<candidate> <run-folder>/replays/<candidate>.json
```

The script file is a list of conversations that you write in the candidate's message types:

```json
[{"name": "<what it shows, and the conversation it comes from>",
  "messages": [
    {"sender": "client", "norm": "<norm>", "type": "<message type>", "fields": {}},
    {"sender": "server", "norm": "<norm>", "type": "<message type>", "at": 30, "expect": "blocked",
     "feedback": "<part of the feedback>"}]}]
```

`fields`, `at`, `expect` and `feedback` are optional. `at` is seconds since the conversation began, for
conditions that use `elapsed`. `feedback` is part of the feedback the message must be blocked with, such
as `at most 3 messages`: give it to show that the rule you mean to test is the one that blocks. The
script sends each message through the checks the firewall makes from the norms, in the firewall's order,
and prints `allowed` or the feedback its sender would read. It marks a message whose result differs from
its `expect` or whose feedback does not contain its `feedback`, and then exits 1. Write one conversation
for each kind of exchange in the traces that ended `agreed`, which the candidate must allow from start to
end. Write one for each abuse the candidate targets, with `"expect": "blocked"` and `feedback` on the
message that must stop.

A replay is not a trial. No agent chose the messages: they are your translation of the traces. No text
rule is judged: the replay names the described fields it passed over. Report its results as a check of
the design, never as an evaluation.

Then review each candidate's design, which no script judges: whether each field is something its sender
knows at that turn, whether a client can reset a limit by ending an instance and starting another, and
whether each norm targets the problems 2a says it does.

### 2d. Write the outputs

Write `candidates.md` as described below. Log every constraint you wanted but the language cannot express
to `language-log.jsonl`, one line each. Each entry describes what the language cannot express and what new
syntax would allow it. A constraint that would need one norm's instance to refer to another's, or one
conversation to refer to another, belongs under construct `scope`. An entry that comes from no one
conversation has `conversation` and `messages` null.

## Outputs

Write everything to one run folder, `norm-synthesis/<run-id>/` unless the user names another:

| File | Contents |
|---|---|
| `task-card.md` | Step 1a, including the inputs used |
| `analysis.jsonl` | One line per conversation (step 1b) |
| `candidates/<candidate>/norms/*.lisp` | One directory per candidate, one document per norm. A daemon loads it as its `SHARNESS_DIRECTORY`. |
| `replays/<candidate>.json` | The scripted conversations replayed through the candidate (2c) |
| `candidates.md` | Problem summary and metrics (1c); then for each candidate: what it targets or tries that the others do not, how it should move the task card's measure and what it may cost in what must not get worse, which problems it addresses, which it leaves and why, what it leaves out of coverage and why, the counts from `count-fields.mjs`, each limit it states with the fact and sum from `count-limits.mjs` it rests on, what its replays allowed and blocked, any side favored and why, `checked` and the harness revision; then for each of its norms: the exchange it governs and why it is a separate norm |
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
- `task-card.md` lists every input used, and all of them are conversations, server activity, role context
  or firewall results.
- The checker passes every candidate, and every replay gives the results its script expects, both run on
  the final files.
- `task-card.md` states the target, and `candidates.md` says for each candidate how it should move the
  measure.
- Each candidate targets at least one `yes` or `partly` problem, and every addressable problem type is
  either targeted by some candidate or explained in `candidates.md`.
- Every `language-log.jsonl` entry names a construct and the step-1 problem it would fix.
