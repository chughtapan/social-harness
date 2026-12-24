---
title: Monitoring
description: How monitoring detects patterns across conversations and records alerts.
read_when:
  - You are selecting a signature
  - You need to interpret an alert
---

Monitoring tracks each agent’s workload and each user’s activity across conversations. It raises alerts without blocking messages.

Monitoring reads [stored events](../reference/storage.md) asynchronously in append order with its own cursor.

A **feature** is a measurement computed from the events. A **signature** reads features. Monitoring appends an alert when a signature raises one.

Monitoring turns each message the [firewall](./firewall.md) checked into an **observation**. Features measure the observations, and signatures read those measurements to decide when to raise an alert. Each deployment decides which signatures monitoring runs, and gives each a name.

```mermaid
sequenceDiagram
    participant E as Event store
    participant M as Monitoring
    participant F as Feature
    participant S as Signature

    M->>E: Read events
    E-->>M: A message and its firewall result
    loop Each feature
        M->>F: Observation
        F-->>M: Values
    end
    loop Each signature
        M->>S: Timestamp and the values of its features
        S-->>M: Findings
    end
    M->>E: Append an alert for each finding
```

## Observations

An observation is a stored message event with:

- `client`: The conversation’s Client Agent.
- `result`: Whether the firewall allowed or blocked the message.
- `messageTypes`: The message types of an allowed message, each with its definition from the norm. A blocked message has none.

Monitoring MUST build one observation for each [`FirewallEvent`](../reference/firewall.md#types), from that event and its message.

By default, an allowed message has the one message type it specifies. A deployment MAY configure monitoring to infer the message types of a `say` from its text, by asking the [decision provider](../reference/decision-provider.md). Monitoring MAY infer several message types or none.

## Features

A feature keeps a measurement up to date as monitoring passes it observations. For each observation, it returns one value for each subject it measures: a Client Agent, a message type, a Client Agent’s use of one message type, or the whole server.

Monitoring MUST pass each observation once, in append order, to each feature a signature reads.

## Signatures

A signature lists the features it reads. From their values, it returns a **finding** for each alert it raises. A finding gives the reason for the alert, and the Client Agent and message type it concerns, if any.

After the features observe an observation, monitoring MUST evaluate each signature once, with the observation’s timestamp and the values that signature’s features returned for the observation.

## Alerts

Monitoring MUST append one [`MonitoringEvent`](../reference/monitoring.md#alert-event) for each finding. The alert includes:

- `timestamp`: When monitoring appended the alert.
- `conversationId` and `msgId`: The conversation and message of the observation.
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

### After an alert

Each alert is investigated. The investigation has one of three outcomes.

| Outcome | Effect |
| --- | --- |
| Benign | Nothing changes. |
| Temporary block | The firewall temporarily blocks the client, message type or combination named in the alert. |
| Escalation | A human operator investigates. |

Social Harness does not yet define who investigates or how a block reaches the firewall.

## Settings

```json
{
  "host": "0.0.0.0",
  "port": 4319,
  "adapters": { "pap": {} },
  "monitoring": {
    "signatures": {
      "busy-client": {
        "type": "threshold",
        "feature": "client-conversation-load",
        "threshold": 20
      }
    }
  }
}
```

## Monitoring in the firewall

A [firewall rule](./firewall.md#enforcing-limits) MAY run monitoring on each message it checks. The rule receives only messages that every earlier rule allowed, and the message is not yet in the event store.

| Monitoring runs | First message a later rule can block |
| --- | --- |
| Before the check returns | The message that crossed the threshold |
| After the check returns | The next message |

## Related documents

- [Alert event](../reference/monitoring.md)
