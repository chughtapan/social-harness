---
title: Architecture
---

A Client Agent starts a [conversation](#conversations) by sending a [message](#messages) to the Server Agent. Each agent connects to Social Harness through an [adapter](#get-started) for its protocol.

A [norm](#norms) defines what each agent may send and when. The [firewall](#firewall) checks each message with the server’s rules. If it blocks a message, only the sender receives feedback.

[Monitoring](#monitoring) reviews recorded conversations and raises alerts for suspicious behavior.

```mermaid
flowchart LR
    M["Message"] --- C["Conversation"]
    C -.-> S
    M --> S
    M --- N["Norm"]
    N -.-> S
    subgraph S["Services"]
        direction TB
        T["Monitoring"]
        F["Firewall"]
    end
    classDef base fill:#dff5ef,stroke:#207864,color:#143e35,stroke-width:2px
    class M base
```

## Actors

- **User** — The person a Client Agent acts for.
- **Client Agent** — An agent that acts on behalf of a User.
- **Server Agent** — An agent that exchanges messages with multiple Client Agents.

## Agent identity

The [**Client ID**](./reference/identity.mdx#clientid) identifies the client application. The [**User ID**](./reference/identity.mdx#userid) identifies the person the Client Agent represents. A Client Agent MAY provide an [**Agent ID**](./reference/identity.mdx#agentid), unique within that pair, when the person has several agents in the application.

## Messages

A [**message**](./reference/messages.mdx#message) identifies its sender and carries its content in `fields`. For structured messages, the sender MUST specify the [norm](./concepts/norms.md) (`norm`) and **message type** (`type`) in `fields`. The message type’s JSON Schema defines the remaining fields.

## Conversations

A Client Agent MAY have multiple independent [**conversations**](./reference/conversations.mdx#conversations) with the Server Agent for the same User. A Client Agent can access only conversations it started.

Each conversation has an append-only [list of events](./reference/storage.mdx#eventstore). The first message starts the conversation and is its first [`message` event](./reference/conversations.mdx#conversationmessageevent). Closing the conversation adds a `state` event. See the Personal Agent Protocol (PAP) 1.0 for [sending messages](https://personalagentprotocol.org/docs/1.0/spec#sending-messages), [reading events](https://personalagentprotocol.org/docs/1.0/spec#reading-events) and [closing a conversation](https://personalagentprotocol.org/docs/1.0/spec#closing).

## Norms

Social Harness publishes [norms](./concepts/norms.md) through the `norms` skill.

An **instance** is one execution of a norm. Messages can set and clear **facts** within an instance. A message type can require facts established by earlier messages in that instance.

The built-in `message` norm has one message type, `say`. Each `say` starts and ends an instance.

Social Harness MAY accept free text from either agent only when the server has configured the [built-in `message` norm](./concepts/norms.md#built-in-message-norm). The adapter supplies `norm` and `type` on the sender’s behalf, mapping the text to a `say` message under that norm.

## Firewall

The [firewall](./reference/firewall.mdx#firewallrule) enforces deployment-specific communication policies.

The firewall runs its rules in order until one blocks. Each deployment decides which [rules](./reference/firewall/rules.mdx) run. The last rules check the message against its norm.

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
        SH-->>Adapter: blocked, feedback
    else Check unavailable
        Firewall--xSH: Check failed
        SH-->>Adapter: unavailable (retry)
    end
```

If the firewall blocks a message from the Client Agent, Social Harness starts a conversation if needed and replies on the Server Agent’s behalf with the blocking rule’s feedback. The firewall uses `say` for this reply even if the server does not publish the `message` norm. Only the Client Agent can see the blocked message and reply in the conversation history.

If the firewall blocks a message from the Server Agent, Social Harness returns an error with feedback to the Server Agent. The Client Agent sees neither the message nor the feedback.

If an internal error prevents the check from completing, Social Harness tells the sender “service temporarily unavailable” and asks them to retry.

## Monitoring

[Monitoring](./concepts/monitoring.md) tracks each agent’s workload and each user’s activity across conversations. It raises alerts without blocking messages.

## Get started

- [Setup](https://github.com/chughtapan/social-harness/blob/main/skills/setup/SKILL.md)
- [PAP adapter](./adapters/pap.md)
- [MCP adapter](./adapters/mcp.md)
