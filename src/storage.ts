/**
 * @file One append-only PostgreSQL list for all event types, and the fields,
 * cursor and page that every reader of it shares.
 */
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
 * Where the events are stored.
 *
 * @category Database variables
 */
type DatabaseVariables = Config.Config.Success<typeof databaseEnvironment>;

const DATABASE_UNAVAILABLE =
  "Could not open PostgreSQL. Check SHARNESS_DATABASE_URL.";

/** Serialize appends so positions follow commit order. */
const STORE_LOCK = 1;

/** The payload contains the rest of each event, including its type. */
const events = pgTable("events", {
  position: bigint({ mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
  conversationId: text("conversation_id").$type<ConversationId>().notNull(),
  timestamp: bigint("occurred_at_ms", { mode: "number" }).notNull(),
  payload: jsonb().$type<{ readonly type: string }>().notNull(),
});

/** A stored message, including one the firewall blocked. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- Conversations list it among the events an agent sees.
export const ConversationMessageReceivedEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("conversation.message-received"),
  message: Message,
  /** The Client Agent of the conversation. */
  client: AgentCard,
});
/**
 * A stored message, including one the firewall blocked.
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

/** The largest number of entries in a page. */
export const PAGE_SIZE = 50;

const DECIMAL_POSITION = /^(?:0|[1-9]\d{0,18})$/u;
/** The position of an event in the list, as decimal digits. */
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

/** What the store adds to each event it returns. */
const StoredFields = Schema.Struct({
  cursor: Cursor,
  /** The message event that the event names in its `msgId`, if it names one. */
  messageEvent: Schema.optionalWith(
    Schema.Struct({
      ...ConversationMessageReceivedEvent.fields,
      cursor: Cursor,
    }),
    { nullable: true },
  ),
});
/**
 * What the store adds to each event it returns.
 *
 * @category Event store
 */
type StoredFields = typeof StoredFields.Type;

/**
 * Keeps events of every type in one ordered list.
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

  /** Streams the matching events after the cursor, then each new one as it is saved. */
  readonly subscribe: <T extends keyof EventTypes>(
    params: StoreReadParams<T>,
  ) => Stream.Stream<StoredEvent<T>, StoreReadError>;

  /** The cursor of the last event, or "0" in an empty store. */
  readonly lastCursor: Effect.Effect<Cursor, SqlError.SqlError>;
}

/** @category Event store */
type StoreReadError = SqlError.SqlError | ParseResult.ParseError;

/**
 * An event with the cursor that resumes after it.
 *
 * @category Event store
 */
export type WithCursor<T> = T & { readonly cursor: Cursor };

/**
 * An event of one of the types `T`, as the store returns it.
 *
 * @category Event store
 */
export type StoredEvent<T extends keyof EventTypes> = EventTypes[T] &
  StoredFields;

/**
 * The cursor resumes after the last entry, including at the end of the list.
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
 * The PostgreSQL connections to the database `SHARNESS_DATABASE_URL` names.
 * Fails with what to fix if the variable is missing or the database cannot
 * be opened.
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

/** Registers the message event. */
export function registerStoreEvents(registry: EventRegistry) {
  return registry.register(
    "conversation.message-received",
    ConversationMessageReceivedEvent,
  );
}

/** Creates the event store on the database, and its table if the database lacks it. */
export const createEventStore = Effect.fn("createEventStore")(function* (
  registry: EventRegistry,
) {
  const sql = yield* SqlClient.SqlClient;
  const db = yield* PgDrizzle.make();
  yield* Effect.mapError(createMissingTable(sql), () => DATABASE_UNAVAILABLE);
  const appended = yield* PubSub.sliding<undefined>(1);
  const context = { db, registry, appended };

  const store: EventStore = {
    append: (events) => append(sql, context, events),
    readPage: ({ filter, cursor = START_CURSOR }) =>
      readPage(context, filter, cursor),
    subscribe: (params) => subscribe(context, params),
    lastCursor: lastCursor(db),
  };
  return store;
});

/**
 * Which events a read or a subscription returns: those of the event types it
 * names. Under each type, the fields an event of that type must equal.
 *
 * @category Event store
 */
type EventFilter<T extends keyof EventTypes> = {
  readonly [K in T]: Partial<Omit<EventTypes[K], "type" | "timestamp">>;
};

/**
 * Which events a read or a subscription returns, and after which cursor.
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
  sql: SqlClient.SqlClient,
  { db, appended }: StoreContext,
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
  // A cursor must never advance past events that have yet to commit.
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
  readonly db: Database;
  readonly registry: EventRegistry;
  /** Tells subscribers that there are new events to read. */
  readonly appended: PubSub.PubSub<undefined>;
}

/** Reads the page of matching events that follows a cursor. */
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
  // The server registers every event type before it starts a reader.
  const schemas = yield* Effect.orDie(Effect.all(types.map(registry.lookup)));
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

/** The message that an event names in its `msgId`, with its cursor. Adapters can reuse a message ID, so this is the last one before the event. */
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

/** The cursor of the last event, or "0" in an empty store. */
const lastCursor = Effect.fnUntraced(function* (db: Database) {
  const [last] = yield* db
    .select({ position: events.position })
    .from(events)
    .orderBy(desc(events.position))
    .limit(1);
  return Cursor.make(String(last?.position ?? 0n));
});
