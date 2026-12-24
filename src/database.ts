/**
 * @file The database. The `messages` table holds every message in the order
 * it was stored. The `firewall_checks` table holds the record of each check.
 * The `requests` table holds the requests clients identified by an id, and
 * `closed_conversations` the conversations that were closed. `sign_ins`
 * holds the conversations whose client can sign in to an account, and
 * `sign_in_requests` the server agent's requests that it does. Once the
 * tables are prepared, a failed query is treated as a defect, not as an
 * expected error.
 */

import { Model, SqlClient, type SqlError, type Statement } from "@effect/sql";
import * as PgDrizzle from "@effect/sql-drizzle/Pg";
import * as PgClient from "@effect/sql-pg/PgClient";
import {
  Context,
  Data,
  Effect,
  Layer,
  Order,
  type Redacted,
  Schema,
  String as Text,
} from "effect";
import type { Role } from "./norms/index.js";
import {
  events,
  sender as eventSender,
  messagesIn,
} from "./database/events.js";
import {
  type CheckedMessage,
  type CheckRecord,
  checkRecordSchema,
} from "./firewall.js";
import {
  type AgentCard,
  AgentId,
  AgentName,
  ClientId,
  ConversationId,
  externalConversationId,
  externalMsgId,
  MsgId,
  type TextMessage,
  UserId,
} from "./messages.js";

/**
 * The tables could not be prepared. The message tells the operator what to
 * do and contains no SQL.
 * @public
 */
export class DatabasePreparationError extends Data.TaggedError(
  "DatabasePreparationError",
)<{
  readonly reason: "schema" | "preparation";
}> {
  override get message(): string {
    return this.reason === "schema"
      ? "The database has tables this version of the server did not create; give the server an empty database"
      : "The server could not create its tables; check that SHARNESS_DATABASE_URL names a reachable database its login may create tables in";
  }
}

/**
 * One row of `messages`. `client` is the client of the conversation
 * `conversationId`. `fromServer` is true when the server agent wrote the
 * message and false when the client did. `storedAt` and `checkedAt` are in
 * Unix milliseconds.
 */
class MessageRow extends Model.Class<MessageRow>("MessageRow")({
  sequence: Model.Generated(Schema.Number),
  client: AgentName,
  conversationId: ConversationId,
  fromServer: Schema.Boolean,
  msgId: MsgId,
  text: Schema.String,
  replyTo: Schema.NullOr(MsgId),
  storedAt: Schema.NumberFromString,
  checkedAt: Schema.NullOr(Schema.NumberFromString),
}) {}

/** One row of `firewall_checks`: a check's record and the time of the check. */
// eslint-disable-next-line agent-code-guard/max-non-trivial-classes-per-file -- The messages and firewall_checks rows are model classes for their repositories, and the tables are one module.
class CheckRow extends Model.Class<CheckRow>("CheckRow")({
  sequence: Model.Generated(Schema.Number),
  checkedAt: Schema.NumberFromString,
  record: Model.JsonFromString(checkRecordSchema),
}) {}

/**
 * One row of `requests`: a request that `client` identified by `requestId`,
 * the conversation it was made in, the `digest` of its path and body, and
 * the message it sent, if it sent one.
 */
const RequestRow = Schema.Struct({
  client: AgentName,
  requestId: Schema.String,
  conversationId: ConversationId,
  digest: Schema.String,
  msgId: Schema.NullOr(MsgId),
});
/**
 * A request as `requests` holds it.
 * @useDeclaredType
 */
export type Request = typeof RequestRow.Type;

/** One row of `closed_conversations`: a conversation, and when it was closed in Unix milliseconds. */
const ClosedRow = Schema.Struct({
  conversationId: ConversationId,
  closedAt: Schema.NumberFromString,
});

/**
 * One row of `sign_ins`: a conversation whose `client` can sign in to an
 * account, and once it has, the account's `subject`, the space-separated
 * `scopes` of its latest signed-in request, and `sequence`, the place in
 * the order of messages at which the account or its scopes last changed.
 */
