/** @file What the event store promises of appends and reads. */

import { SqlClient } from "@effect/sql";
import { scopedLive as it } from "@effect/vitest";
import {
  Chunk,
  Effect,
  Exit,
  FastCheck as fc,
  Fiber,
  Stream,
  Struct,
} from "effect";
import { expect } from "vitest";
import { openTestDatabase } from "../tests/support/database.js";
import { type BaseEvent, createEventRegistry } from "./events.js";
import { createFirewallEvent, registerFirewallEvents } from "./firewall.js";
import { ConversationId, MsgId } from "./messages.js";
import { createEventStore, type Cursor, PAGE_SIZE } from "./storage.js";

const conversationId = fc
  .constantFrom("one", "two")
  .map((id) => ConversationId.make(id));
const event = fc.record({
  type: fc.constantFrom("message", "another"),
  conversationId,
  timestamp: fc.nat(),
  extra: fc.record({ text: fc.string(), list: fc.array(fc.nat()) }),
});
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
      const open = createEventStore(createEventRegistry()).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      const store = yield* open;
      const saved: BaseEvent[] = [];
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
        let cursor: Cursor | undefined;
        do {
          const page = yield* reopened.readPage({
            filter: { conversationId: filter },
            cursor,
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
      const store = yield* createEventStore(createEventRegistry()).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      const total = appended.flat().length;
      const followToEnd = Effect.gen(function* () {
        let page = yield* store.readPage();
        let entries: BaseEvent[] = page.entries.map(Struct.omit("cursor"));
        while (entries.length < total) {
          page = yield* store.readPage({ cursor: page.cursor });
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

it("streams to a subscriber the events of the types it names, those stored before it subscribed and those stored after", () =>
  Effect.gen(function* () {
    const { sql } = yield* openTestDatabase();
    const registry = createEventRegistry();
    yield* registerFirewallEvents(registry);
    const store = yield* createEventStore(registry).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    const base = { conversationId: ConversationId.make("one"), timestamp: 1 };
    const allowed = (id: string) =>
      createFirewallEvent(
        { type: "allowed" },
        { ...base, msgId: MsgId.make(id) },
      );
    const other = { ...base, type: "another" };

    yield* store.append([other, allowed("before")]);
    const filter = { types: ["allowed"] } as const;
    const firstTwo = Stream.runCollect(
      Stream.take(store.subscribe({ filter }), 2),
    );
    const subscribed = yield* Effect.fork(firstTwo);
    yield* store.append([other, allowed("after")]);

    const received = Chunk.toReadonlyArray(yield* Fiber.join(subscribed));
    expect(received.map((event) => event.msgId)).toEqual(["before", "after"]);
  }));
