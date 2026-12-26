/** @file What each rule file adds to a server's firewall, as skills/setup/references/configuration.md says, over an event store. */

import { SqlClient } from "@effect/sql";
import { scopedLive as it } from "@effect/vitest";
import { Effect, Either, FastCheck as fc } from "effect";
import { expect } from "vitest";
import { openTestDatabase } from "../tests/support/database.js";
import {
  agent,
  messageFrom,
  readEvents,
  say,
  send,
} from "../tests/support/host.js";
import { inProcessServer } from "../tests/support/in-process-server.js";
import { createEventStore, type EventStore } from "./database.js";
import { firewall, serverRules, textRuleCheck } from "./firewall.js";
import { ConversationId } from "./messages.js";
import { MESSAGE_NORM, parseMessage } from "./norms/index.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const one = agent("one");
const two = agent("two");
const sayType = { norm: "message", type: "say" };
const signatures = new Map([["watched", "{}"]]);

const openStore = Effect.fn(function* () {
  const { sql } = yield* openTestDatabase();
  return yield* createEventStore().pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
  );
});

/** A firewall of the rule files, as a function that stores and checks one message. */
const firewallOf = Effect.fn(function* (
  store: EventStore,
  files: Readonly<Record<string, object>>,
) {
  const texts = new Map(
    Object.entries(files).map(([name, file]) => [name, JSON.stringify(file)]),
  );
  const textRule = yield* textRuleCheck();
  const rules = yield* serverRules(texts, signatures, store, textRule);
  let count = 0;
  return Effect.fn(function* (
    client: typeof one,
    timestamp: number,
    sent: { fields?: Record<string, unknown>; fromServer?: boolean } = {},
  ) {
    const fields = sent.fields ?? say("Hello");
    const sender = sent.fromServer === true ? "server" : client;
    count += 1;
    const event = {
      type: "message" as const,
      conversationId: ConversationId.make(`${client.agentId}-${count}`),
      timestamp,
      message: messageFrom(sender, fields),
    };
    yield* store.append([event]);
    const parsed = Either.getOrThrow(parseMessage([MESSAGE_NORM], event));
    const context = { client, activeInstances: [] };
    return yield* firewall(rules).check(parsed, context);
  });
});

/** An alert of the signature `watched`, as monitoring stores it. */
function alert(timestamp: number, names: object) {
  return {
    type: "alert",
    conversationId: ConversationId.make("alerted"),
    timestamp,
    signature: "watched",
    msgId: "m",
    reason: "",
    ...names,
  };
}

const startupFailure = (files: Readonly<Record<string, object>>) =>
  Effect.gen(function* () {
    return yield* Effect.flip(firewallOf(yield* openStore(), files));
  });

it("runs the rule files in the order of their priorities, then the norm rule and the text rule, and a blocked result names the rule that blocked", () =>
  Effect.gen(function* () {
    const store = yield* openStore();
    yield* store.append([alert(0, { client: one })]);
    const check = yield* firewallOf(store, {
      "10-second": {
        type: "client-alert",
        signature: "watched",
        blockHours: 1,
      },
      "9-first": { type: "client-message-limit", limit: 1, windowMinutes: 1 },
    });
    expect(yield* check(two, 0)).toEqual({ type: "allowed" });
    expect(yield* check(two, 1)).toMatchObject({ rule: "9-first" });
    expect(yield* check(one, 2)).toMatchObject({ rule: "10-second" });
    expect(
      yield* check(two, 2 * MINUTE, {
        fields: { ...say("Hello"), extra: 1 },
      }),
    ).toMatchObject({ type: "blocked", rule: "norm" });
  }));

it("a client-message-limit rule blocks a Client Agent's message once it has allowed `limit` in the window, counts each Client Agent alone, and passes the Server Agent's messages", () =>
  Effect.gen(function* () {
    const check = yield* firewallOf(yield* openStore(), {
      "10-burst": { type: "client-message-limit", limit: 2, windowMinutes: 1 },
    });
    expect(yield* check(one, 0)).toEqual({ type: "allowed" });
    expect(yield* check(one, 1)).toEqual({ type: "allowed" });
    expect(yield* check(one, 2)).toEqual({
      type: "blocked",
      feedback: [expect.any(String)],
      rule: "10-burst",
    });
    expect(yield* check(one, 3, { fromServer: true })).toEqual({
      type: "allowed",
    });
    expect(yield* check(two, 3)).toEqual({ type: "allowed" });
    // The blocked message did not count, so the window ends a minute after the first.
    expect(yield* check(one, MINUTE)).toEqual({ type: "allowed" });
    expect(yield* check(one, MINUTE + 1)).toEqual({ type: "allowed" });
    expect(yield* check(one, MINUTE + 2)).toMatchObject({ type: "blocked" });
  }));