const SignInRow = Schema.Struct({
  conversationId: ConversationId,
  client: AgentName,
  subject: Schema.NullOr(Schema.String),
  scopes: Schema.NullOr(Schema.String),
  sequence: Schema.NullOr(Schema.Number),
});

/**
 * One row of `sign_in_requests`: the server agent asked the client of a
 * conversation to sign in with the space-separated `scopes`, when the
 * message at `sequence` was the conversation's newest, at `requestedAt` in
 * Unix milliseconds.
 */
const SignInRequestRow = Schema.Struct({
  conversationId: ConversationId,
  sequence: Schema.Number,
  scopes: Schema.String,
  requestedAt: Schema.NumberFromString,
});

/** An account a client signed in to: the issuer's `subject` for it, and the `scopes` its latest signed-in request was granted. */
export interface Account {
  readonly subject: string;
  readonly scopes: readonly string[];
}

/** A client that can sign in to an account, and the account it signed in to, when it has. */
export interface SignIn {
  readonly account?: Account;
}

/**
 * The client of a conversation started using an account, or the account's
 * scopes changed, at the place `sequence` in the order of messages.
 */
interface StoredSignIn {
  readonly sequence: number;
  readonly conversationId: ConversationId;
  readonly client: AgentName;
  readonly account: Account;
}

/** A sign-in the server agent asked a conversation's client for, after the message at `sequence`. */
export interface SignInRequest {
  readonly sequence: number;
  readonly scopes: readonly string[];
  readonly requestedAt: number;
}

/**
 * Creates the tables if the current schema is empty, in one transaction.
 *
 * If the schema already has exactly these tables and column names, nothing
 * is changed. This lets the server run under a login that cannot create
 * tables, on a database that another login prepared. Any other contents of
 * the schema are refused: unrelated tables, or these tables with different
 * column names. Column types are not compared.
 */
export const prepareTables = Effect.fn("prepareDatabase")(
  function* (sql: SqlClient.SqlClient) {
    const found = yield* sql<{
      name: string;
    }>`SELECT table_name || '.' || column_name AS name
      FROM information_schema.columns WHERE table_schema = current_schema()`;
    const columns = found.map(({ name }) => name).sort(Order.string);
    if (columns.join() === columnsOfTables().join()) {
      return;
    }
    if (columns.length > 0) {
      return yield* new DatabasePreparationError({ reason: "schema" });
    }
    yield* sql.withTransaction(
      Effect.all(
        [
          sql`CREATE TABLE messages (
            sequence INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
            client TEXT NOT NULL,
            conversation_id TEXT NOT NULL,
            from_server BOOLEAN NOT NULL,
            msg_id TEXT NOT NULL,
            text TEXT NOT NULL,
            reply_to TEXT,
            stored_at BIGINT NOT NULL,
            checked_at BIGINT,
            UNIQUE(client, from_server, msg_id)
          )`,
          sql`CREATE INDEX messages_conversation ON messages(conversation_id, sequence)`,
          sql`CREATE INDEX messages_client ON messages(client, sequence)`,
          sql`CREATE TABLE firewall_checks (
            sequence INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
            checked_at BIGINT NOT NULL,
            record TEXT NOT NULL
          )`,
          sql`CREATE INDEX firewall_checks_time ON firewall_checks(checked_at, sequence)`,
          sql`CREATE TABLE requests (
            client TEXT NOT NULL,
            request_id TEXT NOT NULL,
            conversation_id TEXT NOT NULL,
            digest TEXT NOT NULL,
            msg_id TEXT,
            PRIMARY KEY (client, request_id),
            UNIQUE (client, msg_id)
          )`,
          sql`CREATE TABLE closed_conversations (
            conversation_id TEXT PRIMARY KEY,
            closed_at BIGINT NOT NULL
          )`,
          sql`CREATE TABLE sign_ins (
            conversation_id TEXT PRIMARY KEY,
            client TEXT NOT NULL,
            subject TEXT,
            scopes TEXT,
            sequence INTEGER UNIQUE
          )`,
          sql`CREATE TABLE sign_in_requests (
            conversation_id TEXT NOT NULL,
            sequence INTEGER NOT NULL,
            scopes TEXT NOT NULL,
            requested_at BIGINT NOT NULL,
            PRIMARY KEY (conversation_id, sequence)
          )`,
        ],
        { concurrency: 1, discard: true },
      ),
    );
  },
  Effect.catchTag(
    "SqlError",
    () => new DatabasePreparationError({ reason: "preparation" }),
  ),
);

