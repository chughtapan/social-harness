---
title: Monitoring
description: How monitoring detects patterns across conversations and records alerts.
read_when:
  - You are selecting a signature
  - You need to interpret an alert
---

A **feature** is a count computed from the events. It never falls. A **signature** reads features. Monitoring appends an alert when a signature raises one.

## Features

Each feature is counted separately for each Client Agent.

| Feature | What it counts |
| --- | --- |
| Started conversations | The conversations the Client Agent started. |
| Allowed messages | The allowed messages of one type in its conversations, whichever side sent them. |
| Started instances | The instances of one norm that started in its conversations. |
| Ended instances | The instances of one norm that ended in its conversations. |
| Abandoned instances | The instances the Client Agent abandoned: the Server Agent sent the last message, and the Client Agent then stayed silent for 30 minutes or started another conversation. |
| Completed instances | The instances that ended before the Client Agent abandoned them. |

A deployment MAY configure monitoring to infer the message types of a `say` from its text, by asking the [decision provider](../reference/decision-provider.mdx#decisionprovider). Monitoring MAY infer several message types or none.

## Signatures

At each message, a signature reads its features and returns a **finding** if it raises an alert. A finding gives the reason for the alert, and the Client Agent and message type it concerns, if any.

Each deployment decides which signatures monitoring runs, and gives each a name.

| Signature | When it raises an alert |
| --- | --- |
| `client-conversation-load` | A Client Agent started `threshold` conversations. |
| `client-message-type-load` | A Client Agent’s conversations had `threshold` allowed messages of one `messageType`. |
| `client-unfinished-instances` | `threshold` more instances of one `norm` started than ended in a Client Agent’s conversations. |
| `client-reputation` | A Client Agent abandons far more instances than `usualAbandonment`, the share legitimate Client Agents abandon. |
| `message-type-load` | The server had `threshold` allowed messages of one `messageType`. |
| `message-type-clients` | `threshold` Client Agents had an allowed message of one `messageType` in their conversations. |
| `message-type-load-surge` | The count of `message-type-load` rises much faster than usual, by `threshold` in total, and is at least `baseThreshold`. |
| `message-type-clients-surge` | The same, for the count of `message-type-clients`. |

Every signature except `client-reputation` counts over the last `windowHours`. A signature that raised an alert raises another only after what it measures has been below its threshold. For example, this signature raises an alert when a Client Agent’s conversations have 20 `request` messages in a week:

```json
{
  "type": "client-message-type-load",
  "messageType": { "norm": "booking", "type": "request" },
  "windowHours": 168,
  "threshold": 20
}
```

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
