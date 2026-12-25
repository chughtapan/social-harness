/** @file What the event store promises of appends and reads. */

import { SqlClient } from "@effect/sql";
import { scopedLive as it } from "@effect/vitest";
import { Effect, Exit, FastCheck as fc, Struct } from "effect";
import { expect } from "vitest";
import { openTestDatabase } from "../tests/support/database.js";
import { agent } from "../tests/support/host.js";
import { createEventStore } from "./database.js";
import { type BaseEvent, PAGE_SIZE } from "./events.js";
import { ConversationId } from "./messages.js";

const conversationId = fc
  .constantFrom("one", "two")
  .map((id) => ConversationId.make(id));
const event = fc.record({
  type: fc.constantFrom("message", "another"),
  conversationId,
  timestamp: fc.nat(),
  extra: fc.record({ text: fc.string(), list: fc.array(fc.nat()) }),
});
/** The message that starts each conversation. The store takes a conversation's Client Agent from it. */
const openings: BaseEvent[] = ["one", "two"].map((id) => ({
  type: "message",
  conversationId: ConversationId.make(id),
  timestamp: 0,
  message: { sender: agent("client") },
}));
/** A batch, and whether it also has an event that cannot be stored. */
const batches = fc.array(
  fc.record({
    events: fc.array(event, { maxLength: 40 }),
    fails: fc.boolean(),
  }),
  { minLength: 1, maxLength: 8 },
);

it.prop(
  "saves each batch whole or not at all, and returns the events of the store or of one conversation in append order, a page at a time",
  [batches, conversationId, event, fc.boolean()],
  ([appended, id, last, fillsPage]) =>
    Effect.gen(function* () {
      const { sql } = yield* openTestDatabase();
      const open = createEventStore().pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      const store = yield* open;
      yield* store.append(openings);
      const saved: BaseEvent[] = [...openings];
      for (const { events, fails } of appended) {
        const unstorable = { type: "x", conversationId: id, timestamp: 1e30 };
        const result = yield* Effect.exit(
          store.append(fails ? [...events, unstorable] : events),
        );
        expect(Exit.isFailure(result)).toBe(fails);
        saved.push(...(fails ? [] : events));
      }
      if (fillsPage) {
        const missing = PAGE_SIZE - (saved.length % PAGE_SIZE);
        const rest = Array.from({ length: missing }, () => last);
        yield* store.append(rest);
        saved.push(...rest);
      }
      const reopened = yield* open;
      for (const [filter, expected] of [
        [undefined, saved],
        [id, saved.filter((each) => each.conversationId === id)],
      ] as const) {
        const read: BaseEvent[] = [];
        let cursor: string | undefined;
        do {
          const page = yield* reopened.readPage({
            conversationId: filter,
            after: cursor,
          });
          read.push(...page.entries.map(Struct.omit("cursor")));
          ({ cursor } = page);
          expect(page.hasMore).toBe(read.length < expected.length);
        } while (read.length < expected.length);
        expect(read).toEqual(expected);
      }
    }),
  { fastCheck: { numRuns: 15 } },
);

it.prop(
  "never moves a reader's cursor past an event that another connection has yet to commit",
  [
    fc.array(fc.array(event, { minLength: 1, maxLength: 5 }), {
      minLength: 6,
      maxLength: 20,
    }),
  ],
  ([appended]) =>
    Effect.gen(function* () {
      const { sql } = yield* openTestDatabase();
      const store = yield* createEventStore().pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      yield* store.append(openings);
      const total = openings.length + appended.flat().length;
      const followToEnd = Effect.gen(function* () {
        let page = yield* store.readPage();
        let entries: BaseEvent[] = page.entries.map(Struct.omit("cursor"));
        while (entries.length < total) {
          page = yield* store.readPage({ after: page.cursor });
          entries = [...entries, ...page.entries.map(Struct.omit("cursor"))];
        }
        return { ...page, entries };
      });
      const [{ entries: read }] = yield* Effect.all(
        [
          followToEnd.pipe(Effect.timeout("20 seconds")),
          Effect.forEach(appended, (batch) => store.append(batch), {
            concurrency: 8,
          }),
        ],
        { concurrency: 2 },
      );
      expect(read).toHaveLength(total);
      expect(read).toEqual(expect.arrayContaining(appended.flat()));
    }),
  { fastCheck: { numRuns: 15 } },
);
