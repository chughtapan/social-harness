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
| result event | The `allowed` or `blocked` event saved when a message's check completes | decision, verdict, outcome |
| closed event | The event saved when a conversation closes | closure, state event |
| cursor | An opaque string naming a place in the list | position, offset |
| `after` | The store's read argument: return events past this cursor | since, from |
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
| `ConversationState` | What an adapter is told about a conversation | status, info, summary |
| `LoadedConversation` | A conversation's state in memory, with its active instances and the cursor it was loaded up to | snapshot, bare `Conversation` |
| active instances | The instances of norms that are under way in a conversation | bare `active` |
| conversation lock | Lets one send or close run at a time in a conversation | turn |
| save and check | What a send does: save the message event, check it, save the result event | decide, accept, handle |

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

## Still to settle

- `checkedMessage`, `CheckedMessage` and `Sent` in `src/firewall.ts` decode a
  result event with its message event. They go when the store decodes each
  event once as it reads.
- `Conversations.readEvents` takes `cursor` where `EventStore.readPage` takes
  `after`.
- `FirewallRule.check` receives the message twice: the message event, and the
  parsed message in its context.
