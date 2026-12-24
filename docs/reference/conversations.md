---
title: Conversations
---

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
