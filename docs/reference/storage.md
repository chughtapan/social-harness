---
title: Storage
---

## Event store

```typescript
/** A batch is the unit of persistence. The store accepts any event type. */
interface EventStore {
  /**
   * Saves the entire batch in order or saves none of it.
   * Include each message and its completed check in the same batch.
   */
  append(events: readonly BaseEvent[]): Effect.Effect<void, SqlError.SqlError>;

  /** Returns events in append order. */
  read(
    params?: ReadEventsParams,
  ): Effect.Effect<Page<BaseEvent>, SqlError.SqlError | ParseResult.ParseError>;
}
```
