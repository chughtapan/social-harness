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
  type SQL,
} from "drizzle-orm";
import { alias, bigint, jsonb, pgTable, text } from "drizzle-orm/pg-core";
/* eslint-enable agent-code-guard/prefer-effect-platform -- End of Drizzle imports. */
import {
  Config,
  ConfigError,
  Effect,
  Layer,
  Metric,
  type ParseResult,
  Schema,
} from "effect";
import type { AgentCard } from "./identity.js";
import { ConversationId, Message } from "./messages.js";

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

const appendDuration = Metric.timer(
  "sharness.store.append.duration",
  "Milliseconds to append events",
);

const readPageDuration = Metric.timer(
  "sharness.store.read_page.duration",
  "Milliseconds to read a page of events",
);

/** Serialize appends so positions follow commit order. */
const STORE_LOCK = 1;

/** The payload contains the rest of each event, including its type. */
const events = pgTable("events", {
  position: bigint({ mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
  conversationId: text("conversation_id").$type<ConversationId>().notNull(),
  timestamp: bigint("occurred_at_ms", { mode: "number" }).notNull(),
  payload: jsonb().$type<{ readonly type: string }>().notNull(),
});

/** Shared by every event in the append-only store. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- Conversation and firewall events extend these fields.
export const BaseEvent = Schema.Struct({
  type: Schema.String,
  conversationId: ConversationId,
  /** Unix milliseconds when the event occurred. */
  timestamp: Schema.NonNegativeInt,
});
/**
 * Shared by every event in the append-only store.
 *
 * @category Conversation events
 */
export type BaseEvent = typeof BaseEvent.Type;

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

/** The largest number of entries in a page. */
export const PAGE_SIZE = 50;

const DECIMAL_POSITION = /^(?:0|[1-9]\d{0,18})$/u;
/** A cursor: the position of an event in the list, as decimal digits. */
export const cursorSchema = Schema.String.pipe(
  Schema.pattern(DECIMAL_POSITION),
  Schema.filter((text) => BigInt(text) <= 9_223_372_036_854_775_807n, {
    jsonSchema: { type: "string", pattern: DECIMAL_POSITION.source },
  }),
);

const decodeNamedMessageEvent = Schema.decodeUnknown(
  Schema.NullOr(
    Schema.Struct({
      ...ConversationMessageEvent.fields,
      cursor: Schema.String,
    }),
  ),
);

const positionOf = Schema.decode(
  cursorSchema.pipe(Schema.compose(Schema.BigInt)),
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

  /** Returns a page of events in order. */
  readonly readPage: (
    params?: StoreReadEventsParams,
  ) => Effect.Effect<
    Page<StoredEvent>,
    SqlError.SqlError | ParseResult.ParseError
  >;

  /** The cursor of the last event, or "0" in an empty store. */
  readonly lastCursor: Effect.Effect<string, SqlError.SqlError>;
}

/**
 * An event with the cursor that resumes after it.
 *
 * @category Conversation events
 */
export type WithCursor<T> = T & { readonly cursor: string };

/**
 * An event as the store returns it. An event with a `msgId` also carries the
 * message event it names.
 *
 * @category Event store
 */
export type StoredEvent = WithCursor<BaseEvent> & {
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
  cursor: string;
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

/** Creates the event store on the database, and its table if the database lacks it. */
export const createEventStore = Effect.fn("createEventStore")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const db = yield* PgDrizzle.make();
  yield* Effect.mapError(createMissingTable(sql), () => DATABASE_UNAVAILABLE);

  const store: EventStore = {
    append: (events) => append(sql, db, events),
    readPage: (params) =>
      Metric.trackDuration(readPage(db, params), readPageDuration),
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
  readonly cursor?: string;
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

function append(
  sql: SqlClient.SqlClient,
  db: Database,
  newEvents: readonly BaseEvent[],
) {
  return Effect.gen(function* () {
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
    const saving = sql.withTransaction(lockAndInsert);
    yield* Metric.trackDuration(saving, appendDuration);
  });
}

type Database = Effect.Effect.Success<ReturnType<typeof PgDrizzle.make>>;

/** Reads the page of events that follows a cursor. */
function readPage(
  db: Database,
  { conversationId, client, cursor = "0" }: StoreReadEventsParams = {},
) {
  return Effect.gen(function* () {
    const position = yield* positionOf(cursor);
    const conditions: SQL[] = [gt(events.position, position)];
    if (conversationId !== undefined) {
      conditions.push(eq(events.conversationId, conversationId));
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
    const entries: StoredEvent[] = [];
    for (const row of rows.slice(0, PAGE_SIZE)) {
      const messageEvent = yield* decodeNamedMessageEvent(row.messageEvent);
      entries.push({
        ...row.payload,
        conversationId: ConversationId.make(row.conversationId),
        timestamp: row.timestamp,
        cursor: String(row.position),
        ...(messageEvent === null ? {} : { messageEvent }),
      });
    }
    const last = entries.at(-1)?.cursor ?? String(position);
    return { entries, cursor: last, hasMore: rows.length > PAGE_SIZE };
  });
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
  return String(last?.position ?? 0n);
});
