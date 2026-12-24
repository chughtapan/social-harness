---
title: Messages and conversations
description: Agent identity, messages, conversations and storage.
read_when:
  - You need the shared types and service contracts
  - You are integrating an agent
---

## Agent identity

The **Client ID** identifies the client application. The **User ID** identifies the person the Client Agent represents. The Client Agent MUST provide an **Agent ID** unique within that pair.

```typescript
import type { Brand } from "effect";

type ClientId = Brand.Branded<string, "ClientId">;
type UserId = Brand.Branded<string, "UserId">;
type AgentId = Brand.Branded<string, "AgentId">;

type AgentCard = {
  clientId: ClientId;
  userId: UserId;
  agentId: AgentId;
};
```

## Messages

A **message** identifies its sender and carries its content in `fields`. For structured messages, the sender MUST specify the [norm](./norms.md) (`norm`) and **message type** (`type`) in `fields`. The message type’s JSON Schema defines the remaining fields.

Social Harness MAY accept free text from either agent only when the server has configured the [built-in `message` norm](./norms.md#built-in-message-norm). The adapter supplies `norm` and `type` on the sender’s behalf, mapping the text to a `say` message under that norm.

```typescript
type MsgId = Brand.Branded<string, "MsgId">;

type Message = {
  id: MsgId;

  /** Use "server" for messages sent by or on behalf of the Server Agent. */
  sender: AgentCard | "server";

  /** The fields MUST conform to the message type's schema. */
  fields: Record<string, unknown>;
};
```

## Conversations

A Client Agent MAY have multiple independent **conversations** with the Server Agent for the same User. A Client Agent can access only conversations it started.

The first message starts the conversation and is its first [`message` event](#conversation-events). Closing the conversation adds a `state` event. See the Personal Agent Protocol (PAP) 1.0 for [sending messages](https://personalagentprotocol.org/docs/1.0/spec#sending-messages), [reading events](https://personalagentprotocol.org/docs/1.0/spec#reading-events) and [closing a conversation](https://personalagentprotocol.org/docs/1.0/spec#closing).

```typescript
type ConversationId = Brand.Branded<string, "ConversationId">;
```

## Conversation events

```typescript
interface BaseEvent {
  type: string;
  conversationId: ConversationId;
  timestamp: number; // Unix milliseconds when the event occurred
}

type ConversationEvent = BaseEvent & (
  | { type: "message"; message: Message }
  | { type: "state"; closed: true }
);

type Page<T> = {
  entries: readonly T[];
  cursor: string;
  hasMore: boolean;
};
```

## Conversation operations

```typescript
/**
 * A Client Agent omits `conversationId` to start a conversation.
 * A blocked opening message still returns the conversation ID.
 * If the check is unavailable, the sender can retry.
 */
declare function send(
  message: Message,
  conversationId?: ConversationId,
): (FirewallResult & { conversationId: ConversationId }) | { type: "unavailable" };

/**
 * The adapter supplies the reader’s verified identity.
 * Returns only events visible to that reader.
 */
declare function readEvents(
  reader: Message["sender"],
  params?: { conversationId?: ConversationId; cursor?: string },
): Page<ConversationEvent>;

declare function close(conversationId: ConversationId): void;
```

## Storage

Each conversation has an append-only list of events. Social Harness records each completed check’s outcome before checking the next message in the same conversation.

After a restart, Social Harness replays the events with the recorded decisions to rebuild conversations and their active instances in memory.

```typescript
interface EventStore {
  /**
   * Saves the entire batch in order or saves none of it.
   * Include each message and its completed check in the same batch.
   */
  append(events: readonly BaseEvent[]): void;

  /** Returns events in append order. */
  read(params?: { conversationId?: ConversationId; cursor?: string }): Page<BaseEvent>;
}
```

## Related documents

- [Blocked messages](./firewall.md#blocked-messages)
- [PAP adapter](./pap.md)
- [MCP adapter](./mcp.md)
