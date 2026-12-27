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
  inArray,
  lt,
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
  Schema,
  Stream,
} from "effect";
import type { AgentCard } from "./identity.js";
import { BaseEvent, type EventRegistry, type EventTypes } from "./events.js";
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

/** How long a subscriber waits before it reads again without being told of new events, for those another process saved. */
const SUBSCRIBE_PAUSE = "1 second";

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
export const ConversationMessageEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("message"),
  message: Message,
});
/**
 * A stored message, including one the firewall blocked.
 *
 * @category Conversation events
 */
export type ConversationMessageEvent = typeof ConversationMessageEvent.Type;

declare module "./events.js" {
  interface EventTypes {
    readonly message: ConversationMessageEvent;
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

const decodeNamedMessageEvent = Schema.decodeUnknown(
  Schema.NullOr(
    Schema.Struct({
      ...ConversationMessageEvent.fields,
      cursor: Cursor,
    }),
  ),
);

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

  /** Returns a page of the matching events after the cursor. A filter on types returns events of those types. */
  readonly readPage: {
    <T extends keyof EventTypes>(
      params: StoreReadEventsParams & TypesFilter<T>,
    ): Effect.Effect<Page<StoredEvent<EventTypes[T]>>, StoreReadError>;
    (
      params?: StoreReadEventsParams,
    ): Effect.Effect<Page<StoredEvent>, StoreReadError>;
  };

  /** Streams the matching events after the cursor, then each new one as it is saved. A filter on types returns events of those types. */
  readonly subscribe: {
    <T extends keyof EventTypes>(
      params: StoreSubscribeParams & TypesFilter<T>,
    ): Stream.Stream<StoredEvent<EventTypes[T]>, StoreReadError>;
    (params?: StoreSubscribeParams): Stream.Stream<StoredEvent, StoreReadError>;
  };

  /** The cursor of the last event, or "0" in an empty store. */
  readonly lastCursor: Effect.Effect<Cursor, SqlError.SqlError>;
}

/** A filter that names event types. */
interface TypesFilter<T extends keyof EventTypes> {
  readonly filter: { readonly types: readonly T[] };
}

/** @category Event store */
type StoreReadError = SqlError.SqlError | ParseResult.ParseError;

/**
 * An event with the cursor that resumes after it.
 *
 * @category Conversation events
 */
export type WithCursor<T> = T & { readonly cursor: Cursor };

/**
 * An event as the store returns it. An event with a `msgId` also carries the
 * message event it names.
 *
 * @category Event store
 */
export type StoredEvent<A extends BaseEvent = BaseEvent> = WithCursor<A> & {
  readonly messageEvent?: WithCursor<ConversationMessageEvent>;
};

/**
 * The cursor resumes after the last entry, including at the end of the list.
 *
 * @category Conversation events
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
  return registry.register("message", ConversationMessageEvent);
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
    readPage: pageReader(context),
    subscribe: subscriber(context),
    lastCursor: lastCursor(db),
  };
  return store;
});

/**
 * Which events a subscription returns.
 *
 * @category Event store
 */
interface StoreSubscribeParams {
  readonly filter?: EventFilter;
  /** Returns only events after this cursor. Omit to start at the beginning. */
  readonly cursor?: Cursor;
}

/**
 * Which events a read or a subscription returns.
 *
 * @category Event store
 */
interface EventFilter {
  /** Events of any of these registered types. Omit for every event. */
  readonly types?: ReadonlyArray<keyof EventTypes>;
  /** Events of this conversation. Omit for every conversation. */
  readonly conversationId?: ConversationId;
}

/**
 * Which events a read returns.
 *
 * @category Event store
 */
interface StoreReadEventsParams extends StoreSubscribeParams {
  /** Returns only the events of this Client Agent's conversations. */
  readonly client?: AgentCard;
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
  yield* sql.withTransaction(lockAndInsert);
  yield* PubSub.publish(appended, undefined);
});

type Database = Effect.Effect.Success<ReturnType<typeof PgDrizzle.make>>;

interface StoreContext {
  readonly db: Database;
  readonly registry: EventRegistry;
  /** Tells subscribers that there are new events to read. */
  readonly appended: PubSub.PubSub<undefined>;
}

