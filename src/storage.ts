/** @file Stores and retrieves events in commit order across conversations. */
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
  or,
  type SQL,
} from "drizzle-orm";
import { alias, bigint, jsonb, pgTable, text } from "drizzle-orm/pg-core";
/* eslint-enable agent-code-guard/prefer-effect-platform -- End of Drizzle imports. */
import {
  Chunk,
  Config,
  ConfigError,
  Context,
  Effect,
  Layer,
  type ParseResult,
  PubSub,
  Queue,
  Record as Records,
  Schema,
  Stream,
} from "effect";
import { BaseEvent, type EventRegistry, type EventTypes } from "./events.js";
import { AgentCard } from "./identity.js";
import { type ConversationId, Message } from "./messages.js";

const databaseEnvironment = Config.all({
  /** A PostgreSQL connection URL (`postgres://user:password@host:5432/database`). */
  SHARNESS_DATABASE_URL: Config.redacted("SHARNESS_DATABASE_URL"),
});

/**
 * The server stores events in PostgreSQL.
 *
 * @category Database variables
 */
type DatabaseVariables = Config.Config.Success<typeof databaseEnvironment>;

const DATABASE_UNAVAILABLE =
  "Could not open PostgreSQL. Check SHARNESS_DATABASE_URL.";

// A reader could skip an uncommitted event if another writer committed a higher position first.
const STORE_LOCK = 1;

const events = pgTable("events", {
  position: bigint({ mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
  conversationId: text("conversation_id").$type<ConversationId>().notNull(),
  timestamp: bigint("occurred_at_ms", { mode: "number" }).notNull(),
  payload: jsonb().$type<{ readonly type: string }>().notNull(),
});

/** Conversations record receipt before the firewall checks the message. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- Conversations append it.
export const ConversationMessageReceivedEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("conversation.message-received"),
  message: Message,
  /** The Client Agent of the conversation. */
  client: AgentCard,
});
/**
 * A message arrived, whether or not the firewall allows it.
 *
 * @category Conversation events
 */
export type ConversationMessageReceivedEvent =
  typeof ConversationMessageReceivedEvent.Type;

declare module "./events.js" {
  interface EventTypes {
    readonly "conversation.message-received": ConversationMessageReceivedEvent;
  }
}

/** The largest number of events in a page. */
export const PAGE_SIZE = 50;

const DECIMAL_POSITION = /^(?:0|[1-9]\d{0,18})$/u;
/** Accepts decimal positions in the database’s nonnegative bigint range. */
export const Cursor = Schema.String.pipe(
  Schema.pattern(DECIMAL_POSITION),
  Schema.filter((text) => BigInt(text) <= 9_223_372_036_854_775_807n, {
    jsonSchema: { type: "string", pattern: DECIMAL_POSITION.source },
  }),
  Schema.brand("Cursor"),
);
/**
 * The position of an event in the list. A read continues after it.
 *
 * @category Event store
 */
export type Cursor = typeof Cursor.Type;

/** The cursor before the first event. */
export const START_CURSOR = Cursor.make("0");

const StoredFields = Schema.Struct({
  cursor: Cursor,
  /**
   * Message IDs can recur. The store finds the most recent preceding message
   * with this ID in the same conversation.
   */
  messageEvent: Schema.optionalWith(
    Schema.Struct({
      ...ConversationMessageReceivedEvent.fields,
      cursor: Cursor,
    }),
    { nullable: true },
  ),
});
/**
 * Each stored event has a cursor and can refer to an earlier message.
 *
 * @category Event store
 */
type StoredFields = typeof StoredFields.Type;

/**
 * Readers see events of all types in commit order.
 *
 * @category Event store
 */
export interface EventStore {
  /** Saves all the events, in order, or none of them. */
  readonly append: (
    events: readonly BaseEvent[],
  ) => Effect.Effect<void, SqlError.SqlError>;

  /** Returns a page of the matching events after the cursor. */
  readonly readPage: <T extends keyof EventTypes>(
    params: StoreReadParams<T>,
  ) => Effect.Effect<Page<StoredEvent<T>>, StoreReadError>;

  /** Streams matches after the cursor, then waits for this store to append more events. */
  readonly subscribe: <T extends keyof EventTypes>(
    params: StoreReadParams<T>,
  ) => Stream.Stream<StoredEvent<T>, StoreReadError>;

