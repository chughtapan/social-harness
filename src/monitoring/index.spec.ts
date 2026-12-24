/** @file Alerts raised from messages sent through a real event store. */

import { scopedLive as it } from "@effect/vitest";
import { Effect, Schedule } from "effect";
import { expect } from "vitest";
import { openTestDatabase } from "../../tests/support/database.js";
import { openEvents } from "../database.js";
import { PAGE_SIZE } from "../events.js";
import {
  AgentId,
  ClientId,
  externalConversationId,
  externalMsgId,
  UserId,
} from "../messages.js";
import { openConversations } from "../server.js";
import { monitor } from "./index.js";

const open = Effect.gen(function* () {
  const { sql, url } = yield* openTestDatabase();
  const store = yield* openEvents(url);
  return { sql, store, send: openConversations(store) };
});

type Database = Effect.Effect.Success<typeof open>;

const setting = {
  signatures: {
    "busy-client": {
      type: "threshold",
      feature: "client-conversation-load",
      threshold: 3,
    },
  },
} as const;

const client = (userId: string) => ({
  clientId: ClientId.make("app"),
  userId: UserId.make(userId),
  agentId: AgentId.make("agent"),
});

const say = (sender: ReturnType<typeof client> | "server", id: string) => ({
  id: externalMsgId.make(id),
  sender,
  fields: { norm: "message", type: "say", text: "Hello" },
});

/** Starts one conversation for each id, in order. */
const start = Effect.fnUntraced(function* (
  { send }: Database,
  userId: string,
  ids: readonly string[],
) {
  yield* Effect.forEach(
    ids,
    (id) => send(externalConversationId.make(id), say(client(userId), id)),
    {
      concurrency: 1,
      discard: true,
    },
  );
});

const alertsIn = ({ sql }: Database) =>
  sql`SELECT conversation_id AS "conversationId", payload FROM events
    WHERE payload ->> 'type' = 'alert' ORDER BY position`;

/** Waits until the store holds `count` alerts, and returns them. */
const alerts = (database: Database, count: number) =>
  alertsIn(database).pipe(
    Effect.filterOrFail((rows) => rows.length >= count),
    Effect.retry(Schedule.spaced("50 millis")),
    Effect.timeout("10 seconds"),
  );

const alertAbout = (userId: string, conversationId: string) => ({
  conversationId,
  payload: {
    type: "alert",
    signature: "busy-client",
    msgId: conversationId,
    client: client(userId),
    reason: "3 reached the threshold of 3.",
  },
});

const startMonitoring = ({ store }: Database) =>
  Effect.flatMap(store.history, (history) =>
    Effect.forkScoped(monitor(store, history, setting)),
  );

it("alerts once for each client that reaches the threshold", () =>
  Effect.gen(function* () {
    const database = yield* open;
    yield* startMonitoring(database);
    yield* start(database, "quiet", ["q1", "q2"]);
    yield* start(database, "busy", ["b1", "b2", "b3", "b4"]);
    yield* start(database, "other", ["o1", "o2", "o3"]);

    expect(yield* alerts(database, 2)).toEqual([
      alertAbout("busy", "b3"),
      alertAbout("other", "o3"),
    ]);
  }));

it("counts stored conversations without alerting about them", () =>
  Effect.gen(function* () {
    const database = yield* open;
    const past = Array.from(Array(PAGE_SIZE).keys(), (n) => `p${n}`);
    yield* start(database, "past", past);
    yield* start(database, "busy", ["b1", "b2"]);
    yield* startMonitoring(database);
    yield* start(database, "past", ["later"]);
    yield* start(database, "busy", ["b3"]);

    expect(yield* alerts(database, 1)).toEqual([alertAbout("busy", "b3")]);
  }));

it("counts conversations, blocked or not, and not messages", () =>
  Effect.gen(function* () {
    const database = yield* open;
    yield* startMonitoring(database);
    const { send } = database;
    const busy = client("busy");
    const b1 = externalConversationId.make("b1");
    const b2 = externalConversationId.make("b2");
    const b3 = externalConversationId.make("b3");
    yield* send(b1, say(busy, "b1"));
    yield* send(b1, say("server", "reply"));
    yield* send(b1, say(busy, "second"));
    yield* send(b2, { ...say(busy, "b2"), fields: {} });
    yield* send(b3, say(busy, "b3"));

    expect(yield* alerts(database, 1)).toEqual([alertAbout("busy", "b3")]);
  }));
