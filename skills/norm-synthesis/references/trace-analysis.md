# Analyze recorded conversations

Assess what the agents said before checking what the business did.
This procedure adapts [Huy Huynh’s norm synthesis skill](https://github.com/huy-cao-huynh/social-harness-norm-synthesis/blob/7a3e75f7a12eb8cb4e0b27bf8a174ad464c0d23d/.claude/skills/norm-synthesis/SKILL.md)
to the [Social Harness norm language](../../setup/sections/norms.md).

## Describe the task

In `task-card.md`, name the business, the people each agent represents
and what each wants from the exchange. Record the business’s constraints
and how it ranks acceptable outcomes. State what you assumed.

For each value the agents must exchange or agree on, note its shape,
who knows it first and when the other agent learns it. Use role
instructions when available. Otherwise cite the first turn that shows
the sender knew the value.

List the inputs used and any exclusions. Group messages by conversation,
preserving senders, order and reply references. Set grades, answer
keys and business records aside while assessing the exchange.

## Follow each exchange

Write one line in `analysis.jsonl` per development conversation.
Use the fields in the example below.
Identify the source and number the turns from zero. Count delivered
messages, including how many it took to reach explicit agreement and
how many added no information or commitment. Use `null` for
an unknown count or for `messages_to_agreement` when no agreement occurred.

In `refused_messages`, count only messages the firewall blocked. Use
`null` if the transcript omits firewall results. If the client declines
a quote and the firewall allows that message, count it as delivered.

Record the ending you observed. Use `agreed` only when both agents
explicitly commit to the same terms and `declined` for an explicit
refusal. Some exchanges need no agreement. Use `answered` when the
server supplies the requested information and `referred` when it directs
the client to someone else. A transfer notice alone cannot establish
that a human took over. Use `unresolved` when there is no clear ending.

Rate the exchange in `flow`. Use `good` when the agents exchange what
they need without avoidable confusion or delay. Use `bad` for a premature
confirmation or repeatedly asking for a value already supplied, even if
the customer eventually gets the right answer.

For each problem, cite the turns. If you can’t tell which message type
carried a request, leave that open. Say whether a norm can prevent the
problem (`yes`, `partly` or `no`) and why. Reuse names for recurring problems.

For example, a customer asks what a repair costs. The shop quotes $30
and then confirms the work before the customer replies.

```json
{
  "run": "quotes-01",
  "conversation": "q7",
  "metrics": {
    "messages": 3,
    "messages_to_agreement": null,
    "redundant_messages": 0,
    "refused_messages": null
  },
  "ended": "unresolved",
  "flow": "bad",
  "problems": [
    {
      "messages": [1, 2],
      "type": "unilateral-commitment",
      "what": "The shop confirmed work before the customer approved the quote.",
      "norm_addressable": "partly",
      "why": "The firewall can block the confirmation. It cannot prevent a tool call."
    }
  ]
}
```

## Summarize the evidence

In `candidates.md`, summarize endings, median messages per conversation
and through agreement, repeated messages and blocks where recorded.
Group problems by what a norm can address. Link examples to the affected
turns. For each candidate, say what it tries that the others don’t.
Tie each change to a finding or business requirement. Explain which
exchanges you left out and why.

Now compare claims in the messages with available tool evidence and
resulting state. Record agent and tool errors separately. If the trial
gave an agent information it could never have, correct the trial before
judging the norm.

In `language-log.jsonl`, link each inexpressible constraint to a candidate,
norm, conversation and turns. State the desired check, why the language
cannot express it and which problem it would address. Distinguish a missing
language feature from something no message check can see.
