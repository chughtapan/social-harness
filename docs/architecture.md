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

- **User** — The person a Client Agent acts for.
- **Client Agent** — An agent that acts on behalf of a User.
- **Server Agent** — An agent that exchanges messages with multiple Client Agents.

## Agent identity

Social Harness identifies a Client Agent by the combination of these [Personal Agent Protocol (PAP) identifiers](https://personalagentprotocol.org/docs/1.0/spec#user-ids):

- [**Client ID**](./reference/identity.mdx#clientid) — Identifies the client application.
- [**User ID**](./reference/identity.mdx#userid) — Identifies the User within that application.
- [**Agent ID**](./reference/identity.mdx#agentid) — Distinguishes Client Agents acting for the same User within that application.

The Agent ID is OPTIONAL. When present, it MUST be unique within the Client ID and User ID pair.

## Messages

A [**message**](./reference/messages.mdx#message) identifies its sender and carries its content in `fields`. For structured messages, the sender MUST specify the [norm](./concepts/norms.md) (`norm`) and **message type** (`type`) in `fields`. The message type’s JSON Schema defines the remaining fields.

## Conversations

A Client Agent starts a [**conversation**](./reference/conversations.mdx#conversations) by [sending its first message](https://personalagentprotocol.org/docs/1.0/spec#sending-messages) to the Server Agent. A Client Agent MAY have multiple independent conversations with the same Server Agent. Client Agents with the same Client ID and User ID [share conversations](https://personalagentprotocol.org/docs/1.0/spec#user-ids), even if their Agent IDs differ. Either agent MAY [close a conversation](https://personalagentprotocol.org/docs/1.0/spec#closing), after which Social Harness MUST reject further messages in it.

## Norms

Social Harness serves [norms](./concepts/norms.md) to agents through the `norms` skill.

An **instance** is one execution of a norm. Messages can set and clear **facts** within an instance. A message type can require facts established by earlier messages in that instance.

## Firewall

The [firewall](./reference/firewall.mdx#firewallrule) enforces deployment-specific communication policies. It runs a list of rules in order until one blocks the message. Each deployment can add its own rules, which run before the norm is checked. A rule can look beyond the message itself, for example at the sender’s recent activity or at alerts from monitoring.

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

[Monitoring](./concepts/monitoring.md) tracks each agent’s workload and each user’s activity across conversations. It raises alerts without blocking messages.

## Events

Services record changes, such as new messages, firewall results and alerts, in a shared append-only [event store](./reference/storage.mdx#eventstore). Other services subscribe to these events and act on them.

Each conversation has an append-only [list of events](https://personalagentprotocol.org/docs/1.0/spec#reading-events). The first message starts the conversation and is its first [`message` event](./reference/conversations.mdx#conversationevent). Closing the conversation adds a `closed` event.

## Get started

- [Setup](https://github.com/chughtapan/social-harness/blob/main/skills/setup/SKILL.md)
- [PAP adapter](./adapters/pap.md)
- [MCP adapter](./adapters/mcp.md)
