/** @file One append-only PostgreSQL stream for all event types. */
import { SqlClient, type SqlError } from "@effect/sql";
import * as PgDrizzle from "@effect/sql-drizzle/Pg";
import * as PgClient from "@effect/sql-pg/PgClient";
import {
  Context,
  Data,
  Effect,
  Layer,
  type ParseResult,
  type Redacted,
  Schema,
} from "effect";
import {
  conversationAfter,
  events,
  eventsAfter,
  sender as eventSender,
  eventsOfType,
  eventWithKey,
  newest,
} from "./database/events.js";
import {
  type BaseEvent,
  cursorSchema,
  type Page,
  PAGE_SIZE,
  type ReadEventsParams,
} from "./events.js";
import {
  type AgentCard,
  type ConversationId,
  externalConversationId,
} from "./messages.js";

/** Serialize appends so positions follow commit order. */
const STORE_LOCK = 1;

/**
 * A batch is the unit of persistence. The store accepts any event type.
 *
 * @category Event store
 */
export interface EventStore {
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

const positionOf = Schema.decode(
  cursorSchema.pipe(Schema.compose(Schema.BigInt)),
);

/** The operations of an open PostgreSQL event store. */
export type Store = Effect.Effect.Success<ReturnType<typeof openEvents>>;

function eventOf({ event }: { event: BaseEvent }) {
  return event;
}

/** Opens the event store for this deployment. */
export const openEvents = Effect.fn("openEvents")(function* (
  url: Redacted.Redacted,
) {
  const sql = Context.get(
    yield* Layer.build(PgClient.layer({ url })),
    SqlClient.SqlClient,
  );
  const db = yield* PgDrizzle.make().pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
  );
  // A pre-provisioned runtime login needs only access to existing rows.
  const [schema] = yield* sql<{
    ready: boolean;
  }>`SELECT to_regclass('events') IS NOT NULL
    AND to_regclass('events_deduplication') IS NOT NULL
    AND to_regclass('events_by_type') IS NOT NULL AS ready`;
  if (!schema?.ready) {
    yield* sql`CREATE TABLE IF NOT EXISTS events (
      position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      conversation_id text NOT NULL,
      occurred_at_ms bigint NOT NULL,
      payload jsonb NOT NULL
    )`;
    yield* sql`CREATE INDEX IF NOT EXISTS events_conversation ON events (conversation_id, position)`;
    yield* sql`CREATE INDEX IF NOT EXISTS events_by_type ON events (conversation_id,(payload ->> 'type'),position)`;
    yield* sql`CREATE INDEX IF NOT EXISTS events_time ON events (occurred_at_ms)`;
    yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS events_deduplication ON events ((payload ->> 'deduplicationKey')) WHERE payload ->> 'deduplicationKey' IS NOT NULL`;
  }
  const scan = Effect.fnUntraced(function* (
    { conversationId, cursor }: ReadEventsParams,
    filter: {
      through?: bigint;
      client?: AgentCard;
      includeCursor?: boolean;
      excludeWith?: string;
      limit?: number;
    },
  ) {
    const after = yield* positionOf(cursor ?? "0");
    const limit = filter.limit ?? PAGE_SIZE;
    const rows = yield* db
      .select()
      .from(events)
      .where(
        eventsAfter(filter.includeCursor === true ? after - 1n : after, {
          conversationId,
          through: filter.through,
          excludeWith: filter.excludeWith,
          client: JSON.stringify(filter.client),
        }),
      )
      .orderBy(events.position)
      .limit(limit + 1);
    const entries = rows
      .slice(0, limit)
      .map(({ position, conversationId, timestamp, payload }) => ({
        cursor: String(position),
        event: {
          ...payload,
          conversationId: externalConversationId.make(conversationId),
          timestamp,
        },
      }));
    return {
      entries,
      cursor: entries.at(-1)?.cursor ?? String(after),
      hasMore: rows.length > limit,
    };
  });
  const reader =
    (through?: bigint): EventStore["read"] =>
    (params = {}) =>
      Effect.map(scan(params, { through }), (page) => ({
        ...page,
        entries: page.entries.map(eventOf),
      }));
  const latest = db
    .select({ position: events.position })
    .from(events)
    .orderBy(newest)
    .limit(1)
    .pipe(Effect.map(([last]) => last?.position ?? 0n));
  return {
    append: appender(sql, db),
    read: reader(),
    scan,
    latest,
    latestOf: (id: ConversationId, type: string) =>
      db
        .select()
        .from(events)
        .where(eventsOfType(id, type))
        .orderBy(newest)
        .limit(1)
        .pipe(Effect.map(([row]) => row)),
    lookup: (key: string) =>
      db
        .select()
        .from(events)
        .where(eventWithKey(key))
        .limit(1)
        .pipe(Effect.map(([row]) => row)),
    /** Capture the replay boundary without reading any event payloads. */
    history: Effect.map(latest, reader),
    owner: (conversationId: ConversationId) =>
      db
        .select({ sender: eventSender })
        .from(events)
        .where(eventsOfType(conversationId, "message"))
        .orderBy(events.position)
        .limit(1)
        .pipe(Effect.map(([first]) => first?.sender)),
    /** Run the operation in one transaction that holds the conversation lock. */
    withConversation: transactionFor(sql),
    /** Fail if the conversation has events after the cursor of a pending decision. */
    unchangedSince: changeCheck(db),
  };
});

/** The conversation has events after the cursor of a pending decision. */
export interface ConversationChanged {
  readonly _tag: "ConversationChanged";
}

const changed = Data.tagged<ConversationChanged>("ConversationChanged");

function transactionFor(sql: SqlClient.SqlClient) {
  return <A, E>(id: ConversationId, operation: Effect.Effect<A, E>) =>
    sql.withTransaction(
      Effect.zipRight(
        sql`SELECT pg_advisory_xact_lock(0, hashtext(${id}))`,
        operation,
      ),
    );
}

function changeCheck(
  db: Effect.Effect.Success<ReturnType<typeof PgDrizzle.make>>,
) {
  return (id: ConversationId, cursor: string) =>
    db
      .select({ position: events.position })
      .from(events)
      .where(conversationAfter(id, cursor))
      .limit(1)
      .pipe(
        Effect.flatMap((changes) =>
          changes.length > 0 ? Effect.fail(changed()) : Effect.void,
        ),
      );
}

function appender(
  sql: SqlClient.SqlClient,
  db: Effect.Effect.Success<ReturnType<typeof PgDrizzle.make>>,
): EventStore["append"] {
  return (batch) => {
    if (batch.length === 0) {
      return Effect.void;
    }
    const rows = batch.map(({ conversationId, timestamp, ...payload }) => ({
      conversationId,
      timestamp,
      payload,
    }));
    // A cursor must never advance past a batch that has yet to commit.
    return sql
      .withTransaction(
        Effect.zipRight(
          sql`SELECT pg_advisory_xact_lock(${STORE_LOCK})`,
          db.insert(events).values(rows),
        ),
      )
      .pipe(Effect.asVoid);
  };
}
