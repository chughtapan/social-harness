/** @file The append-only PostgreSQL stream shared by the dashboard and PAP service. */
import { SqlClient, type SqlError } from "@effect/sql";
import * as PgDrizzle from "@effect/sql-drizzle/Pg";
import * as PgClient from "@effect/sql-pg/PgClient";
import { Clock, Context, Effect, Layer, type Redacted } from "effect";
import { isDeepStrictEqual } from "node:util";
import type { Submission } from "../messages.js";
import { checkMessageNorm } from "../firewall.js";
import { events, messagesIn, sender } from "./table.js";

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
  return {
    owner: (conversationId: string) =>
      db
        .select({ sender })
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
    /** Serialize the first sender lookup and append so two clients cannot claim one conversation. */
    transaction: <A>(operation: Effect.Effect<A, SqlError.SqlError>) =>
      sql.withTransaction(
        Effect.zipRight(sql`SELECT pg_advisory_xact_lock(1)`, operation),
      ),
  };
});

/** Checks a submission for a conversation identified by the calling server. */
export function messageService(
  store: Effect.Effect.Success<ReturnType<typeof openEvents>>,
) {
  return Effect.fn("send")(function* (
    conversationId: string,
    message: Submission,
  ) {
    const { sender, fields, id } = message;
    const owner = yield* store.owner(conversationId);
    if (
      owner === undefined
        ? sender === "server"
        : sender !== "server" && !isDeepStrictEqual(sender, owner)
    ) {
      return { type: "unknown_conversation" } as const;
    }
    const result = checkMessageNorm(fields);
    const timestamp = yield* Clock.currentTimeMillis;
    const sent = { type: "message", message };
    const decision = { ...result, msgId: id };
    yield* store.append(
      [sent, decision].map((payload) => ({
        conversationId,
        timestamp,
        payload,
      })),
    );
    return { ...result, conversationId };
  }, store.transaction);
}
