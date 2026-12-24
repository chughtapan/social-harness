/** @file What the event store promises of appends and reads. */

import { scopedLive as it } from "@effect/vitest";
import { Effect, Exit, FastCheck as fc } from "effect";
import { expect } from "vitest";
import { openTestDatabase } from "../tests/support/database.js";
import { openEvents } from "./database.js";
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
      const { url } = yield* openTestDatabase();
      const store = yield* openEvents(url);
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
      const reopened = yield* openEvents(url);
      for (const [filter, expected] of [
        [undefined, saved],
        [id, saved.filter((each) => each.conversationId === id)],
      ] as const) {
        const read: BaseEvent[] = [];
        let cursor: string | undefined;
        do {
          const page = yield* reopened.read({ conversationId: filter, cursor });
          read.push(...page.entries);
          ({ cursor } = page);
          expect(page.entries.length).toBeLessThanOrEqual(PAGE_SIZE);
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
      const { url } = yield* openTestDatabase();
      const reader = yield* openEvents(url);
      const other = yield* openEvents(url);
      const total = appended.flat().length;
      const follow = (
        cursor?: string,
        read: readonly BaseEvent[] = [],
      ): ReturnType<typeof reader.read> =>
        Effect.flatMap(reader.read({ cursor }), (page) => {
          const entries = [...read, ...page.entries];
          return entries.length < total
            ? follow(page.cursor, entries)
            : Effect.succeed({ ...page, entries });
        });
      const [{ entries: read }] = yield* Effect.all(
        [
          follow().pipe(Effect.timeout("20 seconds")),
          Effect.forEach(
            appended,
            (batch, index) => (index % 2 === 0 ? reader : other).append(batch),
            { concurrency: 8 },
          ),
        ],
        { concurrency: 2 },
      );
      expect(read).toHaveLength(total);
      expect(read).toEqual(expect.arrayContaining(appended.flat()));
    }),
  { fastCheck: { numRuns: 15 } },
);
