---
title: Monitoring
description: How monitoring detects patterns across conversations and records alerts.
read_when:
  - You are selecting a signature
  - You need to interpret an alert
---

A **feature** is a measurement computed from the events. A **signature** reads features. Monitoring appends an alert when a signature raises one.

## Features

A feature counts one kind of [observation](../reference/monitoring.mdx#observations), such as an allowed message.

A deployment MAY configure monitoring to infer the message types of a `say` from its text, by asking the [decision provider](../reference/decision-provider.mdx#decisionprovider). Monitoring MAY infer several message types or none.

## Signatures

A signature lists the features it reads. From their values, it returns a **finding** for each alert it raises. A finding gives the reason for the alert, and the Client Agent, message type or norm it concerns, if any.

Each deployment decides which signatures monitoring runs, and gives each a name. Every `type` except `client-reputation` counts over the last `windowHours`:

| `type` | Raises an alert when |
| --- | --- |
| `client-conversation-load` | A Client Agent started `threshold` conversations. |
| `client-message-type-load` | A Client Agent’s conversations had `threshold` allowed messages of a `messageType`. |
| `client-unfinished-instances` | In a Client Agent’s conversations, `threshold` more instances of a `norm` started than ended. |
| `client-reputation` | A Client Agent [abandons](../reference/monitoring.mdx#instanceobservation) far more instances than usual. `usualAbandonment` is the share that legitimate Client Agents abandon, above 0 and below 0.8. |
| `message-type-load` | All conversations together had `threshold` allowed messages of a `messageType`. |
| `message-type-clients` | `threshold` Client Agents had an allowed message of a `messageType` in their conversations. |
| `message-type-load-increase` | The count of `message-type-load` increases much faster than usual and is at least `baseThreshold`. |
| `message-type-clients-increase` | The count of `message-type-clients` increases much faster than usual and is at least `baseThreshold`. |

For the last two, each counted message or Client Agent adds one to a sum that drains at twice the usual hourly rate. The count increases much faster than usual when the sum reaches `threshold`.

Thresholds are whole numbers of one or more. A signature raises another alert about the same Client Agent, message type or norm only after what it measures has been below a threshold.

## Alerts

Monitoring MUST append one [`MonitoringEvent`](../reference/monitoring.mdx#monitoringevent) for each finding. The alert includes:

- `timestamp`: When monitoring appended the alert.
- `conversationId` and `msgId`: The conversation and message.
- `signature`: The name the deployment gave the signature.
- `client`, `messageType`, `norm` and `reason`: As the finding gives them.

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
