/** @file The stream orders whole batches, including events the store has never seen. */
import { scopedLive as it } from "@effect/vitest";
import { Deferred, Effect, FastCheck as fc, Fiber } from "effect";
import { expect } from "vitest";
import { openTestDatabase } from "../tests/support/database.js";
import { type EventStore, openEvents } from "./database.js";
import { PAGE_SIZE } from "./events.js";
import { externalConversationId } from "./messages.js";

const one = externalConversationId.make("one");
const two = externalConversationId.make("two");

it("preserves new event types in append order across conversations and restarts", () =>
  Effect.gen(function* () {
    const { url } = yield* openTestDatabase();
    const store: EventStore = yield* openEvents(url);
    const events = [
      {
        type: "custom",
        conversationId: one,
        timestamp: 700,
        extra: { name: "event", size: 2 },
      },
      {
        type: "another",
        conversationId: two,
        timestamp: 300,
        values: [true, false],
      },
    ];
    yield* store.append(events);
    const resumed = yield* openEvents(url);
    const page = yield* resumed.read();
    expect(page.entries).toEqual(events);
    expect(page.hasMore).toBe(false);
    const filtered = yield* resumed.read({ conversationId: one });
    expect(filtered.entries).toEqual(events.slice(0, 1));
    const atEnd = yield* resumed.read({ cursor: page.cursor });
    expect(atEnd).toEqual({ ...page, entries: [] });
    const next = {
      ...events[0],
      type: "late",
      conversationId: one,
      timestamp: 100,
    };
    yield* resumed.append([next]);
    expect(
      (yield* store.read({ conversationId: one, cursor: filtered.cursor }))
        .entries,
    ).toEqual([next]);
  }));

it.prop(
  "replays batches exactly once across a page boundary, regardless of timestamps",
  [
    fc.array(fc.integer({ min: 0, max: 5 }), {
      minLength: PAGE_SIZE + 1,
      maxLength: PAGE_SIZE * 2,
    }),
  ],
  ([timestamps]) =>
    Effect.gen(function* () {
      const { url } = yield* openTestDatabase();
      const store = yield* openEvents(url);
      const events = timestamps.map((timestamp, index) => ({
        type: "sample",
        timestamp,
        conversationId: one,
        index,
      }));
      yield* store.append(events);
      const first = yield* store.read();
      const second = yield* store.read({ cursor: first.cursor });
      expect(first.hasMore).toBe(true);
      expect(second.hasMore).toBe(false);
      expect([...first.entries, ...second.entries]).toEqual(events);
    }),
  { fastCheck: { numRuns: 8 } },
);

it("rolls back a batch when one of its events cannot be stored", () =>
  Effect.gen(function* () {
    const { url } = yield* openTestDatabase();
    const store = yield* openEvents(url);
    const first = { type: "sample", timestamp: 1, conversationId: one };
    yield* store.append([]);
    yield* Effect.flip(store.append([first, { ...first, timestamp: 1e30 }]));
    expect((yield* store.read()).entries).toEqual([]);
    yield* store.append([first]);
    expect((yield* store.read()).entries).toEqual([first]);
  }));

it("rejects invalid cursors before reading from the store", () =>
  Effect.gen(function* () {
    const { url } = yield* openTestDatabase();
    const store = yield* openEvents(url);
    for (const cursor of ["no", "-1", "9223372036854775808"]) {
      expect((yield* Effect.flip(store.read({ cursor })))._tag).toBe(
        "ParseError",
      );
    }
  }));

it("does not advance a reader past a batch waiting to commit on another connection", () =>
  Effect.gen(function* () {
    const { url } = yield* openTestDatabase();
    const first = yield* openEvents(url);
    const second = yield* openEvents(url);
    const waiting = yield* Deferred.make<undefined>();
    const commit = yield* Deferred.make<undefined>();
    const a = { type: "first", conversationId: one, timestamp: 1 };
    const b = { type: "second", conversationId: two, timestamp: 1 };
    const pending = yield* Effect.forkScoped(
      first.withConversation(
        one,
        Effect.gen(function* () {
          yield* first.append([a]);
          yield* Deferred.succeed(waiting, undefined);
          yield* Deferred.await(commit);
        }),
      ),
    );
    yield* Deferred.await(waiting);
    const concurrent = yield* Effect.forkScoped(second.append([b]));
    const before = yield* second.read();
    yield* Deferred.succeed(commit, undefined);
    yield* Fiber.join(pending);
    yield* Fiber.join(concurrent);
    const after = yield* second.read({ cursor: before.cursor });
    expect([...before.entries, ...after.entries]).toEqual([a, b]);
  }));
