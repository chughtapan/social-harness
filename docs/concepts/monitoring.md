---
title: Monitoring
description: How monitoring detects patterns across conversations and records alerts.
read_when:
  - You are selecting a signature
  - You need to interpret an alert
---

Monitoring makes **observations** of each message. A **signature** tracks observations and raises an alert when its conditions hold.

## Observations

An [observation](../reference/monitoring/observations.mdx) is one thing monitoring saw at an event, such as a Client Agent starting a conversation. Its feature says what kind it is.

A deployment MAY configure monitoring to infer the message types of a `say` from its text, by asking the [decision provider](../reference/decision-provider.mdx#decisionprovider). Monitoring MAY infer several message types or none.

## Signatures

Each deployment decides which [signatures](../reference/monitoring/signatures.mdx) monitoring runs.

A signature MUST raise one alert when a group meets all its conditions. It can raise another for that group only after a condition stops holding. If a firewall rule uses the signature, monitoring MUST record [further activity](../reference/events.mdx#monitoringsignatureactivityevent) while the conditions hold. Only new events whose observations have positive net weight for the group count as further activity.

## Alerts

Monitoring MUST append one [`MonitoringAlertEvent`](../reference/events.mdx#monitoringalertevent) for each alert a signature raises. The alert includes:

- `timestamp`: When monitoring appended the alert.
- `conversationId` and `msgId`: The conversation, and the message if the alert was raised at one.
- `signature`: The name the deployment gave the signature.
- `reason`: The reason for the alert.
- `client`, `messageType` and `norm`: The Client Agent, message type or norm it concerns, if any.

For example, a signature named `client-requests` raises an alert about one Client Agent’s `request` messages in the `booking` norm:

```json
{
  "type": "monitoring.alert",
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
