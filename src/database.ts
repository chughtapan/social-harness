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
  type ReadEventsParams,
} from "./events.js";
import { type AgentCard, ConversationId } from "./messages.js";

/** The payload contains the rest of each event, including its type. */
const events = pgTable("events", {
  position: bigint({ mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
  conversationId: text("conversation_id").notNull(),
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
  const scan = scanner(db);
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
    .orderBy(desc(events.position))
    .limit(1)
    .pipe(Effect.map(([last]) => last?.position ?? 0n));
  return {
    append: appender(sql, db),
    read: reader(),
    scan,
    latest,
    lookup: (key: string) =>
      db
        .select()
        .from(events)
        .where(expression`${events.payload} ->> 'deduplicationKey' = ${key}`)
        .limit(1)
        .pipe(Effect.map(([row]) => row)),
    /** Gives a `read` that ends at what is now the last event, however many follow. */
    historyReader: Effect.map(latest, reader),
    owner: (conversationId: ConversationId) =>
      firstSender(db, conversationId).pipe(
        Effect.map(([first]) => first?.sender),
      ),
    /** Runs the operation in one transaction. No other server can hold the conversation's lock until it ends. */
    withConversationLock: transactionFor(sql),
    /** Fails if the conversation has a message or its closure after the cursor. */
    unchangedSince: changeCheck(db),
  };
});

/** Reads a page of events with their cursors. */
function scanner(db: Database) {
  const owner = firstSender(db, events.conversationId);
  const sent = namedMessage(db);
  return Effect.fnUntraced(function* (
    { conversationId, cursor }: ReadEventsParams,
    filter: {
      through?: bigint;
      client?: AgentCard;
      limit?: number;
    },
  ) {
    const after = yield* positionOf(cursor ?? "0");
    const limit = filter.limit ?? PAGE_SIZE;
    const rows = yield* db
      .select({
        position: events.position,
        conversationId: events.conversationId,
        timestamp: events.timestamp,
        payload: events.payload,
        sent: expression<unknown>`(${sent})`,
      })
      .from(events)
      .where(
        and(
          gt(events.position, after),
          filter.through === undefined
            ? undefined
            : lte(events.position, filter.through),
          conversationId === undefined
            ? undefined
            : eq(events.conversationId, conversationId),
          filter.client === undefined
            ? undefined
            : expression`(${owner}) = ${JSON.stringify(filter.client)}::jsonb`,
        ),
      )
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
    return {
      entries,
      cursor: entries.at(-1)?.cursor ?? String(after),
      hasMore: rows.length > limit,
    };
  });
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

/** The first message identifies the client, even when blocked or earlier than the cursor. */
function firstSender(
  db: Database,
  conversationId: ConversationId | typeof events.conversationId,
) {
  const opening = alias(events, "opening");
  return db
    .select({
      sender: expression<unknown>`${opening.payload} -> 'message' -> 'sender'`,
    })
    .from(opening)
    .where(
      and(
        eq(opening.conversationId, conversationId),
        expression`${opening.payload} ->> 'type' = 'message'`,
      ),
    )
    .orderBy(opening.position)
    .limit(1);
}

const changed = Data.tagged<{ readonly _tag: "ConversationChanged" }>(
  "ConversationChanged",
);

function transactionFor(sql: SqlClient.SqlClient) {
  return <A, E>(id: ConversationId, operation: Effect.Effect<A, E>) =>
    sql.withTransaction(
      Effect.zipRight(
        sql`SELECT pg_advisory_xact_lock(0, hashtext(${id}))`,
        operation,
      ),
    );
}

function changeCheck(db: Database) {
  const eventType = expression`${events.payload} ->> 'type'`;
  return (id: ConversationId, cursor: string) =>
    db
      .select({ position: events.position })
      .from(events)
      .where(
        and(
          eq(events.conversationId, id),
          gt(events.position, BigInt(cursor)),
          inArray(eventType, ["message", "state"]),
        ),
      )
      .limit(1)
      .pipe(
        Effect.flatMap((changes) =>
          changes.length > 0 ? Effect.fail(changed()) : Effect.void,
        ),
      );
}

function appender(
  sql: SqlClient.SqlClient,
  db: Database,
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
