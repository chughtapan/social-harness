/** @file Checks two-way delivery, waiting reads and subscriptions. */

import { Effect, Fiber, Stream } from "effect";
import { expect, it } from "vitest";
import { callTool, currentCursor, say, send } from "../support/host.js";
import {
  conversationStream,
  PROCESS_TEST_TIMEOUT_MS,
  processTrace,
  received,
  SERVER_AGENT_OWNER,
  sharedServer,
} from "./server-fixture.js";

it(
  "delivers messages in both directions to subscribers and to a waiting read_events",
  processTrace(
    Effect.gen(function* () {
      const sharness = yield* sharedServer();
      yield* sharness.start();
      const server = yield* sharness.signInAs(SERVER_AGENT_OWNER);
      const client = yield* sharness.signInAs("bob");

      const start = yield* currentCursor(server);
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
      expect(yield* received(server, start, 1)).toMatchObject([opening]);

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
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);
