# Vocabulary

One word for each idea in the code. Use the word in the left column.
The right column lists alternatives to avoid. The [Reference](docs/reference)
defines the types and fields agents and operators see.

## Events and the store

| Word | Means | Not |
| --- | --- | --- |
| stored event | One event in the store’s ordered list | record, row, entry |
| conversation event | A message or closure visible to a participant. One stored event can produce several conversation events | |
| message event | The `conversation.message-received` event, saved when a message arrives | receipt, sent, stored message |
| firewall event | The `firewall.allowed` or `firewall.blocked` event saved when a message's check completes | result event, decision, verdict |
| delivered event | The `conversation.message-delivered` event, saved when the firewall allows a message | allowed message, sent |
| started event | The `conversation.started` event, saved before a conversation's first message event | opened, created |
| closed event | The event saved when a conversation closes | closure, state event |
| `Cursor<E>` | An opaque value identifying a place in an ordered stream of events of type `E` | offset, position |
| `cursor` | The place after which a read returns events | `nextCursor`, after, since |
| `lastCursor` | The cursor at the end of the event store | `latestCursor`, head, end |
| `eventId` | The stable identity of an event | |
| page | Up to `PAGE_SIZE` matching events in order, a cursor and `hasMore` | batch, chunk |
| `hasMore` | Whether another matching event is available after the page | more |
| `readEvent` | The event at a cursor, if it matches the filter | `readAt` |
| `readPage` | The matching events strictly after a cursor, up to a page at a time | `fetchPage` |
| append | Save events at the end of the list | write, insert, store |
| subscribe | Receive matching events after a cursor as they become available | follow, tail, watch, poll |
| event type | The name of one kind of event, `<component>.<what>`: `firewall.blocked` | kind, tag, topic |
| event registry | Maps event types to the schemas that decode them | shared types, contracts, schema file |

`position` is the name of the database column and appears only in
`src/storage.ts`.

## Conversations

| Word | Means | Not |
| --- | --- | --- |
| client | The Client Agent that started a conversation: the sender of its first message event | owner, first sender, initiator |
| reader | The participant a read is for | viewer, caller |
| participant | The client or the server | party, peer |
| `ConversationState` | A conversation as loaded from its events: its client, whether it is closed, its active instances and the cursor it was loaded up to | status, info, summary, snapshot, bare `Conversation` |
| active instances | The instances of norms that are under way in a conversation | bare `active` |
| conversation lock | Lets one send or close run at a time in a conversation | turn |
| alias | A second ID a PAP server gives a conversation, when its first message was sent before the server's own ID existed | link, mapping, external ID |
| send | Save the message event, check the message, save the firewall event and, if allowed, the delivered event | decide, accept, handle |

## Firewall

| Word | Means | Not |
| --- | --- | --- |
| check | Apply a firewall rule or the whole firewall to a message | decide, judge, validate, verify |
| result | `allowed`, or `blocked` with feedback. Only ever about one message | decision, verdict, outcome |
| feedback | The sentences a sender reads when a message is blocked | errors, reasons |
| firewall rule | One check in the firewall's ordered list | policy, filter |
| rule file | A `.json` file that adds one firewall rule to a deployment | policy file |
| rule type | One kind of firewall rule a rule file can name, which fixes what the rule blocks | template, class |
| reputation | What a firewall rule reads about a Client Agent's past | score, trust, standing |
| norm | Describes how agents exchange messages. An operator writes it in a `.lisp` file | rule, document |
| instance | One run of a norm inside a conversation | session, bare `active` |
| text rule | A description of the content a field may contain | described rule, bare `rule` |
| judgment | The decision provider's answer about one text rule | verdict, result, answer |
| decision provider | What answers questions about text rules | model, LLM, judge |
| config | Values an operator chooses. Prose says "configuration" | options, settings |
| validate | Identify missing or invalid configuration values | check, verify |
| `sharness` | The process that runs Social Harness | daemon |
| context | Information a function receives about the current operation | env, state |
| service | A component of the server, such as the firewall or monitoring. A function reads it from the Effect context | manager, client, handle |
| layer | Creates a service. Named `<service>Layer` | factory, module, provider |
| concurrency limit | The maximum number of simultaneous checks using the decision provider | permits |

## Configuration

| Word | Means | Not |
| --- | --- | --- |
| deployment directory | The norm files, rule files and signature files for a deployment | bundle |
| revision | A saved copy of the deployment directory with an ID | snapshot, version |
| parent | The revision ID an operator read before editing the directory | base |
| publish | Save the complete directory as a new revision | push, commit |
| `published` | The ID of the most recently saved revision | latest, head |
| `serving` | The ID of the revision the server uses for new messages | active, current |
| reload | Switch the running server to a new revision | activate, refresh |

## Norms

| Word | Means | Not |
| --- | --- | --- |
| clause | One bracketed piece of the text of a norm, such as `(field topic :type string)` | line, declaration, form |
| node | A clause after its first word: its name, its attributes and the clauses inside it | record, entry |
| attribute | A `:key value` pair of a clause | pair, option, property |
| parse | Turn the text of a norm into a well-formed norm, or a message into its header and content | compile, read, decode, load |
| error | A problem in a norm’s text. Use feedback for a blocked message | reason, rule, feedback |
| message type | One kind of message a norm defines | bare `message`, bare `type` |
| field type | The kind of value a field accepts | bare `type` |
| content | A message's fields other than `norm` and `type` | fields, body, payload |
| fact | A named value an instance holds | variable, flag, state |
| condition | A requirement for a norm to permit a message | passes, is met, is true |
| test | A condition that contains no other condition | atom, check |
| permit | A norm permits a message in an instance. The firewall allows it | allow, accept |
| violation | One way a message breaks what its norm permits, as a sentence. The violations of a blocked message are its feedback | error, problem, issue |
| sequence | The messages of one instance, in order | flow, order, protocol |

The error texts of a norm say "declaration" for a clause; an
operator sees them, so they are fixed.

## Monitoring

| Word | Means | Not |
| --- | --- | --- |
| observation | One thing monitoring saw at one event | sample, data point, measurement |
| feature | The kind of an observation, such as `messages-delivered` | metric, counter, a number |
| infer | Ask the decision provider which message types a `say` has | classify, detect, label |
| signature | A pattern of activity to monitor, defined in one file | rule, detector, monitor |
| signature type | One kind of signature, which fixes what it counts and for whom | template, class |
| weight | The amount an observation adds to a signature’s aggregate | value, score |
| group | One Client Agent or the whole server, depending on the signature | subject, key, bucket |
| aggregate | A value over time for one group | statistic, metric |
| count | The aggregate that adds the weights of a window | sum, load |
| window | The hours before a message that a count covers | period, interval, lookback |
| usual rate | An exponentially weighted moving average of a count's hourly increase | baseline, normal |
| excess | The increase above a count’s usual rate | surge, spike, running sum |
| condition | A requirement that a group’s aggregate reach its threshold | check, trigger |
| raise | A signature raises an alert when all its conditions come to hold for a group | fire, trigger, emit |
| alert | An event that records the signature and why its conditions held | alarm, warning, notification |

## Telemetry

| Word | Means | Not |
| --- | --- | --- |
| span | The record of one run of an operation, with how long it took | timer, duration metric |
| metric | A number the server reports about itself that no span holds | feature, aggregate, statistic |
| delay | The time from an event's timestamp until a reader has handled it | lag, latency, events behind |
| telemetry system | Where an owner already watches their services: their collector, logs and dashboards, outside Social Harness | monitoring, observability stack, activity |

## Still to settle

Nothing at present.
