/** @file One server process delivers between its server agent and a client, in one order for both. */

import { Effect, Fiber, Stream } from "effect";
import { expect, it } from "vitest";
import { callTool, messagesOf, say, send } from "../support/host.js";
import {
  CONVERSATION_EVENT,
  conversationStream,
  processTrace,
  received,
  SERVER_AGENT_OWNER,
  sharedServer,
} from "./server-fixture.js";

/** Each trace starts one server. */
const PROCESS_TEST_TIMEOUT_MS = 120_000;

/** The server agent and one client of a running server. */
const serverAndClient = Effect.gen(function* () {
  const sharnessd = yield* sharedServer();
  yield* sharnessd.start();
  const server = yield* sharnessd.signInAs(SERVER_AGENT_OWNER);
  const client = yield* sharnessd.signInAs("bob");
  return { server, client };
});

const greeting = "hello from the server agent";
const reply = "reply from the server agent";
const opening = "opening from the client";

it(
  "delivers between the server agent and a client in both directions and saves one history for both",
  processTrace(
    Effect.gen(function* () {
      const { server, client } = yield* serverAndClient;

      const { conversationId } = yield* send(client, { message: say(opening) });
      const initial = yield* received(server, 1);
      expect(initial).toMatchObject([
        {
          conversationId,
          message: {
            sender: { clientId: "test-client", userId: "bob", agentId: "bob" },
            fields: say(opening),
          },
        },
      ]);
      yield* send(server, { conversationId, message: say(greeting) });
      const delivered = yield* received(client, 2);
      expect(delivered).toMatchObject([
        ...initial,
        {
          conversationId,
          message: { sender: "server", fields: say(greeting) },
        },
      ]);
      const history = yield* messagesOf(server, conversationId);
      expect(history).toEqual(delivered);
      expect(yield* messagesOf(client, conversationId)).toEqual(history);
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "offers conversation events by poll, push and webhook, and delivers a polling host the entries after its cursor",
  processTrace(
    Effect.gen(function* () {
      const sharnessd = yield* sharedServer();
      yield* sharnessd.start();
      const server = yield* sharnessd.signInAs(SERVER_AGENT_OWNER);
      const client = yield* sharnessd.signInAs("bob");
      const { conversationId } = yield* send(client, { message: say(opening) });
      const listed = yield* Effect.tryPromise(() => client.events.list());
      expect(listed.events).toMatchObject([
        { name: CONVERSATION_EVENT, delivery: ["poll", "push", "webhook"] },
      ]);
      const before = yield* callTool(client, "read_events");
      yield* send(server, { conversationId, message: say(greeting) });
      yield* send(server, { conversationId, message: say(reply) });
      const polled = yield* conversationStream(
        client,
        before.cursor,
        "poll",
      ).pipe(Stream.take(2), Stream.runCollect);
      expect([...polled]).toMatchObject([
        { message: { fields: say(greeting) } },
        { message: { fields: say(reply) } },
      ]);
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "holds a waiting read_events until an entry becomes readable after its cursor, and returns none when the wait ends",
  processTrace(
    Effect.gen(function* () {
      const { server, client } = yield* serverAndClient;
      const receive = (cursor: string, wait: number) =>
        callTool(client, "read_events", { cursor, wait });
      const { conversationId } = yield* send(client, { message: say(opening) });
      const start = yield* callTool(client, "read_events");
      const waiting = yield* Effect.fork(receive(start.cursor, 50));
      yield* send(server, { conversationId, message: say(greeting) });
      const woken = yield* Fiber.join(waiting);
      expect(woken.events).toMatchObject([
        { data: { message: { sender: "server", fields: say(greeting) } } },
      ]);
      expect(yield* receive(woken.cursor, 0.2)).toEqual({
        events: [],
        cursor: woken.cursor,
        hasMore: false,
      });
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

/** How many times the server agent and the client send each other two messages at once. */
const CROSSING_ROUNDS = 8;

it(
  "completes the messages the server agent and a client send each other at once and saves them in one order for both",
  processTrace(
    Effect.gen(function* () {
      const { server, client } = yield* serverAndClient;
      const text = "a crossing message";
      const { conversationId } = yield* send(client, { message: say(opening) });
      const toClient = send(server, { conversationId, message: say(text) });
      const toServer = send(client, { conversationId, message: say(text) });
      for (let round = 0; round < CROSSING_ROUNDS; round += 1) {
        yield* Effect.all([toClient, toServer, toClient, toServer], {
          concurrency: 4,
        });
      }
      const count = 4 * CROSSING_ROUNDS + 1;
      for (const participant of [server, client]) {
        const delivered = yield* received(participant, count);
        expect(new Set(delivered.map(({ message }) => message.id)).size).toBe(
          count,
        );
      }
      const order = (yield* messagesOf(server, conversationId)).map(
        (event) => event.message.id,
      );
      expect(order).toHaveLength(count);
      expect(
        (yield* messagesOf(client, conversationId)).map(
          (event) => event.message.id,
        ),
      ).toEqual(order);
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);
