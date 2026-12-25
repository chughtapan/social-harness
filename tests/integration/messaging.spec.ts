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

it(
  "delivers messages in both directions to subscribers and to a waiting read_events, with one history for both agents",
  processTrace(
    Effect.gen(function* () {
      const sharnessd = yield* sharedServer();
      yield* sharnessd.start();
      const server = yield* sharnessd.signInAs(SERVER_AGENT_OWNER);
      const client = yield* sharnessd.signInAs("bob");
      const listed = yield* Effect.tryPromise(() => client.events.list());
      expect(listed.events).toMatchObject([
        { name: CONVERSATION_EVENT, delivery: ["poll", "push", "webhook"] },
      ]);

      const { conversationId } = yield* send(client, {
        message: say("from the client"),
      });
      const opening = {
        conversationId,
        message: {
          sender: { clientId: "test-client", userId: "bob", agentId: "bob" },
          fields: say("from the client"),
        },
      };
      expect(yield* received(server, 1)).toMatchObject([opening]);

      const { cursor } = yield* callTool(client, "read_events");
      const waiting = yield* Effect.fork(
        callTool(client, "read_events", { cursor, wait: 50 }),
      );
      yield* send(server, { conversationId, message: say("from the server") });
      const reply = {
        conversationId,
        message: { sender: "server", fields: say("from the server") },
      };
      const woken = yield* Fiber.join(waiting);
      expect(woken.events).toMatchObject([{ data: reply }]);
      expect(
        yield* callTool(client, "read_events", {
          cursor: woken.cursor,
          wait: 0.2,
        }),
      ).toEqual({ events: [], cursor: woken.cursor, hasMore: false });

      for (const delivery of ["poll", "push"] as const) {
        const delivered = yield* conversationStream(
          client,
          cursor,
          delivery,
        ).pipe(Stream.take(1), Stream.runCollect);
        expect([...delivered]).toMatchObject([reply]);
      }
      const history = yield* messagesOf(server, conversationId);
      expect(history).toMatchObject([opening, reply]);
      expect(yield* messagesOf(client, conversationId)).toEqual(history);
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);
