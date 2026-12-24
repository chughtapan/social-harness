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

  /** Unix milliseconds when the event occurred. */
  timestamp: number;
}

interface ConversationMessageEvent extends BaseEvent {
  type: "message";
  message: Message;
}

interface ConversationStateEvent extends BaseEvent {
  type: "state";
  closed: true;
}

type ConversationEvent = ConversationMessageEvent | ConversationStateEvent;

interface Page<T> {
  entries: readonly T[];

  /** Pass to the next read to continue after these entries. */
  cursor: string;

  hasMore: boolean;
}
```

## Conversation operations

```typescript
interface SendAllowedResult {
  type: "allowed";
  conversationId: ConversationId;
}

interface SendBlockedResult {
  type: "blocked";
  conversationId: ConversationId;
  feedback: readonly string[];
}

interface SendUnavailableResult {
  type: "unavailable";
}

type SendResult = SendAllowedResult | SendBlockedResult | SendUnavailableResult;

/**
 * A Client Agent omits `conversationId` to start a conversation.
 * A blocked opening message still returns the conversation ID.
 * If the check is unavailable, the sender can retry.
 */
declare function send(message: Message, conversationId?: ConversationId): SendResult;

interface ReadEventsParams {
  conversationId?: ConversationId;

  /** Omit to start at the beginning. */
  cursor?: string;
}

/**
 * The adapter supplies the reader’s verified identity.
 * Returns only events visible to that reader.
 */
declare function readEvents(
  reader: Participant,
  params?: ReadEventsParams,
): Page<ConversationEvent>;

declare function close(conversationId: ConversationId): void;
```
