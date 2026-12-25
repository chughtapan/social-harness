---
title: Monitoring
description: How monitoring detects patterns across conversations and records alerts.
read_when:
  - You are selecting a signature
  - You need to interpret an alert
---

At each message, monitoring records **observations**. Each adds one to a **feature**, a count that never falls. A **signature** is a query over the observations. Monitoring appends an alert when a signature raises one.

## Features

An observation has the `client` and the time of its message. It also has the fields in the table.

| Feature | Its fields | What it counts |
| --- | --- | --- |
| `conversations-started` | | The conversations that Client Agents started. |
| `messages-allowed` | `messageType` | The allowed messages, whichever side sent them. |
| `instances-started` | `norm` | The instances of a norm that started. |
| `instances-ended` | `norm` | The instances of a norm that ended. |
| `instances-abandoned` | `norm` | The instances that Client Agents abandoned: the Server Agent sent the last message, and the Client Agent then stayed silent for 30 minutes or started another conversation. |
| `instances-completed` | `norm` | The instances that ended before the Client Agent abandoned them. |

A deployment MAY configure monitoring to infer the message types of a `say` from its text, by asking the [decision provider](../reference/decision-provider.mdx#decisionprovider). Monitoring MAY infer several message types or none.

## Signatures

A signature selects observations by feature, `messageType` or `norm`. It then groups them by some of their fields: by `client`, each Client Agent is one group, and without `client`, a group covers the whole server. It adds up each group over time and compares the result with a threshold.

At each message, a signature returns a **finding** for each group that reaches its threshold. A finding has the fields of the group, and the reason for the alert.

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
