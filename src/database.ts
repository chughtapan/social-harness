/** @file One append-only PostgreSQL stream for all event types. */
import { SqlClient, type SqlError } from "@effect/sql";
import * as PgDrizzle from "@effect/sql-drizzle/Pg";
import * as PgClient from "@effect/sql-pg/PgClient";
/* eslint-disable agent-code-guard/prefer-effect-platform -- Drizzle queries run through @effect/sql-drizzle. */
import {
  and,
  desc,
  eq,
  sql as expression,
  gt,
  lt,
  lte,
  type SQL,
} from "drizzle-orm";
import { alias, bigint, jsonb, pgTable, text } from "drizzle-orm/pg-core";
/* eslint-enable agent-code-guard/prefer-effect-platform -- End of Drizzle imports. */
import {
  Context,
  Effect,
  Layer,
  type ParseResult,
  type Redacted,
  Schema,
} from "effect";
import {
  type BaseEvent,
  cursorSchema,
  type Page,
  PAGE_SIZE,
  type StoreReadEventsParams,
  type WithCursor,
} from "./events.js";
import { ConversationId } from "./messages.js";

/** Serialize appends so positions follow commit order. */
const STORE_LOCK = 1;

/** The payload contains the rest of each event, including its type. */
const events = pgTable("events", {
  position: bigint({ mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
  conversationId: text("conversation_id").$type<ConversationId>().notNull(),
  timestamp: bigint("occurred_at_ms", { mode: "number" }).notNull(),
  payload: jsonb().$type<{ readonly type: string }>().notNull(),
});

/**
 * Keeps events of every type in one ordered list.
 *
 * @category Event store
 */
export interface EventStore {
  /**
   * Saves all the events, in order, or none of them.
   * Pass a message and its completed check together.
   */
  readonly append: (
    events: readonly BaseEvent[],
  ) => Effect.Effect<void, SqlError.SqlError>;

  /**
   * Returns events in order, each with its cursor.
   * An event with a `msgId` also carries the message it names, in `sent`.
   */
  readonly read: (
    params?: StoreReadEventsParams,
  ) => Effect.Effect<
    Page<WithCursor<BaseEvent>>,
    SqlError.SqlError | ParseResult.ParseError
  >;

  /** The cursor of the last event, or "0" in an empty store. */
  readonly head: Effect.Effect<string, SqlError.SqlError>;

  /**
   * The event stored with this key, if there is one.
   * At most one event carries a given key.
   */
  readonly eventWithKey: (
    key: string,
  ) => Effect.Effect<BaseEvent | undefined, SqlError.SqlError>;
}

/** Opens the event store for this deployment. */
export const openEventStore = Effect.fn("openEventStore")(function* (
  url: Redacted.Redacted,
) {
  const clientLayer = PgClient.layer({ url });
  const services = yield* Layer.build(clientLayer);
  const sql = Context.get(services, SqlClient.SqlClient);
  const db = yield* Effect.provideService(
    PgDrizzle.make(),
    SqlClient.SqlClient,
    sql,
  );
  yield* createMissingTable(sql);

  const store: EventStore = {
    append: (batch) => appendBatch(sql, db, batch),
    read: (params) => readPage(db, params),
    head: lastCursor(db),
    eventWithKey: (key) => eventWithKey(db, key),
  };
  return store;
});

function createMissingTable(sql: SqlClient.SqlClient) {
  return Effect.gen(function* () {
    // A pre-provisioned runtime login needs only access to existing rows.
    const [schema] = yield* sql<{
      ready: boolean;
    }>`SELECT to_regclass('events') IS NOT NULL
    AND to_regclass('events_deduplication') IS NOT NULL
    AND to_regclass('events_by_type') IS NOT NULL AS ready`;
    if (schema?.ready) {
      return;
    }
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
  });
}

function appendBatch(
  sql: SqlClient.SqlClient,
  db: Database,
  batch: readonly BaseEvent[],
) {
  return Effect.gen(function* () {
    if (batch.length === 0) {
      return;
    }
    const rows = batch.map(({ conversationId, timestamp, ...payload }) => ({
      conversationId,
      timestamp,
      payload,
    }));
    // A cursor must never advance past a batch that has yet to commit.
    const lockAndInsert = Effect.gen(function* () {
      yield* sql`SELECT pg_advisory_xact_lock(${STORE_LOCK})`;
      yield* db.insert(events).values(rows);
    });
    yield* sql.withTransaction(lockAndInsert);
  });
}

type Database = Effect.Effect.Success<ReturnType<typeof PgDrizzle.make>>;

/** Reads a page of events with their cursors. */
function readPage(
  db: Database,
  {
    conversationId,
    cursor = "0",
    through,
    client,
    limit = PAGE_SIZE,
  }: StoreReadEventsParams = {},
) {
  return Effect.gen(function* () {
    const after = yield* positionOf(cursor);
    const conditions: SQL[] = [gt(events.position, after)];
    if (through !== undefined) {
      const last = yield* positionOf(through);
      conditions.push(lte(events.position, last));
    }
    if (conversationId !== undefined) {
      conditions.push(eq(events.conversationId, conversationId));
    }
    if (client !== undefined) {
      const owner = firstSender(db);
      const clientJson = JSON.stringify(client);
      conditions.push(expression`(${owner}) = ${clientJson}::jsonb`);
    }

    // One row more than the page holds shows whether another page follows.
    const rows = yield* db
      .select({
        position: events.position,
        conversationId: events.conversationId,
        timestamp: events.timestamp,
        payload: events.payload,
        sent: expression<unknown>`(${namedMessage(db)})`,
      })
      .from(events)
      .where(and(...conditions))
      .orderBy(events.position)
      .limit(limit + 1);
    const entries = rows.slice(0, limit).map((row) => ({
      ...eventOf(row),
      ...(row.sent === null ? {} : { sent: row.sent }),
      cursor: String(row.position),
    }));
    const lastCursor = entries.at(-1)?.cursor ?? String(after);
    return { entries, cursor: lastCursor, hasMore: rows.length > limit };
  });
}

const positionOf = Schema.decode(
  cursorSchema.pipe(Schema.compose(Schema.BigInt)),
);

/** The event that a row holds. */
function eventOf(row: {
  readonly conversationId: string;
  readonly timestamp: number;
  readonly payload: { readonly type: string };
}): BaseEvent {
  return {
    ...row.payload,
    conversationId: ConversationId.make(row.conversationId),
    timestamp: row.timestamp,
  };
}

/** The sender of the first message in the scanned event's conversation. It identifies the client, even when blocked or earlier than the cursor. */
function firstSender(db: Database) {
  const opening = alias(events, "opening");
  return db
    .select({
      sender: expression<unknown>`${opening.payload} -> 'message' -> 'sender'`,
    })
    .from(opening)
    .where(
      and(
        eq(opening.conversationId, events.conversationId),
        expression`${opening.payload} ->> 'type' = 'message'`,
      ),
    )
    .orderBy(opening.position)
    .limit(1);
}

/** The message that an event names in its `msgId`, with its cursor. Adapters can reuse a message ID, so this is the last one before the event. */
function namedMessage(db: Database) {
  const named = alias(events, "named");
  return db
    .select({
      sent: expression`jsonb_build_object(
        'cursor', ${named.position}::text,
        'event', ${named.payload} || jsonb_build_object(
          'conversationId', ${named.conversationId},
          'timestamp', ${named.timestamp}
        )
      )`,
    })
    .from(named)
    .where(
      and(
        eq(named.conversationId, events.conversationId),
        lt(named.position, events.position),
        expression`${events.payload} ->> 'msgId' IS NOT NULL`,
        expression`${named.payload} ->> 'type' = 'message'`,
        expression`${named.payload} -> 'message' ->> 'id' = ${events.payload} ->> 'msgId'`,
      ),
    )
    .orderBy(desc(named.position))
    .limit(1);
}

/** The cursor of the last event, or "0" in an empty store. */
const lastCursor = Effect.fnUntraced(function* (db: Database) {
  const [last] = yield* db
    .select({ position: events.position })
    .from(events)
    .orderBy(desc(events.position))
    .limit(1);
  return String(last?.position ?? 0n);
});

const eventWithKey = Effect.fnUntraced(function* (db: Database, key: string) {
  const [row] = yield* db
    .select({
      conversationId: events.conversationId,
      timestamp: events.timestamp,
      payload: events.payload,
    })
    .from(events)
    .where(expression`${events.payload} ->> 'deduplicationKey' = ${key}`)
    .limit(1);
  return row === undefined ? undefined : eventOf(row);
});