/** The expected columns, as sorted `table.column` names, taken from the row models. */
function columnsOfTables() {
  return [
    ...Object.keys(MessageRow.fields).map((field) => `messages.${field}`),
    ...Object.keys(CheckRow.fields).map((field) => `firewall_checks.${field}`),
    ...Object.keys(RequestRow.fields).map((field) => `requests.${field}`),
    ...Object.keys(ClosedRow.fields).map(
      (field) => `closed_conversations.${field}`,
    ),
    ...Object.keys(SignInRow.fields).map((field) => `sign_ins.${field}`),
    ...Object.keys(SignInRequestRow.fields).map(
      (field) => `sign_in_requests.${field}`,
    ),
  ]
    .map(Text.camelToSnake)
    .sort(Order.string);
}

/** One conversation as `conversations` lists it, with its account's columns from `sign_ins`. */
const ConversationRow = Schema.Struct({
  conversationId: ConversationId,
  client: AgentName,
  sequence: Schema.Number,
  subject: Schema.NullOr(Schema.String),
  scopes: Schema.NullOr(Schema.String),
});

/**
 * A message as stored. `sequence` is its place: its position in the order
 * messages were stored. `storedAt` is when it was stored, in Unix
 * milliseconds.
 */
export interface StoredMessage extends CheckedMessage {
  readonly sequence: number;
  readonly storedAt: number;
}

/**
 * The key of the advisory lock taken by every transaction that stores a
 * message. The lock makes messages commit in `sequence` order. Without it, a
 * reader could see sequence 8 before sequence 7 commits, move its cursor
 * past 7, and never read it.
 */
const STORE_LOCK = 1;

/**
 * The next place in the order of messages, drawn from the sequence that
 * numbers them, for a change of an account to take its place among them.
 * Take it while holding the store lock, as a message does.
 */
function nextPlace(sql: SqlClient.SqlClient) {
  return sql.literal("nextval(pg_get_serial_sequence('messages', 'sequence'))");
}

/** A client agent's identity, as {@link AgentCard} has it. */
const agentCard = Schema.Struct({
  clientId: ClientId,
  userId: UserId,
  agentId: AgentId,
});

/** One message of the event store with the firewall's result, as `checked` selects it. */
const CheckedSubmissionRow = Schema.Struct({
  position: Schema.BigInt,
  conversationId: externalConversationId,
  timestamp: Schema.NumberFromString,
  message: Schema.Struct({
    id: externalMsgId,
    sender: Schema.Union(Schema.Literal("server"), agentCard),
    fields: Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  }),
  client: agentCard,
  result: Schema.Literal("allowed", "blocked"),
  startsConversation: Schema.Boolean,
});
/**
 * A stored message with its firewall result. `position` is the result's place
 * in the event store, and `client` the conversation's client agent.
 * `timestamp` is when the message was stored, in Unix milliseconds.
 * @useDeclaredType
 */
export type CheckedSubmission = typeof CheckedSubmissionRow.Type;

/**
 * An alert to append. `signature` names the signature that raised it, `msgId`
 * the message at which it did, and `client` the client agent it concerns.
 * `timestamp` is when it is appended, in Unix milliseconds.
 */
