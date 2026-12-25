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
  inArray,
  lt,
  lte,
  type SQL,
} from "drizzle-orm";
import { alias, bigint, jsonb, pgTable, text } from "drizzle-orm/pg-core";
/* eslint-enable agent-code-guard/prefer-effect-platform -- End of Drizzle imports. */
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
  type BaseEvent,
  cursorSchema,
  type Page,
  PAGE_SIZE,
  type StoreReadEventsParams,
} from "./events.js";
import { type AgentCard, ConversationId } from "./messages.js";
import { revisionStore } from "./revisions.js";

/** The payload contains the rest of each event, including its type. */
const events = pgTable("events", {
  position: bigint({ mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
  conversationId: text("conversation_id").$type<ConversationId>().notNull(),
  timestamp: bigint("occurred_at_ms", { mode: "number" }).notNull(),
  payload: jsonb().$type<{ readonly type: string }>().notNull(),
});

type Database = Effect.Effect.Success<ReturnType<typeof PgDrizzle.make>>;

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

  /**
   * Returns events in append order.
   * An event with a `msgId` also carries the message it names, in `sent`.
   */
  read(
    params?: StoreReadEventsParams,
  ): Effect.Effect<Page<BaseEvent>, SqlError.SqlError | ParseResult.ParseError>;
}

const positionOf = Schema.decode(
  cursorSchema.pipe(Schema.compose(Schema.BigInt)),
);

/** The operations of an open PostgreSQL event store. */
export type Store = Effect.Effect.Success<ReturnType<typeof openEvents>>;

/** Opens the event store for this deployment. */
export const openEvents = Effect.fn("openEvents")(function* (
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

  const append: EventStore["append"] = (batch) => appendBatch(sql, db, batch);
  const read: EventStore["read"] = (params) => readPage(db, params);
  return {
    append,
    read,
    scan: (params: StoreReadEventsParams, filter: ScanFilter) =>
      scanPage(db, params, filter),
    latest: latestPosition(db),
    lookup: (key: string) => eventWithKey(db, key),
    /** Gives a `read` that ends at what is now the last event, however many follow. */
    historyReader: openHistory(db),
    /** Runs the operation in one transaction. No other server can hold the conversation's lock until it ends. */
    withConversationLock: <A, E>(
      id: ConversationId,
      operation: Effect.Effect<A, E>,
    ) => runWithConversationLock(sql, id, operation),
    /** Fails if the conversation has a message or its closure after the cursor. */
    unchangedSince: (id: ConversationId, cursor: string) =>
      failIfChanged(db, id, cursor),
    /** SPIKE. The revisions of the directory the server enforces. */
    revisions: revisionStore(sql, Context.get(services, PgClient.PgClient)),
    /** SPIKE. The alerts that name the Client Agent, stored after `since`. */
    alertsOn: (client: AgentCard, since: number) =>
      alertsOn(sql, client, since),
    /** SPIKE. The last serving event, which says what revision a daemon took up or refused. */
    servingEvents: (limit: number) =>
      sql<{
        timestamp: string;
        payload: unknown;
      }>`SELECT occurred_at_ms::text AS timestamp, payload FROM events
        WHERE payload ->> 'type' = 'serving' ORDER BY position DESC LIMIT ${limit}`,
  };
});

const createMissingTable = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
) {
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

/** A stored alert, as the block rule reads it. */
export interface StoredAlert {
  readonly timestamp: number;
  readonly signature: string;
  readonly messageType?: { readonly norm: string; readonly type: string };
  readonly judgment?: { readonly choice: string; readonly probability: number };
}

const alertsOn = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  client: AgentCard,
  since: number,
) {
  const clientJson = JSON.stringify(client);
  const rows = yield* sql<{
    timestamp: string;
    payload: Omit<StoredAlert, "timestamp">;
  }>`SELECT occurred_at_ms::text AS timestamp, payload FROM events
    WHERE payload ->> 'type' = 'alert'
      AND payload -> 'client' = ${clientJson}::jsonb
      AND occurred_at_ms > ${since}`;
  return rows.map(
    (row): StoredAlert => ({
      ...row.payload,
      timestamp: Number(row.timestamp),
    }),
  );
});

const appendBatch = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  db: Database,
  batch: readonly BaseEvent[],
) {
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

/** Reads a page of events, none after `through`. */
const readPage = Effect.fnUntraced(function* (
  db: Database,
  params: StoreReadEventsParams = {},
  through?: bigint,
) {
  const page = yield* scanPage(db, params, { through });
  const entries = page.entries.map(({ event }) => event);
  return { ...page, entries };
});

/** Which events after the cursor a scan returns, and how many. */
export interface ScanFilter {
  /** The position of the last event to return. */
  through?: bigint;
  /** Returns only the conversations this Client Agent started. */
  client?: AgentCard;
  limit?: number;
}

/** Reads a page of events with their cursors. */
const scanPage = Effect.fnUntraced(function* (
  db: Database,
  { conversationId, cursor = "0" }: StoreReadEventsParams,
  { through, client, limit = PAGE_SIZE }: ScanFilter,
) {
  const after = yield* positionOf(cursor);
  const conditions: SQL[] = [gt(events.position, after)];
  if (through !== undefined) {
    conditions.push(lte(events.position, through));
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
    cursor: String(row.position),
    event: {
      ...row.payload,
      conversationId: ConversationId.make(row.conversationId),
      timestamp: row.timestamp,
      ...(row.sent === null ? {} : { sent: row.sent }),
    },
  }));
  const lastCursor = entries.at(-1)?.cursor ?? String(after);
  return { entries, cursor: lastCursor, hasMore: rows.length > limit };
});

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

/** The position of the last event, or zero in an empty store. */
const latestPosition = Effect.fnUntraced(function* (db: Database) {
  const [last] = yield* db
    .select({ position: events.position })
    .from(events)
    .orderBy(desc(events.position))
    .limit(1);
  return last?.position ?? 0n;
});

const eventWithKey = Effect.fnUntraced(function* (db: Database, key: string) {
  const [row] = yield* db
    .select({ conversationId: events.conversationId, payload: events.payload })
    .from(events)
    .where(expression`${events.payload} ->> 'deduplicationKey' = ${key}`)
    .limit(1);
  return row;
});

const openHistory = Effect.fnUntraced(function* (db: Database) {
  const through = yield* latestPosition(db);
  const readHistory: EventStore["read"] = (params) =>
    readPage(db, params, through);
  return readHistory;
});

function runWithConversationLock<A, E>(
  sql: SqlClient.SqlClient,
  id: ConversationId,
  operation: Effect.Effect<A, E>,
) {
  const lockAndRun = Effect.gen(function* () {
    yield* sql`SELECT pg_advisory_xact_lock(0, hashtext(${id}))`;
    return yield* operation;
  });
  return sql.withTransaction(lockAndRun);
}

const conversationChanged = Data.tagged<{
  readonly _tag: "ConversationChanged";
}>("ConversationChanged");

const failIfChanged = Effect.fnUntraced(function* (
  db: Database,
  id: ConversationId,
  cursor: string,
) {
  const eventType = expression`${events.payload} ->> 'type'`;
  const changes = yield* db
    .select({ position: events.position })
    .from(events)
    .where(
      and(
        eq(events.conversationId, id),
        gt(events.position, BigInt(cursor)),
        inArray(eventType, ["message", "state"]),
      ),
    )
    .limit(1);
  if (changes.length > 0) {
    yield* Effect.fail(conversationChanged());
  }
});
