---
title: Architecture
---

A Client Agent starts a [conversation](#conversations) by sending a [message](#messages) to the Server Agent. Each agent connects to Social Harness through an [adapter](#get-started) for its protocol.

A [norm](#norms) defines what each agent may send and when. The [firewall](#firewall) checks messages against the norm and the server’s other rules. If it blocks a message, only the sender receives feedback.

[Monitoring](#monitoring) reviews recorded conversations and raises alerts for suspicious behavior. Both the firewall and monitoring can ask the [decision provider](#decision-provider) to assess message content.

```mermaid
flowchart LR
    A["Adapters"] <--> M["Message"]
    M --- C["Conversation"]
    C -.-> S
    M --> S
    M --- N["Norm"]
    N -.-> S
    subgraph S["Services"]
        direction TB
        T["Monitoring"]
        F["Firewall"]
    end
    F -->|asks| D["Decision provider"]
    T -. asks .-> D
    classDef base fill:#dff5ef,stroke:#207864,color:#143e35,stroke-width:2px
    class M base
```

## Actors

- **User** — The person a Client Agent acts for.
- **Client Agent** — An agent that acts on behalf of a User.
- **Server Agent** — An agent that exchanges messages with multiple Client Agents.

## Agent identity

The **Client ID** identifies the client application. The **User ID** identifies the person the Client Agent represents. The Client Agent MUST provide an [**Agent ID**](./reference/messages.md#agent-identity) unique within that pair.

## Messages

A [**message**](./reference/messages.md#messages) identifies its sender and carries its content in `fields`. For structured messages, the sender MUST specify the [norm](./concepts/norms.md) (`norm`) and **message type** (`type`) in `fields`. The message type’s JSON Schema defines the remaining fields.

Social Harness MAY accept free text from either agent only when the server has configured the [built-in `message` norm](./concepts/norms.md#built-in-message-norm). The adapter supplies `norm` and `type` on the sender’s behalf, mapping the text to a `say` message under that norm.

## Conversations

A Client Agent MAY have multiple independent [**conversations**](./reference/conversations.md#conversation-operations) with the Server Agent for the same User. A Client Agent can access only conversations it started.

The first message starts the conversation and is its first [`message` event](./reference/conversations.md#conversation-events). Closing the conversation adds a `state` event. See the Personal Agent Protocol (PAP) 1.0 for [sending messages](https://personalagentprotocol.org/docs/1.0/spec#sending-messages), [reading events](https://personalagentprotocol.org/docs/1.0/spec#reading-events) and [closing a conversation](https://personalagentprotocol.org/docs/1.0/spec#closing).

## Norms

Social Harness publishes [norms](./concepts/norms.md) through the `norms` skill.

An **instance** is one execution of a norm. Messages can set and clear **facts** within an instance. A message type can require facts established by earlier messages in that instance.

The built-in `message` norm has one message type, `say`. Each `say` starts and ends an instance.

## Firewall

The [firewall](./reference/firewall.md) enforces deployment-specific communication policies.

```mermaid
sequenceDiagram
    participant Adapter
    participant SH as Social Harness
    participant Firewall

    Adapter->>SH: Message
    SH->>SH: Look up the active instance for this norm<br/>in this conversation
    SH->>Firewall: Message and conversation context
    alt Allowed
        Firewall-->>SH: Allow
        SH->>SH: Start, update, or end the instance
        SH-->>Adapter: allowed, conversationId
    else Blocked
        Firewall-->>SH: Block with feedback
        SH-->>Adapter: blocked, conversationId, feedback
    else Check unavailable
        Firewall--xSH: Check failed
        SH-->>Adapter: unavailable (retry)
    end
```

If the firewall blocks a message from the Client Agent, Social Harness starts a conversation if needed and replies on the Server Agent’s behalf with the blocking rule’s feedback. The firewall uses `say` for this reply even if the server does not publish the `message` norm. Only the Client Agent can see the blocked message and reply in the conversation history.

If the firewall blocks a message from the Server Agent, Social Harness returns an error with feedback to the Server Agent. The Client Agent sees neither the message nor the feedback.

If an internal error prevents the check from completing, Social Harness tells the sender “service temporarily unavailable” and asks them to retry.

## Decision provider

The [decision provider](./reference/decision-provider.md) answers yes-or-no and multiple-choice questions using `state`, the data the caller supplies for assessment.

## Storage

Each conversation has an append-only [list of events](./reference/storage.md). Social Harness records each completed check’s outcome before checking the next message in the same conversation.

After a restart, Social Harness rebuilds conversations and their active instances.

## Monitoring

[Monitoring](./concepts/monitoring.md) tracks each agent’s workload and each user’s activity across conversations. It raises alerts without blocking messages.

A **feature** is a measurement computed from the events. A **signature** reads features. Monitoring appends an alert when a signature raises one.

## Get started

- [Setup](https://github.com/chughtapan/social-harness/blob/main/skills/setup/SKILL.md)
- [PAP adapter](./adapters/pap.md)
- [MCP adapter](./adapters/mcp.md)