export interface Alert {
  readonly conversationId: ConversationId;
  readonly timestamp: number;
  readonly signature: string;
  readonly msgId: MsgId;
  readonly client: AgentCard;
  readonly reason: string;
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
  yield* sql`CREATE TABLE IF NOT EXISTS events (
      position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      conversation_id text NOT NULL,
      occurred_at_ms bigint NOT NULL,
      payload jsonb NOT NULL
    )`;
  yield* sql`CREATE INDEX IF NOT EXISTS events_conversation ON events (conversation_id, position)`;
  yield* sql`CREATE INDEX IF NOT EXISTS events_time ON events (occurred_at_ms)`;
  /** Serialize the first sender lookup and append so two clients cannot claim one conversation. */
  const transaction = <A>(operation: Effect.Effect<A, SqlError.SqlError>) =>
    sql.withTransaction(
      Effect.zipRight(
        sql`SELECT pg_advisory_xact_lock(${STORE_LOCK})`,
        operation,
      ),
    );
  return {
    /** The position of the newest event, or zero when there is none. */
    newest: sql`SELECT COALESCE(MAX(position), 0) AS position FROM events`.pipe(
      Effect.flatMap(
        Schema.decodeUnknown(
          Schema.Tuple(Schema.Struct({ position: Schema.BigInt })),
        ),
      ),
      Effect.catchTag("ParseError", Effect.die),
      Effect.map(([{ position }]) => position),
    ),
    /** Reads the messages whose results come after the position `after`, in append order. */
    checked: (after: bigint, limit: number) =>
      sql`SELECT result.position, result.conversation_id AS "conversationId",
          sent.occurred_at_ms AS timestamp, sent.payload -> 'message' AS message,
          first.payload #> '{message,sender}' AS client,
          result.payload ->> 'type' AS result,
          sent.position = first.position AS "startsConversation"
        FROM events result
        CROSS JOIN LATERAL (
          SELECT position, occurred_at_ms, payload FROM events
          WHERE conversation_id = result.conversation_id AND position < result.position
            AND payload ->> 'type' = 'message'
            AND payload #>> '{message,id}' = result.payload ->> 'msgId'
          ORDER BY position DESC LIMIT 1
        ) sent
        CROSS JOIN LATERAL (
          SELECT position, payload FROM events
          WHERE conversation_id = result.conversation_id AND payload ->> 'type' = 'message'
          ORDER BY position LIMIT 1
        ) first
        WHERE result.position > ${after.toString()}::bigint
          AND result.payload ->> 'type' IN ('allowed', 'blocked')
        ORDER BY result.position LIMIT ${limit}`.pipe(
        Effect.flatMap(
          Schema.decodeUnknown(Schema.Array(CheckedSubmissionRow)),
        ),
        Effect.catchTag("ParseError", Effect.die),
      ),
    /** Appends alerts in the order given. */
    raise: (alerts: readonly Alert[]) =>
      transaction(
        db
          .insert(events)
          .values(
            alerts.map(({ conversationId, timestamp, ...alert }) => ({
              conversationId,
              timestamp,
              payload: { type: "alert", ...alert },
            })),
          )
          .pipe(Effect.asVoid),
      ),
    owner: (conversationId: string) =>
      db
        .select({ sender: eventSender })
        .from(events)
        .where(messagesIn(conversationId))
        .orderBy(events.position)
        .limit(1)
        .pipe(Effect.map(([first]) => first?.sender)),
    append: (batch: ReadonlyArray<typeof events.$inferInsert>) =>
      db
        .insert(events)
        .values([...batch])
        .pipe(Effect.asVoid),
    transaction,
  };
});

/**
 * Connects to the database at `url`, prepares the tables and returns the
 * queries the server uses. The connection closes with the scope.
 * `serverAgent` is the server agent's name, which the rows do not store.
 */
