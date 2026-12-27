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
import { isDeepStrictEqual } from "node:util";
import { expect } from "vitest";
import { openTestDatabase } from "../tests/support/database.js";
import { agent } from "../tests/support/host.js";
import { type BaseEvent, createEventRegistry } from "./events.js";
import {
  createFirewallEvent,
  type FirewallEvent,
  registerFirewallEvents,
} from "./firewall.js";
import { ConversationId, MsgId } from "./messages.js";
import { createEventStore, type Cursor, PAGE_SIZE } from "./storage.js";

const conversationId = fc
  .constantFrom("one", "two")
  .map((id) => ConversationId.make(id));
const clients = [agent("one"), agent("two")];
const event = fc
  .record({
    conversationId,
    client: fc.constantFrom(...clients),
    timestamp: fc.nat(),
    msgId: fc.string({ minLength: 1 }).map((id) => MsgId.make(id)),
    feedback: fc.option(fc.array(fc.string()), { nil: undefined }),
  })
  .map(({ feedback, ...checked }) =>
    createFirewallEvent(
      feedback === undefined
        ? { type: "allowed" }
        : { type: "blocked", feedback },
      checked,
    ),
  );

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
      const store = yield* openStore(sql);
      const saved: FirewallEvent[] = [];
      for (const { events, fails } of appended) {
        const unstorable = { ...last, conversationId: id, timestamp: 1e30 };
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
      const reopened = yield* openStore(sql);
      for (const [filter, expected] of [
        [{}, saved],
        [
          { conversationId: id },
          saved.filter((each) => each.conversationId === id),
        ],
        [
          { client: clients[0] },
          saved.filter((each) => isDeepStrictEqual(each.client, clients[0])),
        ],
      ] as const) {
        const read: BaseEvent[] = [];
        let cursor: Cursor | undefined;
        do {
          const page = yield* reopened.readPage({
            filter: firewallEvents(filter),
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
      const store = yield* openStore(sql);
      const total = appended.flat().length;
      const followToEnd = Effect.gen(function* () {
        let page = yield* store.readPage({ filter: firewallEvents() });
        let entries: BaseEvent[] = page.entries.map(Struct.omit("cursor"));
        while (entries.length < total) {
          page = yield* store.readPage({
            filter: firewallEvents(),
            cursor: page.cursor,
          });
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
    const store = yield* openStore(sql);
    const base = {
      conversationId: ConversationId.make("one"),
      client: agent("one"),
      timestamp: 1,
    };
    const allowed = (id: string) =>
      createFirewallEvent(
        { type: "allowed" },
        { ...base, msgId: MsgId.make(id) },
      );
    const blocked = createFirewallEvent(
      { type: "blocked", feedback: [] },
      { ...base, msgId: MsgId.make("blocked") },
    );

    yield* store.append([blocked, allowed("before")]);
    const filter = { "firewall.allowed": {} };
    const firstTwo = Stream.runCollect(
      Stream.take(store.subscribe({ filter }), 2),
    );
    const subscribed = yield* Effect.fork(firstTwo);
    yield* store.append([blocked, allowed("after")]);

    const received = Chunk.toReadonlyArray(yield* Fiber.join(subscribed));
    expect(received.map((event) => event.msgId)).toEqual(["before", "after"]);
  }));

/** The filter for firewall events with these fields. */
function firewallEvents(fields: Partial<Omit<FirewallEvent, "type">> = {}) {
  return { "firewall.allowed": fields, "firewall.blocked": fields };
}

function openStore(sql: SqlClient.SqlClient) {
  return Effect.gen(function* () {
    const registry = createEventRegistry();
    yield* registerFirewallEvents(registry);
    return yield* createEventStore(registry).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
  });
}
