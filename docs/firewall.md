---
title: Firewall
description: How the firewall checks a message and returns feedback to its sender.
read_when:
  - You are choosing a firewall rule
  - You need to interpret a blocked message
---

The built-in norm rule enforces the server’s published norms. Other rules can block a message that follows its norm.

## Rules

Social Harness blocks a message before the firewall check if the server has not published its norm. The firewall runs its rules in order until one blocks. It allows a message only if every rule allows it.

```mermaid
sequenceDiagram
    participant SH as Social Harness
    participant F as Firewall
    participant R as Rule

    SH->>F: Message and conversation context
    loop Each rule in order, until one blocks
        F->>R: Message and conversation context
        R-->>F: Allow, or block with feedback
    end
    F-->>SH: Allow, or block with feedback
```

A rule receives the message and this context:

| Field | Meaning |
| --- | --- |
| `conversationId` | The message’s conversation. |
| `client` | The conversation’s Client Agent. |
| `instance` | The message’s own norm instance, new or active. |
| `activeInstances` | All active instances in the conversation. |

A rule returns one result:

| Result | Meaning |
| --- | --- |
| `allowed` | The rule lets the message pass. |
| `blocked` | The message does not reach its recipient. Only the sender receives `feedback`. |

- A rule MAY read the event store and MAY ask the decision provider.
- A rule MAY append events to the event store, or keep events in a store of its own.
- A rule does not update an instance. Social Harness starts, updates or ends the message’s instance after the firewall allows the message.
- The firewall is itself a rule, so a firewall MAY contain another firewall.
- A rule that fails is an internal error, and the check does not complete.

## Norm rule

The norm rule checks structure and message order in code. It uses a lightweight decision model for free-form text fields.

```mermaid
sequenceDiagram
    participant F as Firewall
    participant N as Norm rule
    participant D as Decision provider

    F->>N: Message and conversation context
    N->>N: Validate the fields against the schema
    N->>N: Check the message against its instance
    N->>D: Questions about free-form text fields
    D-->>N: Answers
    N-->>F: Allow, or block with feedback
```

| Step | The rule blocks when |
| --- | --- |
| Structure | The fields do not conform to the message type’s schema. |
| Sequence | `transition` rejects the message. The sender may not send this message type, or a fact it requires does not hold. |
| Content | The decision model finds that a field does not fit its `description`. |

The feedback explains what the norm requires. The firewall **MUST** block a message that would start a second active instance of the same norm in the same conversation. This applies even when two starting messages arrive together.

### Booking example

In the booking example, the firewall blocks an early `pick` and an `offer` with four slots. Neither attempt changes the active booking.

```mermaid
sequenceDiagram
    participant C as Client Agent
    participant H as Social Harness
    participant S as Server Agent

    C->>H: request
    H->>S: request
    C->>H: pick
    H-->>C: say on behalf of the Server Agent<br/>Wait for an offer.
    S->>H: offer (4 slots)
    H-->>S: Private error<br/>Offer at most 3 slots.
    S->>H: offer (1 slot)
    H->>C: offer (1 slot)
    C->>H: pick
    H->>S: pick
```

See [Example of a booking norm](./norms.md#example-of-a-booking-norm) for the full definition.

## Norm or rule

A norm is published, and agents read it before they send. A rule is not published, and a sender learns of it only from feedback.

| A condition belongs in | When |
| --- | --- |
| A norm | The sender has to know it before sending, and one instance and the message are enough to decide it. |
| A rule | The server keeps it to itself, or deciding it takes other conversations, other clients or stored events. |

## Events

`FirewallEvent.timestamp` records when the check occurred. Social Harness saves the result and its message in the same batch.

## Enforcing what monitoring finds

Each deployment decides which alerts trigger a firewall rule.

| To enforce | The rule reads |
| --- | --- |
| A limit on one client’s messages of one type over a window | `client` and the event store |
| A limit on the conversations one client starts over a window | `client` and the event store |
| A tighter limit for one client | The same, with that client’s limit among the rule’s settings |
| A limit on one message type across all clients | The event store |
| A block on one client until a time | `client` and the alerts in the event store |
| A limit on one client’s blocked messages | `client` and the event store |
| A limit on the active instances in a conversation | `activeInstances` |