export const openDatabase = Effect.fn("openDatabase")(function* (
  url: Redacted.Redacted,
  serverAgent: AgentName,
) {
  const sql = Context.get(
    yield* Layer.build(
      PgClient.layer({
        url,
        transformQueryNames: Text.camelToSnake,
        transformResultNames: Text.snakeToCamel,
      }),
    ),
    SqlClient.SqlClient,
  );
  yield* prepareTables(sql);
  const messages = yield* Model.makeRepository(MessageRow, {
    tableName: "messages",
    spanPrefix: "messages",
    idColumn: "sequence",
  }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
  const checks = yield* Model.makeRepository(CheckRow, {
    tableName: "firewall_checks",
    spanPrefix: "firewallChecks",
    idColumn: "sequence",
  }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
  const read = (where: Statement.Fragment, limit: number | null) =>
    sql`SELECT * FROM messages WHERE ${where} ORDER BY sequence LIMIT ${limit}`.pipe(
      Effect.flatMap(Schema.decodeUnknown(Schema.Array(MessageRow))),
      Effect.map((rows) => rows.map((row) => storedOf(row, serverAgent))),
      Effect.orDie,
    );
  const save = (record: CheckRecord) =>
    checks.insertVoid({ checkedAt: record.checkedAt, record });
  return {
    ...conversationQueries(sql),
    ...followingQueries(sql),
    ...signInQueries(sql),
    /** Reads a conversation after the place `after`, oldest first. `limit` caps the count; null means no cap. */
    conversation: (
      conversationId: ConversationId,
      after = 0,
      limit: number | null = null,
    ) =>
      read(
        sql`conversation_id = ${conversationId} AND sequence > ${after}`,
        limit,
      ),
    /**
     * Reads the messages sent to `reader` after the place `after`, oldest
     * first. For the server agent that is every client's messages. For a
     * client it is the server agent's messages to that client.
     */
    inbox: (reader: AgentName, after: number, limit: number) =>
      read(
        reader === serverAgent
          ? sql`NOT from_server AND sequence > ${after}`
          : sql`client = ${reader} AND from_server AND sequence > ${after}`,
        limit,
      ),
    /** The place of the newest message or change of an account, or zero if there are none. */
    newest: sql<{
      sequence: number;
    }>`SELECT GREATEST(
        (SELECT COALESCE(MAX(sequence), 0) FROM messages),
        (SELECT COALESCE(MAX(sequence), 0) FROM sign_ins)
      ) AS sequence`.pipe(
      Effect.map(([newest]) => newest?.sequence ?? 0),
      Effect.orDie,
    ),
    record: save,
    /**
     * Stores a message, and its check's record and the request that sent it
     * when there are, in one transaction that holds the store lock. A
     * conversation's first message from a client that can sign in also stores
     * its `signIn`. Returns false, and stores nothing, when the request's
     * client already made a request with its id.
     */
    store: (stored: {
      readonly message: TextMessage;
      readonly storedAt: number;
      readonly record?: CheckRecord;
      readonly request?: Request;
      readonly signIn?: SignIn;
    }) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`SELECT pg_advisory_xact_lock(${STORE_LOCK})`;
            if (stored.signIn !== undefined) {
              const { account } = stored.signIn;
              yield* sql`INSERT INTO sign_ins (conversation_id, client, subject, scopes, sequence)
                VALUES (${stored.message.conversationId}, ${stored.message.author},
                  ${account?.subject ?? null}, ${account?.scopes.join(" ") ?? null},
                  ${account === undefined ? null : nextPlace(sql)})`;
            }
            yield* messages.insertVoid(
              rowOf(
                { ...stored, checkedAt: stored.record?.checkedAt },
                serverAgent,
              ),
            );
            if (stored.record !== undefined) {
              yield* save(stored.record);
            }
            if (stored.request !== undefined) {
              yield* insertRequest(sql, stored.request);
            }
          }),
        )
        .pipe(unlessRequestTaken, Effect.withSpan("saveMessage")),
    /** Reads up to 100 of the newest check records with a time of `since` or later, newest first. */
    records: (since: number) =>
      sql`SELECT * FROM firewall_checks WHERE checked_at >= ${since}
        ORDER BY checked_at DESC, sequence DESC LIMIT 100`.pipe(
        Effect.flatMap(Schema.decodeUnknown(Schema.Array(CheckRow))),
        Effect.map((rows) => rows.map((row) => row.record)),
        Effect.orDie,
        Effect.withSpan("readDecisions"),
      ),
  };
});

