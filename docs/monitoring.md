---
title: Monitoring
description: How monitoring detects patterns across conversations and records alerts.
read_when:
  - You are selecting a signature
  - You need to interpret an alert
---

Monitoring tracks each agent’s workload and each user’s activity across conversations. It raises alerts without blocking messages.

## Inputs

Monitoring reads only the shared event store. About each message it reads:

| About each message | Source |
| --- | --- |
| When it was sent | The message event’s `timestamp` |
| Its conversation | The event’s `conversationId` |
| The conversation’s Client Agent | The sender of the conversation’s first message |
| Whether it was allowed or blocked | The message’s `FirewallEvent` |
| Its norm and message type | The message’s `norm` and `type` fields |
| Whether it starts or ends an instance | The message type’s definition |

## Alerts

`MonitoringEvent.timestamp` records when the detector raised the alert. The alert identifies the message that triggered it and the detector’s finding.

A **signature** is one feature, with the algorithm and threshold that test it. Monitoring raises an alert on the message that takes a signature to its threshold. The alert names the signature. It names the client, the message type, or both, when the signature counts one.

| A signature that counts | Names the client | Names the message type |
| --- | --- | --- |
| One client’s conversations | Yes | No |
| One client’s messages of one type | Yes | Yes |
| One message type across all clients | No | Yes |
| Conversations across the server | No | No |

## After an alert

Each alert is investigated. The investigation has one of three outcomes.

| Outcome | Effect |
| --- | --- |
| Benign | Nothing changes. |
| Temporary block | The firewall blocks what the alert names for a time: a client, a message type, or one client’s messages of one type. |
| Escalation | A human operator investigates. |

Social Harness does not yet define who investigates or how a block reaches the firewall.

## Detection

Each detector computes **features** from events. Its algorithm uses those features to decide when to raise an alert.

- Features and thresholds are monitoring’s settings.
- Algorithms that read the same features MAY run side by side. Their false alarms add.
- Monitoring MAY ask the decision provider.

### Features

The built-in features cover each client and the whole server, over short and long horizons.

| Feature | Scope | Computed over |
| --- | --- | --- |
| Conversation load | Server-wide | A moving average over days |
| Per-message type load | Server-wide | The past hour |
| Clients per message type | Server-wide | The past hour |
| Conversation load | Client | The past 7 days |
| Per-message type load | Client | The past 7 days |
| Reputation score | Client | The client’s whole history |

The reputation score records how often a client abandons an instance: starts one and never ends it. A new client starts with a clean record, and completed instances earn no credit.

### Algorithm

A calibration sets the thresholds from legitimate traces.

- **Server-wide features.** The threshold follows the conversation load. It is the hourly count that legitimate traffic at that load reaches in one hour in a thousand.
- **Client features.** The operator chooses the alert share: the fraction of legitimate clients it accepts seeing flagged over a month, 5% by default. Each threshold is the lowest value that keeps the flagged fraction within the alert share.
- **Reputation.** A client with a clean record is tested against the base thresholds, and a client with a lower reputation more strictly.
- **CUSUM.** A second algorithm tests the same server-wide features. It keeps a running sum that rises with each event and drains at twice the feature’s average rate, and alerts when the sum reaches a set depth.

## Text-only messages

When the server publishes only the `message` norm, every message is a `say`. Monitoring is given the application’s norms and infers each message’s types from its text.

```mermaid
sequenceDiagram
    participant E as Event store
    participant M as Monitoring
    participant P as Decision provider

    M->>E: Read events
    E-->>M: say messages
    M->>P: The norms, the conversation,<br/>and a question for each message type
    P-->>M: A probability for each message type
    M->>E: Append alerts
```

- Monitoring asks the decision provider one yes-or-no question for each message type the sender may send. The state holds the norms and the conversation up to that message.
- The message has every type whose probability reaches a set minimum. It MAY have several types or none.
- A client message with no type counts under one type of its own. A server message with no type is not counted.
- An alert’s `messageType` is the inferred type.
- The calibration MUST use the same decision provider model and minimum.

## Running in the firewall

A firewall rule MAY run monitoring on each message it checks. The rule receives only messages that every earlier rule allowed, and the message is not yet in the event store.

| Monitoring runs | A later rule that blocks what the alert names first blocks |
| --- | --- |
| Before the check returns | The message that crossed the threshold |
| After the check returns | The next message |
