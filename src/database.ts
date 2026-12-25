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
  type SQL,
} from "drizzle-orm";
import { alias, bigint, jsonb, pgTable, text } from "drizzle-orm/pg-core";
/* eslint-enable agent-code-guard/prefer-effect-platform -- End of Drizzle imports. */
import {
  Effect,
  Option,
  type ParseResult,
  type Redacted,
  Schema,
} from "effect";
import {
  type BaseEvent,
  cursorSchema,
  type Page,
  PAGE_SIZE,
  type WithCursor,
} from "./events.js";
import { AgentCard, ConversationId } from "./messages.js";

/** Serialize appends so positions follow commit order. */
const STORE_LOCK = 1;

/** The payload contains the rest of each event, including its type. */
const events = pgTable("events", {
  position: bigint({ mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
  conversationId: text("conversation_id").$type<ConversationId>().notNull(),
  client: jsonb().$type<AgentCard>().notNull(),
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
   * Returns a page of up to 50 events in order, each with its cursor.
   * An event with a `msgId` also carries the message it names, in `sent`.
   */
  readonly readPage: (
    params?: StoreReadEventsParams,
  ) => Effect.Effect<
    Page<WithCursor<BaseEvent>>,
    SqlError.SqlError | ParseResult.ParseError
  >;

  /** The cursor of the last event, or "0" in an empty store. */
  readonly lastCursor: Effect.Effect<string, SqlError.SqlError>;
}

/** The PostgreSQL connections that the event store and the adapters share. */
export function databaseConnections(url: Redacted.Redacted) {
  return PgClient.layer({ url });
}

/** Creates the event store on the database, and its table if the database lacks it. */
export const createEventStore = Effect.fn("createEventStore")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const db = yield* PgDrizzle.make();
  yield* createMissingTable(sql);

  const store: EventStore = {
    append: (batch) => appendBatch(sql, db, batch),
    readPage: (params) => readPage(db, params),
    lastCursor: lastCursor(db),
  };
  return store;
});

/**
 * Which events a read returns.
 *
 * @category Event store
 */
interface StoreReadEventsParams {
  /** Returns only events whose `conversationId` is this. */
  readonly conversationId?: ConversationId;
  /** Returns only the events of this Client Agent's conversations. */
  readonly client?: AgentCard;
  /** Returns only events after this cursor. Omit to start at the beginning. */
  readonly after?: string;
}

function createMissingTable(sql: SqlClient.SqlClient) {
  return Effect.gen(function* () {
    yield* sql`CREATE TABLE IF NOT EXISTS events (
    position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    conversation_id text NOT NULL,
    client jsonb NOT NULL,
    occurred_at_ms bigint NOT NULL,
    payload jsonb NOT NULL
  )`;
    yield* sql`CREATE INDEX IF NOT EXISTS events_conversation ON events (conversation_id, position)`;
    yield* sql`CREATE INDEX IF NOT EXISTS events_client ON events (client, position)`;
    yield* sql`CREATE INDEX IF NOT EXISTS events_by_type ON events (conversation_id,(payload ->> 'type'),position)`;
    yield* sql`CREATE INDEX IF NOT EXISTS events_time ON events (occurred_at_ms)`;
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
    // A cursor must never advance past a batch that has yet to commit.
    const lockAndInsert = Effect.gen(function* () {
      yield* sql`SELECT pg_advisory_xact_lock(${STORE_LOCK})`;
      const clients = yield* clientsOf(db, batch);
      const rows = [];
      for (const { conversationId, timestamp, ...payload } of batch) {
        const client = clients.get(conversationId);
        if (client === undefined) {
          return yield* Effect.dieMessage(
            `The event store has no Client Agent for conversation ${conversationId}: its first event must be a Client Agent's message.`,
          );
        }
        rows.push({ conversationId, client, timestamp, payload });
      }
      yield* db.insert(events).values(rows);
    });
    yield* sql.withTransaction(lockAndInsert);
  });
}

/**
 * The Client Agent of each conversation in a batch. It is the one saved with
 * the conversation's earlier events, or else the sender of the conversation's
 * first message in the batch.
 */
const clientsOf = Effect.fnUntraced(function* (
  db: Database,
  batch: readonly BaseEvent[],
) {
  const conversationIds = [
    ...new Set(batch.map(({ conversationId }) => conversationId)),
  ];
  const saved = yield* db
    .selectDistinct({
      conversationId: events.conversationId,
      client: events.client,
    })
    .from(events)
    .where(inArray(events.conversationId, conversationIds));
  const clients = new Map(
    saved.map(({ conversationId, client }) => [conversationId, client]),
  );
  for (const event of batch) {
    const starting = startingMessage(event);
    if (Option.isSome(starting) && !clients.has(event.conversationId)) {
      clients.set(event.conversationId, starting.value.message.sender);
    }
  }
  return clients;
});

/** Decodes a message that a Client Agent sent. Only such a message starts a conversation. */
const startingMessage = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("message"),
    message: Schema.Struct({ sender: AgentCard }),
  }),
);

type Database = Effect.Effect.Success<ReturnType<typeof PgDrizzle.make>>;

/** Reads the page of events that follows a cursor. */
function readPage(
  db: Database,
  { conversationId, client, after = "0" }: StoreReadEventsParams = {},
) {
  return Effect.gen(function* () {
    const position = yield* positionOf(after);
    const conditions: SQL[] = [gt(events.position, position)];
    if (conversationId !== undefined) {
      conditions.push(eq(events.conversationId, conversationId));
    }
    if (client !== undefined) {
      const clientJson = JSON.stringify(client);
      conditions.push(expression`${events.client} = ${clientJson}::jsonb`);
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
      .limit(PAGE_SIZE + 1);
    const entries = rows.slice(0, PAGE_SIZE).map((row) => ({
      ...row.payload,
      conversationId: ConversationId.make(row.conversationId),
      timestamp: row.timestamp,
      ...(row.sent === null ? {} : { sent: row.sent }),
      cursor: String(row.position),
    }));
    const cursor = entries.at(-1)?.cursor ?? String(position);
    return { entries, cursor, hasMore: rows.length > PAGE_SIZE };
  });
}

const positionOf = Schema.decode(
  cursorSchema.pipe(Schema.compose(Schema.BigInt)),
);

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