/** The queries for a conversation as a whole: its client, and the list of conversations. */
function conversationQueries(sql: SqlClient.SqlClient) {
  return {
    /** The client of a conversation, or none when the conversation has no stored message. */
    clientOf: (conversationId: ConversationId) =>
      sql<{
        client: string;
      }>`SELECT client FROM messages WHERE conversation_id = ${conversationId} LIMIT 1`.pipe(
        Effect.flatMap((rows) =>
          Schema.decodeUnknown(Schema.Array(AgentName))(
            rows.map((row) => row.client),
          ),
        ),
        Effect.map(([client]) => client),
        Effect.orDie,
        Effect.withSpan("clientOf"),
      ),
    /**
     * Lists the conversations that have a stored message, `client`'s or, with
     * no client, every one, oldest first, each with the account its client
     * signed in to, if it has. A conversation's `sequence` is the place of its
     * first message, and the list starts after the place `after`.
     */
    conversations: (after: number, limit: number, client?: AgentName) =>
      sql`SELECT m.conversation_id, m.client, MIN(m.sequence) AS sequence, s.subject, s.scopes
        FROM messages m LEFT JOIN sign_ins s ON s.conversation_id = m.conversation_id
        WHERE ${client === undefined ? sql`TRUE` : sql`m.client = ${client}`}
        GROUP BY m.conversation_id, m.client, s.subject, s.scopes
        HAVING MIN(m.sequence) > ${after} ORDER BY sequence LIMIT ${limit}`.pipe(
        Effect.flatMap(Schema.decodeUnknown(Schema.Array(ConversationRow))),
        Effect.map((rows) =>
          rows.map(({ conversationId, client, sequence, ...signedIn }) => ({
            conversationId,
            client,
            sequence,
            account: accountOf(signedIn),
          })),
        ),
        Effect.orDie,
        Effect.withSpan("conversationsOf"),
      ),
  };
}

/**
 * The queries for a client that follows a conversation and identifies its
 * requests: where a cursor may point, who sent the newest message, its
 * requests and whether the conversation was closed.
 */
