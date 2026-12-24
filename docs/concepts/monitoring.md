---
title: Monitoring
description: How monitoring detects patterns across conversations and records alerts.
read_when:
  - You are selecting a signature
  - You need to interpret an alert
---

A **feature** is a measurement computed from the events. A **signature** reads features. Monitoring appends an alert when a signature raises one.

Each deployment decides which signatures monitoring runs, and gives each a name.

```mermaid
sequenceDiagram
    participant E as Event store
    participant M as Monitoring

    M->>E: Read events
    M->>E: Append an alert for each finding
```

## Features

A feature returns one value for each subject it measures: a Client Agent, a message type, a Client Agent’s use of one message type, or the whole server.

A deployment MAY configure monitoring to infer the message types of a `say` from its text, by asking the [decision provider](../reference/decision-provider.md). Monitoring MAY infer several message types or none.

## Signatures

A signature lists the features it reads. From their values, it returns a **finding** for each alert it raises. A finding gives the reason for the alert, and the Client Agent and message type it concerns, if any.

## Alerts

Monitoring MUST append one [`MonitoringEvent`](../reference/monitoring.md#alert-event) for each finding. The alert includes:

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

## Related documents

- [Alert event](../reference/monitoring.md)
