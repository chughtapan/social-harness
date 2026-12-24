---
title: Conversations
---

A Client Agent MAY have multiple independent **conversations** with the Server Agent for the same User. A Client Agent can access only conversations it started.

The first message starts the conversation and is its first [`message` event](../reference/conversations.md#conversation-events). Closing the conversation adds a `state` event. See the Personal Agent Protocol (PAP) 1.0 for [sending messages](https://personalagentprotocol.org/docs/1.0/spec#sending-messages), [reading events](https://personalagentprotocol.org/docs/1.0/spec#reading-events) and [closing a conversation](https://personalagentprotocol.org/docs/1.0/spec#closing).

## Storage

Each conversation has an append-only list of events. Social Harness records each completed check’s outcome before checking the next message in the same conversation.

After a restart, Social Harness replays the events with the recorded decisions to rebuild conversations and their active instances in memory.

## Related documents

- [Conversation operations](../reference/conversations.md#conversation-operations)
- [Storage](../reference/storage.md)
- [Blocked messages](./firewall.md#blocked-messages)
- [PAP adapter](../adapters/pap.md)
- [MCP adapter](../adapters/mcp.md)
