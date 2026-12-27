---
title: Architecture
---

Social Harness is deployed as a middlebox to monitor and control interactions between agents. It connects agents over existing integration protocols such as MCP and PAP. It does not require access to agents’ private context, skills, memories, or business logic.

Communication norms constrain when agents may speak, what they may communicate, and what information each message must include. The firewall enforces deployment-specific communication policies. Monitoring tracks each agent’s workload and each user’s activity across conversations.

```mermaid
flowchart LR
    A[Client Agent] <-->|messages| H
    subgraph H[Social Harness]
        direction TB
        F[Firewall]
        M[Monitoring]
    end
    H <-->|messages| B[Server Agent]
    style H fill:#dff5ef,stroke:#207864,color:#143e35,stroke-width:2px
```

## Actors

- **Client Agent** — Starts a conversation on behalf of a **User**, the person it represents.
- **Server Agent** — Exchanges messages with Client Agents in conversations they start.

## Agent identity

Social Harness identifies a Client Agent by the combination of these [Personal Agent Protocol (PAP) identifiers](https://personalagentprotocol.org/docs/1.0/spec#user-ids):

- [**Client ID**](./reference/identity.mdx#clientid) — Identifies the client application.
- [**User ID**](./reference/identity.mdx#userid) — Identifies the User within that application.
- [**Agent ID**](./reference/identity.mdx#agentid) — Distinguishes Client Agents acting for the same User within that application.

The Agent ID is OPTIONAL. When present, it MUST be unique within the Client ID and User ID pair.

## Messages

Agents exchange messages within a conversation. Each [**message**](./reference/messages.mdx#message) has an identifier, a sender and structured content.

Every message MUST identify a [norm](./concepts/norms.md) and a [message type](./concepts/norms.md#message-types). An adapter MAY supply these on the sender’s behalf.

## Conversations

A Client Agent starts a [**conversation**](./reference/conversations.mdx#conversations) by [sending its first message](https://personalagentprotocol.org/docs/1.0/spec#sending-messages) to the Server Agent. A Client Agent MAY have multiple independent conversations with the same Server Agent. Client Agents with the same Client ID and User ID [share conversations](https://personalagentprotocol.org/docs/1.0/spec#user-ids), even if their Agent IDs differ. Either agent MAY [close a conversation](https://personalagentprotocol.org/docs/1.0/spec#closing), after which Social Harness MUST reject further messages in it.

## Norms

A [norm](./concepts/norms.md) describes how agents exchange messages. It specifies which messages each agent may send, in what order, and what information each message must contain. Social Harness MUST publish a skill for each norm. Agents MUST be able to discover the available norms and retrieve each skill independently.

## Firewall

The [firewall](./reference/firewall.mdx#firewallrule) checks each message against its norm and the deployment’s communication policies. A deployment MAY define rules that consider the message, the sender’s recent activity or alerts from monitoring. The firewall MUST block a message that violates its norm or any applicable rule.

```mermaid
sequenceDiagram
    participant Adapter
    participant SH as Social Harness
    participant Firewall

    Adapter->>SH: Message
    SH->>Firewall: Message and conversation context
    alt Allowed
        Firewall-->>SH: Allow
        SH->>SH: Start, update, or end the instance
        SH-->>Adapter: allowed
    else Blocked
        Firewall-->>SH: Block with feedback
        SH-->>Adapter: blocked
    else Check unavailable
        Firewall--xSH: Check failed
        SH-->>Adapter: unavailable (retry)
    end
```

[Firewall](./concepts/firewall.md) describes what each agent sees when a message is blocked.

## Monitoring

[Monitoring](./concepts/monitoring.md) tracks each agent’s workload and each user’s activity across conversations. A deployment MAY define [signatures](./concepts/monitoring.md#signatures) that describe patterns of activity. Monitoring MUST raise an alert when a signature matches. Monitoring MUST NOT block messages.

## Events

Services record changes, such as new messages, firewall results and alerts, in a shared append-only [event store](./reference/storage.mdx#eventstore). Other services subscribe to these events and act on them.

Each conversation has an append-only [list of events](https://personalagentprotocol.org/docs/1.0/spec#reading-events). The first message starts the conversation and is its first [`message` event](./reference/conversations.mdx#conversationevent). Closing the conversation adds a `closed` event.

## Get started

- [Setup](https://github.com/chughtapan/social-harness/blob/main/skills/setup/SKILL.md)
- [PAP adapter](./adapters/pap.md)
- [MCP adapter](./adapters/mcp.md)