it("a client-alert rule blocks the Client Agent an alert of its signature names, for `blockHours`, and reads an alert stored after the server started", () =>
  Effect.gen(function* () {
    const store = yield* openStore();
    const check = yield* firewallOf(store, {
      "20-watched": {
        type: "client-alert",
        signature: "watched",
        blockHours: 2,
      },
    });
    expect(yield* check(one, 0)).toEqual({ type: "allowed" });
    yield* store.append([
      alert(HOUR, { client: one }),
      { ...alert(HOUR, { client: two }), signature: "another" },
      alert(HOUR, { messageType: sayType }),
    ]);
    expect(yield* check(one, HOUR + 1)).toMatchObject({ rule: "20-watched" });
    expect(yield* check(two, HOUR + 1)).toEqual({ type: "allowed" });
    expect(yield* check(one, 3 * HOUR - 1)).toMatchObject({ type: "blocked" });
    expect(yield* check(one, 3 * HOUR)).toEqual({ type: "allowed" });
  }));

it("a message-type-alert rule blocks the message type an alert of its signature names, for `blockHours`, from a Client Agent whose first message is less than `newClientHours` old", () =>
  Effect.gen(function* () {
    const store = yield* openStore();
    const check = yield* firewallOf(store, {
      "30-swarm": {
        type: "message-type-alert",
        signature: "watched",
        blockHours: 1,
        newClientHours: 4,
      },
    });
    expect(yield* check(one, 0)).toEqual({ type: "allowed" });
    yield* store.append([
      alert(5 * HOUR, { messageType: sayType }),
      alert(5 * HOUR, { client: one, messageType: sayType }),
    ]);
    // `one` sent its first message five hours ago, and `two` sends its first now.
    expect(yield* check(one, 5 * HOUR + 1)).toEqual({ type: "allowed" });
    expect(yield* check(two, 5 * HOUR + 1)).toMatchObject({ rule: "30-swarm" });
    expect(yield* check(two, 6 * HOUR)).toEqual({ type: "allowed" });
  }));

it.prop(
  "a client-message-limit rule never allows more than `limit` of a Client Agent's messages in any window, and blocks a message only when it has allowed `limit` in the window before it",
  [
    fc.integer({ min: 1, max: 4 }),
    fc.integer({ min: 1, max: 5 }),
    fc.array(fc.integer({ min: 0, max: 3 * MINUTE }), {
      minLength: 1,
      maxLength: 30,
    }),
  ],
  ([limit, windowMinutes, gaps]) =>
    Effect.gen(function* () {
      const check = yield* firewallOf(yield* openStore(), {
        "10-burst": { type: "client-message-limit", limit, windowMinutes },
      });
      const allowedAt: number[] = [];
      let now = 0;
      for (const gap of gaps) {
        now += gap;
        const since = now - windowMinutes * MINUTE;
        const inWindow = allowedAt.filter((time) => time > since).length;
        const result = yield* check(one, now);
        expect(result.type).toBe(inWindow < limit ? "allowed" : "blocked");
        if (result.type === "allowed") {
          allowedAt.push(now);
        }
      }
    }),
  { fastCheck: { numRuns: 20 } },
);

it("fails with what to fix for a rule file whose name has no priority, whose text is not a rule, or which names a signature the directory lacks", () =>
  Effect.gen(function* () {
    const limit = { type: "client-message-limit", limit: 1, windowMinutes: 1 };
    expect(yield* startupFailure({ burst: limit })).toMatch(
      /burst\.json is not named <priority>-<name>\.json/u,
    );
    expect(
      yield* startupFailure({ "10-burst": { ...limit, limit: 0 } }),
    ).toMatch(/^The rule 10-burst is invalid/u);
    expect(yield* startupFailure({ "10-burst": { type: "unknown" } })).toMatch(
      /^The rule 10-burst is invalid/u,
    );
    expect(
      yield* startupFailure({
        "10-absent": {
          type: "client-alert",
          signature: "absent",
          blockHours: 1,
        },
      }),
    ).toMatch(/names the signature absent, which the directory lacks/u);
  }));

it("a server with a rule file stores the name of the rule on the blocked event, and tells the Client Agent only the feedback", () =>
  Effect.gen(function* () {
    const limit = { type: "client-message-limit", limit: 1, windowMinutes: 60 };
    const server = yield* inProcessServer({
      rules: new Map([["10-burst", JSON.stringify(limit)]]),
    });
    const client = yield* server.signInAs("bob");
    yield* send(client, { message: say("first") });
    const reply = yield* send(client, { message: say("second") });
    const conversationId: unknown = expect.any(String);
    expect(reply).toEqual({ conversationId });

    const stored = yield* server.store.readPage();
    expect(
      stored.entries.filter(({ type }) => type === "blocked"),
    ).toMatchObject([{ rule: "10-burst", feedback: [expect.any(String)] }]);
    const { events } = yield* readEvents(client, {
      conversationId: reply.conversationId,
    });
    expect(JSON.stringify(events)).not.toContain("10-burst");
    expect(events).toMatchObject([
      { data: { message: { fields: say("second") } } },
      { data: { message: { sender: "server" } } },
    ]);
  }));
