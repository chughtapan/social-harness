---
title: Monitoring
description: How monitoring detects patterns across conversations and records alerts.
read_when:
  - You are selecting a signature
  - You need to interpret an alert
---

A **feature** is a count computed from the events. It never falls. A **signature** reads features. Monitoring appends an alert when a signature raises one.

## Features

A feature returns one value for each subject it measures: a Client Agent, or a Client Agent’s use of one message type or norm.

A deployment MAY configure monitoring to infer the message types of a `say` from its text, by asking the [decision provider](../reference/decision-provider.mdx#decisionprovider). Monitoring MAY infer several message types or none.

## Signatures

A signature lists the features it reads. From their values, it returns a **finding** for each alert it raises. A finding gives the reason for the alert, and the Client Agent and message type it concerns, if any.

Each deployment decides which signatures monitoring runs, and gives each a name.

| Signature | What it counts |
| --- | --- |
| `client-conversation-load` | The conversations each Client Agent started. |
| `client-message-type-load` | The allowed messages of one `messageType` in each Client Agent’s conversations. |
| `client-unfinished-instances` | The instances of one `norm` that started in each Client Agent’s conversations, less those that ended. |
| `message-type-load` | The allowed messages of one `messageType` across the server. |
| `message-type-clients` | The Client Agents whose conversations had an allowed message of one `messageType`. |

A signature counts over the last `windowHours`. It raises an alert when the count reaches its `threshold`, and again only after the count has been below it. For example, this signature raises an alert when a Client Agent’s conversations have 20 `request` messages in a week:

```json
{
  "type": "client-message-type-load",
  "messageType": { "norm": "booking", "type": "request" },
  "windowHours": 168,
  "threshold": 20
}
```

### Thresholds

A `threshold` is a whole number, or one of these:

| Threshold | Signatures | Meaning |
| --- | --- | --- |
| `usualAbandonment` and `levels` | About each Client Agent | Depends on the Client Agent’s reputation: a score from 0 to 2.99 that rises as the Client Agent abandons instances and falls as its instances end. `usualAbandonment` is the share of instances that legitimate Client Agents abandon. |
| `levels` | About the whole server | Depends on the usual number of conversations that start in an hour. |
| `runningSum` and `baseThreshold` | About the whole server | Reached when the count has risen much faster than usual, by `runningSum` in total, while it is at least `baseThreshold`. |

Each entry of `levels` gives the `threshold` that applies `from` a value up to the next entry. The first `from` MUST be 0.

A Client Agent abandons an instance when the Server Agent sent its last message and the Client Agent then stays silent for 30 minutes or starts another conversation.

## Alerts

Monitoring MUST append one [`MonitoringEvent`](../reference/monitoring.mdx#monitoringevent) for each finding. The alert includes:

- `timestamp`: When monitoring appended the alert.
- `conversationId` and `msgId`: The conversation and message.
- `signature`: The name the deployment gave the signature.
- `client`, `messageType` and `reason`: As the finding gives them.

For example, a signature named `client-requests` raises an alert about one Client Agent’s `request` messages in the `booking` norm:

```json
{
  "type": "alert",
  "timestamp": 1795528800000,
  "conversationId": "conversation-42",
  "msgId": "message-7",
  "signature": "client-requests",
  "client": {
    "clientId": "client-1",
    "userId": "user-1",
    "agentId": "agent-1"
  },
  "messageType": { "norm": "booking", "type": "request" },
  "reason": "The client sent more requests than the signature allows."
}
```
