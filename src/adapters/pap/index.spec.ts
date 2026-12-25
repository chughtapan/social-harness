/** @file What docs/adapters/pap.md says of messages and norm discovery, as a personal agent and the Server Agent observe it. */

import { scopedLive as it } from "@effect/vitest";
import { Effect, Either, FastCheck as fc, Schema } from "effect";
import { createHash } from "node:crypto";
import { expect } from "vitest";
import {
  callTool,
  messagesOf,
  say,
  send as sendMessage,
} from "../../../tests/support/host.js";
import {
  conversationIdOf,
  inProcessPoppy,
  POPPY_URL,
  text,
} from "../../../tests/support/in-process-poppy.js";
import { compileNorms, messageNorm } from "../../norms/index.js";

const norms = Either.getOrThrow(
  compileNorms([
    ...messageNorm.published.map(({ document }) => document),
    `(norm booking :description "Ask for a day.")
(message ask :sender either
  (field day :type string)
  (field seats :type integer :optional true)
  (effect (start-instance) (end-instance)))`,
  ]),
);

const words = fc.string({ minLength: 1, maxLength: 40 });
const data = fc.record(
  {
    norm: fc.constant("booking"),
    type: fc.constant("ask"),
    day: words,
    seats: fc.nat(),
  },
  { requiredKeys: ["norm", "type", "day"] },
);

it.prop(
  "accepts a message only from an agent and with either text or data, sends text as a say and data unchanged, and returns replies the same way",
  [
    fc.array(
      fc.record(
        {
          author: fc.constantFrom("agent", "agent", "agent", "human"),
          text: words,
          data,
        },
        { requiredKeys: ["author"] },
      ),
      { minLength: 1, maxLength: 8 },
    ),
  ],
  ([messages]) =>
    Effect.gen(function* () {
      const { call, alice } = yield* inProcessPoppy({ norms });
      for (const [index, { author, ...content }] of messages.entries()) {
        const { status, body } = yield* call("POST", "/conversations", {
          body: {
            id: `request-${index}`,
            message: { author: { type: author }, ...content },
          },
        });
        const isMessage =
          author === "agent" &&
          (content.text === undefined) !== (content.data === undefined);
        expect(status).toBe(isMessage ? 201 : 400);
        if (!isMessage) {
          continue;
        }
        const conversationId = conversationIdOf(body);
        const fields = content.data ?? say(content.text ?? "");
        expect(yield* messagesOf(alice, conversationId)).toMatchObject([
          { message: { fields } },
        ]);
        yield* sendMessage(alice, { conversationId, message: fields });
        const path = `/conversations/${conversationId}/events`;
        expect((yield* call("GET", path)).body?.events).toMatchObject([
          { message: { role: "user", ...content } },
          { message: { role: "company", ...content } },
        ]);
      }
    }),
  { fastCheck: { numRuns: 15 } },
);

it.prop(
  "does a repeated request once and gives it the first response, and refuses its ID for another request",
  [
    fc.uniqueArray(fc.stringMatching(/^[A-Za-z0-9_-]{1,20}$/u), {
      minLength: 1,
      maxLength: 4,
    }),
    fc.integer({ min: 2, max: 3 }),
  ],
  ([ids, times]) =>
    Effect.gen(function* () {
      const { call, alice } = yield* inProcessPoppy();
      for (const id of ids) {
        const post = (body: object) => call("POST", "/conversations", { body });
        const [first, ...repeated] = yield* Effect.all(
          Array.from({ length: times }, () =>
            post({ id, message: text("Hello") }),
          ),
          { concurrency: 3 },
        );
        expect(first?.status).toBe(201);
        expect(repeated).toEqual(repeated.map(() => first));
        expect(yield* post({ id, message: text("Goodbye") })).toMatchObject({
          status: 409,
        });
      }
      expect(yield* messagesOf(alice)).toHaveLength(ids.length);
    }),
  { fastCheck: { numRuns: 15 } },
);

it("asks the agent to retry while the database fails, and then does the request", () =>
  Effect.gen(function* () {
    const { call, database } = yield* inProcessPoppy();
    const { sql } = database;
    const post = call("POST", "/conversations", {
      body: { id: "opening", message: text("Hello") },
    });
    yield* sql`ALTER TABLE events RENAME TO unreachable`;
    expect(yield* post).toMatchObject({ status: 503, retryAfter: "5" });
    yield* sql`ALTER TABLE unreachable RENAME TO events`;
    expect(yield* post).toMatchObject({ status: 201 });
  }));

it("ends the events of a conversation that either agent closes, and refuses more messages and other users", () =>
  Effect.gen(function* () {
    const { call, alice } = yield* inProcessPoppy();
    for (const closer of ["client", "server"]) {
      const { body } = yield* call("POST", "/conversations", {
        body: { id: `opening-${closer}`, message: text("Hello") },
      });
      const conversationId = conversationIdOf(body);
      const path = `/conversations/${conversationId}`;
      const stranger = yield* call("GET", `${path}/events`, {
        userId: "user-two",
      });
      expect(stranger.status).toBe(404);
      yield* closer === "client"
        ? call("POST", `${path}/close`, { body: { id: "close" } })
        : callTool(alice, "close_conversation", { conversationId });
      expect((yield* call("GET", `${path}/events`)).body).toMatchObject({
        closed: true,
        events: [{ type: "message" }, { type: "state" }],
      });
      const late = yield* call("POST", `${path}/messages`, {
        body: { id: `late-${closer}`, message: text("Hello?") },
      });
      expect(late.body).toEqual({ error: "conversation_closed" });
    }
  }));

it("lists the norms skill in the tasks response, with the digest of the skill it serves", () =>
  Effect.gen(function* () {
    const { send, endpoint } = yield* inProcessPoppy({ norms });
    const tasks = yield* send(new Request(`${POPPY_URL}/tasks`));
    const {
      skill_index: {
        skills: [entry],
      },
    } = yield* Schema.decodeUnknown(
      Schema.Struct({
        skill_index: Schema.Struct({
          skills: Schema.Tuple(
            Schema.Struct({
              name: Schema.Literal("norms"),
              url: Schema.String,
              digest: Schema.String,
            }),
          ),
        }),
      }),
    )(tasks.body);
    const skill = yield* Effect.tryPromise(() =>
      endpoint.fetch(new Request(entry.url)),
    );
    const served = yield* Effect.tryPromise(() => skill.text());
    const digest = createHash("sha256").update(served).digest("hex");
    expect(entry.digest).toBe(`sha256:${digest}`);
    for (const { document } of norms.published) {
      expect(served).toContain(document.trim());
    }
  }));
