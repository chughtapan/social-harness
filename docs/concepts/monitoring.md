---
title: Monitoring
description: How monitoring detects patterns across conversations and records alerts.
read_when:
  - You are selecting a signature
  - You need to interpret an alert
---

Monitoring makes **observations** of each message. A **signature** counts the observations of some features and raises an alert at a threshold.

## Observations

An [observation](../reference/monitoring/observations.mdx) is one thing monitoring saw at a message, such as a Client Agent starting a conversation. Its feature says what kind it is.

A deployment MAY configure monitoring to infer the message types of a `say` from its text, by asking the [decision provider](../reference/decision-provider.mdx#decisionprovider). Monitoring MAY infer several message types or none.

## Signatures

A signature lists the features whose observations it counts. From the counts, it returns a **finding** for each alert it raises. A finding gives the reason for the alert, and the Client Agent, message type or norm it concerns, if any.

Each deployment decides which [signatures](../reference/monitoring/signatures.mdx) monitoring runs.

## Alerts

Monitoring MUST append one [`AlertEvent`](../reference/monitoring.mdx#alertevent) for each finding. The alert includes:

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
