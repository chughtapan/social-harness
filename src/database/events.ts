/** @file The Drizzle mapping for the PostgreSQL event stream. */
import { and, desc, eq, gt, lte, sql } from "drizzle-orm";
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

/** The primary key places the last committed event first. */
export const newest = desc(events.position);

/** Read past a cursor, optionally stopping at the last event committed before startup. */
export function eventsAfter(
  position: bigint,
  { conversationId, through }: { conversationId?: string; through?: bigint },
) {
  const after = gt(events.position, position);
  const range =
    through === undefined ? after : and(after, lte(events.position, through));
  if (conversationId === undefined) {
    return range;
  }
  return and(range, eq(events.conversationId, conversationId));
}
