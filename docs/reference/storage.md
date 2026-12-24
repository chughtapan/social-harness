---
title: Storage
---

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