/** Returns the store's `readPage`. */
function pageReader({ db, registry }: StoreContext): EventStore["readPage"] {
  function readPage<T extends keyof EventTypes>(
    params: StoreReadEventsParams & TypesFilter<T>,
  ): Effect.Effect<Page<StoredEvent<EventTypes[T]>>, StoreReadError>;
  function readPage(
    params?: StoreReadEventsParams,
  ): Effect.Effect<Page<StoredEvent>, StoreReadError>;
  function readPage(params: StoreReadEventsParams = {}) {
    const types = params.filter?.types;
    if (types === undefined) {
      return readPageOf(db, Schema.typeSchema(BaseEvent), params);
    }
    return Effect.gen(function* () {
      // The server registers every event type before it starts a reader.
      const schemas = yield* Effect.orDie(
        Effect.all(types.map(registry.lookup)),
      );
      return yield* readPageOf(db, Schema.Union(...schemas), params);
    });
  }
  return readPage;
}

/** Reads the page of matching events that follows a cursor, each checked against the schema. */
const readPageOf = Effect.fn("readEventPage")(function* <A extends BaseEvent>(
  db: Database,
  schema: Schema.Schema<A>,
  { filter = {}, client, cursor = START_CURSOR }: StoreReadEventsParams,
) {
  const { types, conversationId } = filter;
  const conditions: SQL[] = [gt(events.position, BigInt(cursor))];
  if (conversationId !== undefined) {
    conditions.push(eq(events.conversationId, conversationId));
  }
  if (types !== undefined) {
    conditions.push(inArray(expression`${events.payload} ->> 'type'`, types));
  }
  if (client !== undefined) {
    const owner = clientOf(db);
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
      messageEvent: expression<unknown>`(${messageEventOf(db)})`,
    })
    .from(events)
    .where(and(...conditions))
    .orderBy(events.position)
    .limit(PAGE_SIZE + 1);
  const checkEvent = Schema.validate(schema, { onExcessProperty: "preserve" });
  const entries: Array<StoredEvent<A>> = [];
  for (const row of rows.slice(0, PAGE_SIZE)) {
    const messageEvent = yield* decodeNamedMessageEvent(row.messageEvent);
    const event = yield* checkEvent({
      ...row.payload,
      conversationId: row.conversationId,
      timestamp: row.timestamp,
    });
    entries.push({
      ...event,
      cursor: Cursor.make(String(row.position)),
      ...(messageEvent === null ? {} : { messageEvent }),
    });
  }
  const last = entries.at(-1)?.cursor ?? cursor;
  return { entries, cursor: last, hasMore: rows.length > PAGE_SIZE };
});

/** Returns the store's `subscribe`. */
function subscriber(context: StoreContext): EventStore["subscribe"] {
  const readPage = pageReader(context);
  function subscribe<T extends keyof EventTypes>(
    params: StoreSubscribeParams & TypesFilter<T>,
  ): Stream.Stream<StoredEvent<EventTypes[T]>, StoreReadError>;
  function subscribe(
    params?: StoreSubscribeParams,
  ): Stream.Stream<StoredEvent, StoreReadError>;
  function subscribe({
    filter,
    cursor: start = START_CURSOR,
  }: StoreSubscribeParams = {}) {
    const subscribing = Effect.gen(function* () {
      const wakeUps = yield* PubSub.subscribe(context.appended);
      let cursor = start;
      const nextEvents = Effect.gen(function* () {
        for (;;) {
          const page = yield* readPage({ filter, cursor });
          cursor = page.cursor;
          if (page.entries.length > 0) {
            return Chunk.fromIterable(page.entries);
          }
          yield* Effect.timeoutOption(Queue.take(wakeUps), SUBSCRIBE_PAUSE);
        }
      });
      return Stream.repeatEffectChunk(nextEvents);
    });
    return Stream.unwrapScoped(subscribing);
  }
  return subscribe;
}

/** The sender of the first message in the scanned event's conversation. It identifies the client, even when blocked or earlier than the cursor. */
function clientOf(db: Database) {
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
  return Cursor.make(String(last?.position ?? 0n));
});
