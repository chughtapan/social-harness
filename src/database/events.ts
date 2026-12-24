/** @file The Drizzle mapping for the PostgreSQL event stream. */
import { and, desc, eq, gt, inArray, lte, notExists, sql } from "drizzle-orm";
import {
  alias,
  bigint,
  jsonb,
  pgTable,
  QueryBuilder,
  text,
} from "drizzle-orm/pg-core";

/** The payload contains the rest of each event, including its type. */
export const events = pgTable("events", {
  position: bigint({ mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
  conversationId: text("conversation_id").notNull(),
  timestamp: bigint("occurred_at_ms", { mode: "number" }).notNull(),
  payload: jsonb().$type<{ readonly type: string }>().notNull(),
});

/** Find the committed event for an operation that must run only once. */
export const eventWithKey = (key: string) =>
  sql`${events.payload} ->> 'deduplicationKey' = ${key}`;

/** Restrict an adapter’s private events to one conversation and event type. */
export function eventsOfType(id: string, type: string, after: bigint) {
  return and(
    eventsAfter(after, { conversationId: id }),
    sql`${events.payload} ->> 'type' = ${type}`,
  );
}

/** The first message identifies the client even if the firewall blocked it. */
export const sender = sql<unknown>`${events.payload} -> 'message' -> 'sender'`;

// The first message can precede the cursor, even when it was blocked.
const opening = alias(events, "opening");
const owner = new QueryBuilder()
  .select({ sender: sql<unknown>`${opening.payload} -> 'message' -> 'sender'` })
  .from(opening)
  .where(
    and(
      eq(opening.conversationId, events.conversationId),
      sql`${opening.payload} ->> 'type' = 'message'`,
    ),
  )
  .orderBy(opening.position)
  .limit(1);

/** The primary key places the last committed event first. */
export const newest = desc(events.position);

/** Monitoring alerts and other observations never change the conversation. */
export function conversationAfter(
  conversationId: string,
  cursor: string,
  types: string[],
) {
  return and(
    eventsAfter(BigInt(cursor), { conversationId }),
    inArray(sql`${events.payload} ->> 'type'`, types),
  );
}

/** Read past a cursor, optionally stopping at the last event committed before startup. */
export function eventsAfter(
  position: bigint,
  filter: {
    conversationId?: string;
    through?: bigint;
    client?: string;
    excludeWith?: string;
  },
) {
  const conditions = [gt(events.position, position)];
  if (filter.through !== undefined) {
    conditions.push(lte(events.position, filter.through));
  }
  if (filter.conversationId !== undefined) {
    conditions.push(eq(events.conversationId, filter.conversationId));
  }
  if (filter.client !== undefined) {
    conditions.push(sql`(${owner}) = ${filter.client}::jsonb`);
  }
  if (filter.excludeWith !== undefined) {
    const restricted = alias(events, "restricted");
    conditions.push(
      notExists(
        new QueryBuilder()
          .select({ id: restricted.position })
          .from(restricted)
          .where(
            and(
              eq(restricted.conversationId, events.conversationId),
              sql`${restricted.payload} ->> 'type' = ${filter.excludeWith}`,
            ),
          ),
      ),
    );
  }
  return and(...conditions);
}