function followingQueries(sql: SqlClient.SqlClient) {
  return {
    /** Whether `sequence` is the place of a message in the conversation. */
    isPlaceIn: (conversationId: ConversationId, sequence: number) =>
      sql`SELECT 1 FROM messages WHERE conversation_id = ${conversationId} AND sequence = ${sequence}`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
        Effect.withSpan("isPlaceIn"),
      ),
    /** The id and place of the conversation's newest message and the member that sent it, or none when it has no stored message. */
    latestIn: (conversationId: ConversationId) =>
      sql`SELECT sequence, msg_id, from_server FROM messages WHERE conversation_id = ${conversationId}
        ORDER BY sequence DESC LIMIT 1`.pipe(
        Effect.flatMap(
          Schema.decodeUnknown(
            Schema.Array(
              Schema.Struct({
                sequence: Schema.Number,
                msgId: MsgId,
                fromServer: Schema.Boolean,
              }),
            ),
          ),
        ),
        Effect.map(
          ([latest]) =>
            latest && {
              sequence: latest.sequence,
              msgId: latest.msgId,
              sender: senderOf(latest.fromServer),
            },
        ),
        Effect.orDie,
        Effect.withSpan("latestIn"),
      ),
    /** The request `client` identified by `requestId`, or none. */
    request: (client: AgentName, requestId: string) =>
      sql`SELECT * FROM requests WHERE client = ${client} AND request_id = ${requestId}`.pipe(
        Effect.flatMap(Schema.decodeUnknown(Schema.Array(RequestRow))),
        Effect.map(([request]) => request),
        Effect.orDie,
        Effect.withSpan("readRequest"),
      ),
    /** Stores a request. Returns false, and stores nothing, when its client already made a request with its id. */
    saveRequest: (request: Request) =>
      insertRequest(sql, request).pipe(
        unlessRequestTaken,
        Effect.withSpan("saveRequest"),
      ),
    /** The ids of the requests that sent `client`'s messages `msgIds`, keyed by message id. */
    requestIds: (client: AgentName, msgIds: readonly MsgId[]) =>
      (msgIds.length === 0
        ? Effect.succeed([])
        : sql`SELECT * FROM requests WHERE client = ${client} AND msg_id IN ${sql.in(msgIds)}`
      ).pipe(
        Effect.flatMap(Schema.decodeUnknown(Schema.Array(RequestRow))),
        Effect.map(
          (requests) =>
            new Map(
              requests.flatMap(({ msgId, requestId }) =>
                msgId === null ? [] : [[msgId, requestId] as const],
              ),
            ),
        ),
        Effect.orDie,
        Effect.withSpan("readRequestIds"),
      ),
    /**
     * Records that a conversation was closed at `closedAt`, and the request
     * that closed it when there is one, in one transaction. A conversation
     * closed before keeps its first time. Returns false, and records nothing,
     * when the request's client already made a request with its id.
     */
    close: (closed: {
      readonly conversationId: ConversationId;
      readonly closedAt: number;
      readonly request?: Request;
    }) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO closed_conversations ${sql.insert({
              conversationId: closed.conversationId,
              closedAt: closed.closedAt,
            })} ON CONFLICT DO NOTHING`;
            if (closed.request !== undefined) {
              yield* insertRequest(sql, closed.request);
            }
          }),
        )
        .pipe(unlessRequestTaken, Effect.withSpan("closeConversation")),
    /** When a conversation was closed, in Unix milliseconds, or none while it is open. */
    closedAt: (conversationId: ConversationId) =>
      sql`SELECT * FROM closed_conversations WHERE conversation_id = ${conversationId}`.pipe(
        Effect.flatMap(Schema.decodeUnknown(Schema.Array(ClosedRow))),
        Effect.map(([closed]) => closed?.closedAt),
        Effect.orDie,
        Effect.withSpan("readClosed"),
      ),
  };
}

/**
 * The queries for clients that sign in to an account: which account a
 * conversation uses, and the sign-ins the server agent asked for.
 */
function signInQueries(sql: SqlClient.SqlClient) {
  return {
    /** The sign-in of a conversation's client, or none when its client cannot sign in. */
    signInOf: (conversationId: ConversationId) =>
      sql`SELECT * FROM sign_ins WHERE conversation_id = ${conversationId}`.pipe(
        Effect.flatMap(Schema.decodeUnknown(Schema.Array(SignInRow))),
        Effect.map((rows): SignIn | undefined => {
          const [row] = rows;
          const account = row && accountOf(row);
          return row && (account === undefined ? {} : { account });
        }),
        Effect.orDie,
        Effect.withSpan("readSignIn"),
      ),
    /**
     * Makes `client`'s conversation use `account`, unless it already uses
     * another, and keeps the account's latest scopes. A change takes the next
     * place, in a transaction that holds the store lock. Returns whether it
     * `changed` the conversation's account or scopes, found them `unchanged`,
     * or `refused`, changing nothing, because the conversation uses another
     * account.
     */
    useAccount: (
      conversationId: ConversationId,
      client: AgentName,
      account: Account,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`SELECT pg_advisory_xact_lock(${STORE_LOCK})`;
            const scopes = account.scopes.join(" ");
            const [used] = yield* sql`SELECT * FROM sign_ins
              WHERE conversation_id = ${conversationId}`.pipe(
              Effect.flatMap(Schema.decodeUnknown(Schema.Array(SignInRow))),
            );
            const subject = used === undefined ? null : used.subject;
            if (subject !== null && subject !== account.subject) {
              return "refused";
            }
            if (subject !== null && used?.scopes === scopes) {
              return "unchanged";
            }
            yield* sql`INSERT INTO sign_ins (conversation_id, client, subject, scopes, sequence)
              VALUES (${conversationId}, ${client}, ${account.subject}, ${scopes}, ${nextPlace(sql)})
              ON CONFLICT (conversation_id) DO UPDATE SET subject = EXCLUDED.subject,
                scopes = EXCLUDED.scopes, sequence = EXCLUDED.sequence`;
            return "changed";
          }),
        )
        .pipe(Effect.orDie, Effect.withSpan("useAccount")),
    /** Reads the changes of accounts after the place `after`, oldest first, up to `limit`. */
    signInsAfter: (after: number, limit: number) =>
      sql`SELECT * FROM sign_ins WHERE sequence > ${after} ORDER BY sequence LIMIT ${limit}`.pipe(
        Effect.flatMap(Schema.decodeUnknown(Schema.Array(SignInRow))),
        Effect.map((rows) =>
          rows.flatMap(({ conversationId, client, sequence, ...signedIn }) => {
            const account = accountOf(signedIn);
            return sequence === null || account === undefined
              ? []
              : [
                  {
                    sequence,
                    conversationId,
                    client,
                    account,
                  } satisfies StoredSignIn,
                ];
          }),
        ),
        Effect.orDie,
        Effect.withSpan("readSignIns"),
      ),
    /**
     * Stores the server agent's request that a conversation's client sign
     * in. Returns false, and stores nothing, when it already asked after the
     * same message.
     */
    requestSignIn: (request: typeof SignInRequestRow.Type) =>
      sql`INSERT INTO sign_in_requests ${sql.insert(request)} ON CONFLICT DO NOTHING RETURNING 1`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
        Effect.withSpan("requestSignIn"),
      ),
    /** The sign-ins asked for in a conversation after the messages at the places `from` to `through`, oldest first. */
    signInRequests: (
      conversationId: ConversationId,
      from: number,
      through: number,
    ) =>
      sql`SELECT * FROM sign_in_requests WHERE conversation_id = ${conversationId}
        AND sequence BETWEEN ${from} AND ${through} ORDER BY sequence`.pipe(
        Effect.flatMap(Schema.decodeUnknown(Schema.Array(SignInRequestRow))),
        Effect.map((rows) =>
          rows.map(
            ({ sequence, scopes, requestedAt }): SignInRequest => ({
              sequence,
              scopes: scopes.split(" "),
              requestedAt,
            }),
          ),
        ),
        Effect.orDie,
        Effect.withSpan("readSignInRequests"),
      ),
  };
}

/** The account in a row's `subject` and `scopes` columns, or none when they are null. */
function accountOf({
  subject,
  scopes,
}: {
  readonly subject: string | null;
  readonly scopes: string | null;
}): Account | undefined {
  return subject === null
    ? undefined
    : {
        subject,
        scopes: scopes === null || scopes === "" ? [] : scopes.split(" "),
      };
}

/** Inserts a request's row. */
function insertRequest(sql: SqlClient.SqlClient, request: Request) {
  return sql`INSERT INTO requests ${sql.insert(request)}`;
}

/**
 * Runs statements that may insert a request, succeeding with true, or with
 * false when the request's id was taken, which rolls back their transaction.
 * Any other failure is a defect.
 */
function unlessRequestTaken<R>(
  statements: Effect.Effect<unknown, SqlError.SqlError, R>,
) {
  return statements.pipe(
    Effect.as(true),
    Effect.catchIf(isRequestTaken, () => Effect.succeed(false)),
    Effect.orDie,
  );
}

/** Whether a statement failed because it inserted a request whose id its client had already used. */
function isRequestTaken({ cause }: SqlError.SqlError) {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "constraint" in cause &&
    cause.constraint === "requests_pkey"
  );
}

/** Converts a row to a stored message. The row stores only the client's name, so the author and recipient are rebuilt from `fromServer`. */
function storedOf(row: MessageRow, serverAgent: AgentName): StoredMessage {
  return {
    sequence: row.sequence,
    storedAt: row.storedAt,
    sender: senderOf(row.fromServer),
    message: {
      author: row.fromServer ? serverAgent : row.client,
      recipient: row.fromServer ? row.client : serverAgent,
      conversationId: row.conversationId,
      msgId: row.msgId,
      replyToMsgId: row.replyTo ?? undefined,
      text: row.text,
    },
    checkedAt: row.checkedAt ?? undefined,
  };
}

/** Converts a message to a row. */
function rowOf(
  {
    message,
    storedAt,
    checkedAt,
  }: Omit<CheckedMessage, "sender"> & { readonly storedAt: number },
  serverAgent: AgentName,
): typeof MessageRow.insert.Type {
  const fromServer = message.author === serverAgent;
  return {
    client: fromServer ? message.recipient : message.author,
    conversationId: message.conversationId,
    fromServer,
    msgId: message.msgId,
    text: message.text,
    replyTo: message.replyToMsgId ?? null,
    storedAt,
    checkedAt: checkedAt ?? null,
  };
}

/** The member that wrote a row: the server agent when `fromServer` is true, and the client otherwise. */
function senderOf(fromServer: boolean): Role {
  return fromServer ? "server" : "client";
}
