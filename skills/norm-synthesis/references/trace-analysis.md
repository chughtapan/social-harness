# Analyze recorded conversations

Assess how the agents communicated separately from what the service did.
This procedure adapts the [trace translation skill](https://github.com/huy-cao-huynh/agent-society-trace-translation/blob/7a3e75f7a12eb8cb4e0b27bf8a174ad464c0d23d/.claude/skills/norm-synthesis/SKILL.md)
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
keys and resulting service state aside while assessing the exchange.

## Follow each exchange

Append one record to `analysis.jsonl` per development conversation.
Identify the source and number the turns from zero. Count delivered
messages, including how many it took to reach explicit agreement and
how many added no information or commitment. Count blocked attempts
separately in `refused_messages`. Use `null` for an unknown count or
for `messages_to_agreement` when no agreement occurred.

Record the ending you observed. Use `agreed` only when both agents
explicitly commit to the same terms and `declined` for an explicit
refusal. Some exchanges need no agreement. A price inquiry can end
with `answered` and a request for human help with `referred`. Use
`unresolved` if the conversation stops without a clear end. A transfer
notice alone cannot establish that a human took over.

Judge the flow as `good` or `bad`. A customer can get the right answer
after repeating the same information three times. For each problem,
cite the relevant turns. Say whether a norm can prevent it (`yes`,
`partly` or `no`) and why. Reuse the same name for recurring problems.

For example, a customer asks for a price. The business quotes a price
and then claims the customer accepted it.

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
      "what": "The desk confirmed the quote before the customer accepted.",
      "norm_addressable": "partly",
      "why": "A norm can block the confirmation. It cannot prevent a tool call."
    }
  ]
}
```

## Summarize the evidence

In `candidates.md`, summarize endings, median messages per conversation
and through agreement, repeated messages and blocks where recorded.
Group problems by what a norm can address. Link examples to the affected
turns. Each candidate should target a specific finding or business
requirement. Account for any gaps left open.

Now compare claims in the messages with available tool evidence and
resulting state. Record agent and tool errors separately. If the trial
gave an agent information it could never have, correct the trial before
judging the norm.

In `language-log.jsonl`, link each inexpressible constraint to a candidate,
norm, conversation and turns. State the desired check, why the language
cannot express it and which problem it would address. Distinguish a missing
language feature from something no message check can see.
