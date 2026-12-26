# Vocabulary

One word for each idea in the code. Use the word in the left column; the
words in the right column name the same idea and are not used. A name an
agent or operator sees (an event `type`, a field, a tool argument, a
variable) is fixed by [Reference](docs/reference) and is not listed here.

## Events and the store

| Word | Means | Not |
| --- | --- | --- |
| event | One entry in the store's ordered list | record, row, entry |
| message event | The event saved when a message arrives | sent, stored message |
| firewall event | The `allowed` or `blocked` event saved when a message's check completes | result event, decision, verdict |
| closed event | The event saved when a conversation closes | closure, state event |
| cursor | An opaque string naming a place in the list. A read returns the events after the cursor it is given | position, offset, after, since |
| `lastCursor` | The cursor of the last event | latest, head, end |
| page | Up to `PAGE_SIZE` events and the cursor to continue from | batch, chunk |
| append | Save events at the end of the list | write, insert, store |

`position` is the name of the database column and appears only in
`src/database.ts`.

## Conversations

| Word | Means | Not |
| --- | --- | --- |
| client | The Client Agent that started a conversation: the sender of its first message event | owner, first sender, initiator |
| reader | The participant a read is for | viewer, caller |
| participant | The client or the server | party, peer |
| `ConversationState` | A conversation as loaded from its events: its client, whether it is closed, its active instances and the cursor it was loaded up to | status, info, summary, snapshot, bare `Conversation` |
| active instances | The instances of norms that are under way in a conversation | bare `active` |
| conversation lock | Lets one send or close run at a time in a conversation | turn |
| send | Save the message event, check the message, save the firewall event | decide, accept, handle |

## Firewall

| Word | Means | Not |
| --- | --- | --- |
| check | What the firewall and each of its rules do to a message. The only verb for it | decide, judge, validate, verify |
| result | `allowed`, or `blocked` with feedback. Only ever about one message | decision, verdict, outcome |
| feedback | The sentences a sender reads when a message is blocked | errors, reasons |
| firewall rule | One check in the firewall's ordered list | policy, filter |
| norm | A published protocol that a message is checked against first | rule |
| instance | One run of a norm inside a conversation | session, bare `active` |
| text rule | What one field may contain, written in words | described rule, bare `rule` |
| judgment | The decision provider's answer about one text rule | verdict, result, answer |
| decision provider | The service that answers questions about text rules | model, LLM, judge |
| settings | Values an operator chooses | options, config |
| context | What a function is given about the work in hand | env, state |
| concurrency limit | How many checks may ask the decision provider at once | permits |

## Norms

| Word | Means | Not |
| --- | --- | --- |
| norm document | The text a norm is compiled from | source, definition, spec |
| clause | One bracketed piece of a norm document, such as `(field topic :type string)` | line, declaration, form |
| node | A clause after its first word: its name, its attributes and the clauses inside it | record, entry |
| attribute | A `:key value` pair of a clause | pair, option, property |
| parse | Turn a norm document into a norm, or a message into its header and content | read, decode, load |
| compile | Parse a norm document and check that the norm is well formed | publish, build |
| error | What is wrong with a norm document. Never about a message | reason, rule, feedback |
| message type | One kind of message a norm defines | bare `message`, bare `type` |
| field type | What a field holds: `string`, `integer`, `number`, `boolean`, `list` or `record` | bare `type` |
| content | A message's fields other than `norm` and `type` | fields, body, payload |
| fact | A named value an instance holds | variable, flag, state |
| condition | What must hold for a norm to permit a message. A condition holds or does not | passes, is met, is true |
| test | A condition that contains no other condition | atom, check |
| permit | What a norm does for a message in an instance. The firewall allows; a norm permits | allow, accept |

A message that a norm does not permit gets feedback, from `fieldFeedback` or
`sequenceFeedback`. The error texts of a norm document say "declaration" for
a clause; an operator sees them, so they are fixed.

## Still to settle

- `FirewallRule.check` receives the message twice: the message event, and the
  parsed message in its context.
- `Instance` and `InstanceState` in `src/norms/instance.ts` differ only by the
  norm. One of them can go if the sequence check is given the instance.
- `Fact` is the name of a fact, while `FactState` is a fact that is set and
  `FactValue` is a fact a condition reads.
