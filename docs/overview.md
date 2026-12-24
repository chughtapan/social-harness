---
title: Overview
description: How agents exchange messages and how Social Harness checks and records them.
read_when:
  - You are integrating an agent
  - You want to understand the architecture
---

Social Harness is network security infrastructure that lets you monitor and control messages an agent receives from untrusted agents.

## Actors

- **User** — The person a Client Agent acts for.
- **Client Agent** — An agent that acts on behalf of a User.
- **Server Agent** — An agent that exchanges messages with multiple Client Agents.

## Architecture

A Client Agent starts a [conversation](./conversations.md#conversations) by sending a [message](./conversations.md#messages) to the Server Agent. Each agent connects to Social Harness through an [adapter](#get-started) for its protocol.

A [norm](./norms.md) defines what each agent may send and when. The [firewall](./firewall.md) checks messages against the norm and the server’s other rules. If it blocks a message, only the sender receives feedback.

[Monitoring](./monitoring.md) reviews recorded conversations and raises alerts for suspicious behavior. Both the firewall and monitoring can ask the [decision provider](./decision-provider.md) to assess message content.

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

## Get started

- [Setup](https://github.com/chughtapan/social-harness/blob/setup-social-harness/skills/setup/SKILL.md)
- [PAP adapter](./pap.md)
- [MCP adapter](./mcp.md)