  /** The cursor of the last event, or "0" in an empty store. */
  readonly lastCursor: Effect.Effect<Cursor, SqlError.SqlError>;
}
/** The server's event store. */
export const EventStore = Context.GenericTag<EventStore>("EventStore");

/** @category Event store */
type StoreReadError = SqlError.SqlError | ParseResult.ParseError;

/**
 * An event with the cursor that resumes after it.
 *
 * @category Event store
 */
export type WithCursor<T> = T & { readonly cursor: Cursor };

/**
 * The store uses each event’s schema from the event registry to decode it.
 *
 * @category Event store
 */
export type StoredEvent<T extends keyof EventTypes> = EventTypes[T] &
  StoredFields;

/**
 * Always resume from the page cursor. Conversation reads can advance it
 * past hidden events even when the page is empty.
 *
 * @category Event store
 */
export interface Page<T> {
  entries: readonly T[];
  /** Pass to the next read to continue after these entries. */
  cursor: Cursor;
  hasMore: boolean;
}

/**
 * Opens PostgreSQL connections using `SHARNESS_DATABASE_URL` and reports
 * configuration or connection errors.
 */
export const databaseLayer = PgClient.layerConfig(
  Config.map(
    databaseEnvironment,
    ({ SHARNESS_DATABASE_URL: url }: DatabaseVariables) => ({ url }),
  ),
).pipe(
  Layer.mapError((error) =>
    ConfigError.isConfigError(error) ? error : DATABASE_UNAVAILABLE,
  ),
);

/** Creates the events table and indexes if missing. */
export function eventStoreLayer(registry: EventRegistry) {
  return Layer.effect(EventStore, createEventStore(registry));
}

const createEventStore = Effect.fn("createEventStore")(function* (
  registry: EventRegistry,
) {
  const sql = yield* SqlClient.SqlClient;
  const db = yield* PgDrizzle.make();
  yield* Effect.mapError(createMissingTable(sql), () => DATABASE_UNAVAILABLE);
  const appended = yield* PubSub.sliding<undefined>(1);
  const context = { sql, db, registry, appended };

  const store: EventStore = {
    append: (events) => append(context, events),
    readPage: ({ filter, cursor = START_CURSOR }) =>
      readPage(context, filter, cursor),
    subscribe: (params) => subscribe(context, params),
    lastCursor: lastCursor(db),
  };
  return store;
});

/**
 * An event must match a listed type and every field specified for that type.
 * An empty filter matches nothing.
 *
 * @category Event store
 */
type EventFilter<T extends keyof EventTypes> = {
  readonly [K in T]: Partial<Omit<EventTypes[K], "type" | "timestamp">>;
};

/**
 * Reads and subscriptions use the same filter and starting position.
 *
 * @category Event store
 */
interface StoreReadParams<T extends keyof EventTypes> {
  readonly filter: EventFilter<T>;
  /** Returns only events after this cursor. Omit to start at the beginning. */
  readonly cursor?: Cursor;
}

function createMissingTable(sql: SqlClient.SqlClient) {
  return Effect.gen(function* () {
    yield* sql`CREATE TABLE IF NOT EXISTS events (
    position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    conversation_id text NOT NULL,
    occurred_at_ms bigint NOT NULL,
    payload jsonb NOT NULL
  )`;
    yield* sql`CREATE INDEX IF NOT EXISTS events_conversation ON events (conversation_id, position)`;
    yield* sql`CREATE INDEX IF NOT EXISTS events_by_type ON events (conversation_id,(payload ->> 'type'),position)`;
    yield* sql`CREATE INDEX IF NOT EXISTS events_time ON events (occurred_at_ms)`;
  });
}

const append = Effect.fn("appendEvents")(function* (
  { sql, db, appended }: StoreContext,
  newEvents: readonly BaseEvent[],
) {
  if (newEvents.length === 0) {
    return;
  }
  const rows = newEvents.map(({ conversationId, timestamp, ...payload }) => ({
    conversationId,
    timestamp,
    payload,
  }));
  const lockAndInsert = Effect.gen(function* () {
    yield* sql`SELECT pg_advisory_xact_lock(${STORE_LOCK})`;
    yield* db.insert(events).values(rows);
  });
  yield* Effect.ensuring(
    sql.withTransaction(lockAndInsert),
    PubSub.publish(appended, undefined),
  );
});

