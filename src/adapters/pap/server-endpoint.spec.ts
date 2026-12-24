/** @file What docs/adapters/pap.md says of `POST /pap/messages`, as a PAP server observes it. */

import { scopedLive as it } from "@effect/vitest";
import { Effect, FastCheck as fc } from "effect";
import { expect } from "vitest";
import { messagesOf } from "../../../tests/support/host.js";
import { inProcessPapServer } from "../../../tests/support/in-process-pap-server.js";

const client = { iss: "app", sub: "user", agent_id: "one" };
const sent = fc.record({
  id: fc.constantFrom("a", "b"),
  sender: fc.constantFrom(client, "server"),
  message: fc.constantFrom(
    { text: "Hello" },
    { text: "Goodbye" },
    { data: { norm: "unpublished", type: "say" } },
  ),
  times: fc.integer({ min: 1, max: 3 }),
});

it.prop(
  "stores each message of a sender once, gives every repeat the first decision, and stores no other message under its ID",
  [fc.array(sent, { minLength: 1, maxLength: 8 })],
  ([messages]) =>
    Effect.gen(function* () {
      const { post, signInAs } = yield* inProcessPapServer();
      const conversationId = "c";
      const opening = { conversationId, id: "opening", sender: client };
      yield* post({ ...opening, message: { text: "Hello" } });
      const first = new Map<string, { message: object; answer: unknown }>();
      for (const { times, ...message } of messages) {
        const answers = yield* Effect.all(
          Array.from({ length: times }, () =>
            post({ conversationId, ...message }),
          ),
          { concurrency: 3 },
        );
        const key = JSON.stringify([message.sender, message.id]);
        const [answer] = answers;
        const earlier = first.get(key) ?? { message: message.message, answer };
        first.set(key, earlier);
        const isSame = earlier.message === message.message;
        expect(answers).toEqual(
          answers.map((): unknown =>
            isSame
              ? earlier.answer
              : { status: 503, answer: { type: "unavailable" } },
          ),
        );
        expect(answer?.status).toBe(isSame ? 200 : 503);
      }
      const allowed = [...first.values()].filter(
        ({ message }) => "text" in message,
      );
      const alice = yield* signInAs("alice");
      expect(yield* messagesOf(alice)).toHaveLength(allowed.length + 1);
    }),
  { fastCheck: { numRuns: 20 } },
);

it("checks a message again when its first check could not be completed", () =>
  Effect.gen(function* () {
    const { post, database } = yield* inProcessPapServer();
    const message = {
      conversationId: "c",
      id: "a",
      sender: client,
      message: { text: "Hello" },
    };
    const { sql } = database;
    yield* sql`ALTER TABLE events RENAME TO unreachable`;
    expect(yield* post(message)).toMatchObject({ status: 503 });
    yield* sql`ALTER TABLE unreachable RENAME TO events`;
    expect(yield* post(message)).toMatchObject({
      status: 200,
      answer: { type: "allowed" },
    });
  }));
