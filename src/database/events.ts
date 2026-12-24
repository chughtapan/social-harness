/** @file The Drizzle mapping for the PostgreSQL event stream. */
import { and, eq, sql } from "drizzle-orm";
import { bigint, jsonb, pgTable, text } from "drizzle-orm/pg-core";

/** The payload contains the rest of each event, including its type. */
export const events = pgTable("events", {
  position: bigint({ mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
  conversationId: text("conversation_id").notNull(),
  timestamp: bigint("occurred_at_ms", { mode: "number" }).notNull(),
  payload: jsonb().$type<{ readonly type: string }>().notNull(),
});

/** The first message identifies the client even if the firewall blocked it. */
export const sender = sql<unknown>`${events.payload} -> 'message' -> 'sender'`;

/** Restricts the lookup to messages in one conversation. */
export const messagesIn = (conversationId: string) =>
  and(
    eq(events.conversationId, conversationId),
    sql`${events.payload} ->> 'type' = 'message'`,
  );