type Database = Effect.Effect.Success<ReturnType<typeof PgDrizzle.make>>;

interface StoreContext {
  readonly sql: SqlClient.SqlClient;
  readonly db: Database;
  readonly registry: EventRegistry;
  /** Subscribers read from PostgreSQL because a wake-up can cover several batches. */
  readonly appended: PubSub.PubSub<undefined>;
}

const readPage = Effect.fn("readEventPage")(function* <
  T extends keyof EventTypes,
>(
  { db, registry }: StoreContext,
  filter: Readonly<Record<T, object>>,
  cursor: Cursor,
) {
  const types = Records.keys(filter);
  const entries: Array<StoredEvent<T>> = [];
  if (types.length === 0) {
    return { entries, cursor, hasMore: false };
  }
  const schemas: Array<Schema.Schema<EventTypes[T]>> = types.map(
    (type) => registry[type],
  );
  const stored = Schema.extend(Schema.Union(...schemas), StoredFields);
  const decodeEvent = Schema.decodeUnknown(stored, {
    onExcessProperty: "preserve",
  });
  const matches: Array<SQL | undefined> = [];
  for (const [type, fields] of Records.toEntries(filter)) {
    const conditions = [expression`${events.payload} ->> 'type' = ${type}`];
    for (const [field, value] of Object.entries(fields)) {
      if (value === undefined) {
        continue;
      }
      const json = JSON.stringify(value);
      const condition =
        field === "conversationId"
          ? expression`${events.conversationId} = ${value}`
          : expression`${events.payload} -> ${field} = ${json}::jsonb`;
      conditions.push(condition);
    }
    matches.push(and(...conditions));
  }
  const rows = yield* db
    .select({
      position: events.position,
      conversationId: events.conversationId,
      timestamp: events.timestamp,
      payload: events.payload,
      messageEvent: expression<unknown>`(${messageEventOf(db)})`,
    })
    .from(events)
    .where(and(gt(events.position, BigInt(cursor)), or(...matches)))
    .orderBy(events.position)
    .limit(PAGE_SIZE + 1);
  for (const row of rows.slice(0, PAGE_SIZE)) {
    const event = yield* decodeEvent({
      ...row.payload,
      conversationId: row.conversationId,
      timestamp: row.timestamp,
      cursor: String(row.position),
      messageEvent: row.messageEvent,
    });
    entries.push(event);
  }
  const last = entries.at(-1)?.cursor ?? cursor;
  return { entries, cursor: last, hasMore: rows.length > PAGE_SIZE };
});

function subscribe<T extends keyof EventTypes>(
  context: StoreContext,
  { filter, cursor: start = START_CURSOR }: StoreReadParams<T>,
) {
  const subscribing = Effect.gen(function* () {
    const wakeUps = yield* PubSub.subscribe(context.appended);
    let cursor = start;
    const nextEvents = Effect.gen(function* () {
      for (;;) {
        const page = yield* readPage(context, filter, cursor);
        cursor = page.cursor;
        if (page.entries.length > 0) {
          return Chunk.fromIterable(page.entries);
        }
        yield* Queue.take(wakeUps);
      }
    });
    return Stream.repeatEffectChunk(nextEvents);
  });
  return Stream.unwrapScoped(subscribing);
}

function messageEventOf(db: Database) {
  const named = alias(events, "named");
  return db
    .select({
      messageEvent: expression`${named.payload} || jsonb_build_object(
        'conversationId', ${named.conversationId},
        'timestamp', ${named.timestamp},
        'cursor', ${named.position}::text
      )`,
    })
    .from(named)
    .where(
      and(
        eq(named.conversationId, events.conversationId),
        lt(named.position, events.position),
        expression`${events.payload} ->> 'msgId' IS NOT NULL`,
        expression`${named.payload} ->> 'type' = 'conversation.message-received'`,
        expression`${named.payload} -> 'message' ->> 'id' = ${events.payload} ->> 'msgId'`,
      ),
    )
    .orderBy(desc(named.position))
    .limit(1);
}

const lastCursor = Effect.fnUntraced(function* (db: Database) {
  const [last] = yield* db
    .select({ position: events.position })
    .from(events)
    .orderBy(desc(events.position))
    .limit(1);
  return Cursor.make(String(last?.position ?? 0n));
});
