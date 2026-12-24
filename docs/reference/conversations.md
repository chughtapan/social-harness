---
title: Conversations
---

## Conversation events

```typescript
/** Shared by every event in the append-only store. */
interface BaseEvent {
  readonly type: string;
  readonly conversationId: ConversationId;
  /** Unix milliseconds when the event occurred. */
  readonly timestamp: number;
}

/** The cursor resumes after the last entry, including at the end of the stream. */
interface Page<T> {
  entries: readonly T[];
  /** Pass to the next read to continue after these entries. */
  cursor: string;
  hasMore: boolean;
}

/** A submission, including one the firewall blocked. */
interface ConversationMessageEvent {
  readonly type: "message";
  readonly conversationId: ConversationId;
  /** Unix milliseconds when the event occurred. */
  readonly timestamp: number;
  readonly message: Message;
}

interface ConversationStateEvent {
  readonly type: "state";
  readonly conversationId: ConversationId;
  /** Unix milliseconds when the event occurred. */
  readonly timestamp: number;
  readonly closed: true;
}

/** A message in a conversation or its closure. */
type ConversationEvent =
  | ConversationMessageEvent
  | ConversationStateEvent;

/** Identifies a conversation on either server. */
type ConversationId = string & Brand<"ConversationId">;
```

## Conversation operations

```typescript
/** The conversation and position to read from. */
interface ReadEventsParams {
  readonly conversationId?: ConversationId;
  /** Omit to start at the beginning. */
  readonly cursor?: string;
}

/** Some adapters record a receipt in the same transaction as the accepted operation. */
type Receipt = (id: ConversationId) => readonly BaseEvent[];

type OperationError =
  | ConversationError
  | SqlError.SqlError
  | ParseResult.ParseError;

interface SendAllowedResult {
  readonly type: "allowed";
  readonly conversationId: ConversationId;
}

interface SendBlockedResult {
  readonly type: "blocked";
  readonly conversationId: ConversationId;
  readonly feedback: readonly string[];
}

interface SendUnavailableResult {
  readonly type: "unavailable";
}

type SendResult = SendAllowedResult | SendBlockedResult | SendUnavailableResult;

interface ConversationState {
  /** The Client Agent that started the conversation. */
  readonly client?: AgentCard;
  /** Whether the last allowed message is the Client Agent’s. */
  readonly awaitingReply: boolean;
  readonly closed: boolean;
}

/** Reject an operation on an unavailable or closed conversation. */
class ConversationError extends Data.TaggedError("ConversationError")<{
  readonly type: "unknown_conversation" | "closed";
}> {}

/** The shared conversation operations used by both adapters. */
interface Conversations {
  /**
   * A Client Agent omits `conversationId` to start a conversation.
   * A blocked opening message still returns the conversation ID.
   * If the check is unavailable, the sender can retry.
   */
  readonly send: (
    message: Message,
    conversationId?: ConversationId,
    receipt?: Receipt,
  ) => Effect.Effect<SendResult, OperationError>;
  /**
   * The adapter supplies the reader’s verified identity.
   * Returns only events visible to that reader.
   */
  readonly readEvents: (
    reader: Participant,
    params?: ReadEventsParams,
    limit?: number,
  ) => Effect.Effect<
    Page<ConversationEvent & { readonly cursor: string }>,
    SqlError.SqlError | ParseResult.ParseError
  >;
  readonly close: (
    conversationId: ConversationId,
    reader: Participant,
    receipt?: Receipt,
  ) => Effect.Effect<void, OperationError>;
  /** An existing server supplies the conversation ID for every message. */
  readonly submit: (
    id: ConversationId,
    message: Message,
  ) => Effect.Effect<
    SendResult | { readonly type: ConversationError["type"] },
    SqlError.SqlError | ParseResult.ParseError
  >;
  /** The cursor of the last event in the store. */
  readonly latest: Effect.Effect<string, SqlError.SqlError>;
  readonly state: (
    id: ConversationId,
  ) => Effect.Effect<
    ConversationState,
    SqlError.SqlError | ParseResult.ParseError
  >;
}
```
