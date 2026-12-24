/**
 * @file What a personal agent observes of the Poppy endpoint: a conversation
 * it starts reaches the server agent as a client's, the server agent's
 * replies come back as events, structured fields travel as data under norms, and each
 * request is done once, in the agent's own conversations only.
 */

import { FileSystem } from "@effect/platform";
import { NodeFileSystem } from "@effect/platform-node";
import { scopedLive as it } from "@effect/vitest";
import {
  Deferred,
  Effect,
  Either,
  FastCheck as fc,
  Fiber,
  Ref,
  Schema,
} from "effect";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { answersTo } from "../../../tests/support/decision-provider.js";
import {
  callTool,
  messagesOf,
  say,
  send,
} from "../../../tests/support/host.js";
import {
  conversationIdOf,
  inProcessPoppy,
  text,
} from "../../../tests/support/in-process-poppy.js";
import { newConversationId } from "../../messages.js";
import { compileDefinitions } from "../../norms.js";

/** A message that carries fields in `data`. */
const structured = (type: string, fields: object = {}) => ({
  author: { type: "agent" },
  data: { type, norm: "hold-then-confirm", ...fields },
});

/** The events of a read, as a test compares them. */
const eventsOf = (body: unknown) =>
  Schema.decodeUnknownSync(
    Schema.Struct({
      events: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          type: Schema.String,
          message: Schema.optional(
            Schema.Record({ key: Schema.String, value: Schema.Unknown }),
          ),
        }),
      ),
    }),
  )(body).events;

/** The hold-then-confirm norms of the examples, with a provider that finds every text rule followed. */
const holdThenConfirm = Effect.gen(function* () {
  const filesystem = yield* FileSystem.FileSystem;
  const document = yield* filesystem.readFileString(
    fileURLToPath(
      new URL(
        "../../../examples/meetings/hold-then-confirm.lisp",
        import.meta.url,
      ),
    ),
  );
  return {
    norms: Either.getOrThrow(compileDefinitions([document])),
    provider: { answer: (request) => Effect.succeed(answersTo(request)) },
  } satisfies Parameters<typeof inProcessPoppy>[0];
}).pipe(Effect.provide(NodeFileSystem.layer));

it("delivers an agent's text to the server agent, the server agent's reply back as an event, and the next message as a reply to it", () =>
  Effect.gen(function* () {
    const { call, alice } = yield* inProcessPoppy();
    const started = yield* call("POST", "/conversations", {
      body: { id: "opening", message: text("Hello") },
    });
    expect(started.status).toBe(201);
    const conversationId = conversationIdOf(started.body);
    const [opening] = yield* messagesOf(alice);
    expect(opening).toMatchObject({
      conversationId,
      message: { fields: say("Hello") },
    });

    const first = yield* call("GET", `/conversations/${conversationId}/events`);
    expect(first.body).toMatchObject({
      conversation_id: conversationId,
      has_more: false,
      working: true,
      handoff: "none",
      responder: "agent",
      closed: false,
    });
    const [sent] = eventsOf(first.body);
    expect(sent?.message).toEqual({
      id: "opening",
      role: "user",
      author: { type: "agent" },
      text: "Hello",
    });

    yield* send(alice, {
      conversationId,
      message: say("Hi"),
    });
    const next = yield* call(
      "GET",
      `/conversations/${conversationId}/events?cursor=${sent?.id ?? ""}`,
    );
    expect(next.body).toMatchObject({ working: false });
    expect(eventsOf(next.body).map((event) => event.message)).toEqual([
      {
        id: (yield* messagesOf(alice, conversationId)).at(-1)?.message.id,
        role: "company",
        author: { type: "agent" },
        text: "Hi",
      },
    ]);

    const thanks = yield* call(
      "POST",
      `/conversations/${conversationId}/messages`,
      {
        body: { id: "thanks", message: text("Thanks") },
      },
    );
    expect(thanks).toMatchObject({
      status: 202,
      body: { conversation_id: conversationId },
    });
    expect((yield* messagesOf(alice)).at(-1)).toMatchObject({
      message: { fields: say("Thanks") },
    });
  }));

it("preserves structured message fields between PAP data and MCP tools in both directions", () =>
  Effect.gen(function* () {
    const { call, alice } = yield* inProcessPoppy(yield* holdThenConfirm);
    const started = yield* call("POST", "/conversations", {
      body: {
        id: "request",
        message: structured("request", { topic: "Thesis outline" }),
      },
    });
    const conversationId = conversationIdOf(started.body);
    const [request] = yield* messagesOf(alice);
    expect(request?.message.fields).toEqual(
      structured("request", { topic: "Thesis outline" }).data,
    );
    yield* send(alice, {
      conversationId,
      message: structured("propose", {
        options: ["2030-06-03T15:00:00Z", "2030-06-04T15:00:00Z"],
        length: "PT30M",
      }).data,
    });
    const read = yield* call("GET", `/conversations/${conversationId}/events`);
    expect(
      eventsOf(read.body).map((event) => [
        event.message?.role,
        event.message?.data,
      ]),
    ).toEqual([
      ["user", structured("request", { topic: "Thesis outline" }).data],
      [
        "company",
        structured("propose", {
          options: ["2030-06-03T15:00:00Z", "2030-06-04T15:00:00Z"],
          length: "PT30M",
        }).data,
      ],
    ]);

    const accepted = yield* call(
      "POST",
      `/conversations/${conversationId}/messages`,
      {
        body: {
          id: "accept",
          message: structured("accept-proposal", {
            available: ["2030-06-04T15:00:00Z"],
          }),
        },
      },
    );
    expect(accepted.status).toBe(202);
  }).pipe(Effect.provide(NodeFileSystem.layer)));

it("rejects ambiguous, missing or non-agent PAP messages before sending them", () =>
  Effect.gen(function* () {
    const withNorms = yield* inProcessPoppy(yield* holdThenConfirm);
    const withoutNorms = yield* inProcessPoppy();
    for (const [poppy, message] of [
      [withNorms, { ...text("Can we meet?"), data: { request: "meeting" } }],
      [withNorms, { author: { type: "human" }, data: { request: "meeting" } }],
      [
        withoutNorms,
        { ...structured("request", { topic: "Thesis" }), text: "Thesis" },
      ],
      [
        withoutNorms,
        { author: { type: "agent" }, context: { locale: "en-US" } },
      ],
    ] as const) {
      const refused = yield* poppy.call("POST", "/conversations", {
        body: { id: "refused", message },
      });
      expect(refused.status).toBe(400);
      expect(refused.body?.error).toBe("invalid_request");
      expect(refused.body?.error_description).toBeTypeOf("string");
    }
    expect(yield* messagesOf(withNorms.alice)).toEqual([]);
  }).pipe(Effect.provide(NodeFileSystem.layer)));

it("answers a message out of turn with the firewall's feedback, and a message its check could not judge with a time to try again", () =>
  Effect.gen(function* () {
    const turns = yield* inProcessPoppy(yield* holdThenConfirm);
    const outOfTurn = yield* turns.call("POST", "/conversations", {
      body: {
        id: "agree",
        message: structured("confirm", { slot: "2030-06-04T15:00:00Z" }),
      },
    });
    expect(outOfTurn.status).toBe(201);
    const read = yield* turns.call(
      "GET",
      `/conversations/${conversationIdOf(outOfTurn.body)}/events`,
    );
    const feedback = eventsOf(read.body).map((event) => event.message);
    expect(feedback).toMatchObject([
      {
        role: "user",
        data: structured("confirm", { slot: "2030-06-04T15:00:00Z" }).data,
      },
      { role: "company" },
    ]);
    expect(feedback[1]?.text).toBeTypeOf("string");

    const { norms } = yield* holdThenConfirm;
    const unjudged = yield* inProcessPoppy({
      norms,
      provider: { answer: () => Effect.succeed({ answers: {} }) },
    });
    const unavailable = yield* unjudged.call("POST", "/conversations", {
      body: {
        id: "request",
        message: structured("request", { topic: "Thesis" }),
      },
    });
    expect(unavailable).toMatchObject({
      status: 503,
      retryAfter: "5",
      body: { error: "org.social-harness/unavailable" },
    });
  }).pipe(Effect.provide(NodeFileSystem.layer)));

it("does each request once: a retry gets the first response and sends nothing more, and the same id with another body is a conflict", () =>
  Effect.gen(function* () {
    const { call, alice } = yield* inProcessPoppy();
    const start = { id: "opening", message: text("Hello") };
    const first = yield* call("POST", "/conversations", { body: start });
    const retried = yield* call("POST", "/conversations", { body: start });
    expect(retried).toEqual(first);
    const conversationId = conversationIdOf(first.body);
    const again = { id: "again", message: text("Again") };
    const path = `/conversations/${conversationId}/messages`;
    expect(yield* call("POST", path, { body: again })).toEqual(
      yield* call("POST", path, { body: again }),
    );
    expect(
      (yield* messagesOf(alice)).map(({ message }) => message.fields.text),
    ).toEqual(["Hello", "Again"]);
    for (const [conflictPath, body] of [
      ["/conversations", { ...start, message: text("Goodbye") }],
      [path, start],
    ] as const) {
      const conflict = yield* call("POST", conflictPath, { body });
      expect(conflict).toMatchObject({
        status: 409,
        body: { error: "request_id_conflict" },
      });
    }
  }));

it("does every request once, whatever id and message the agent gives it", () =>
  Effect.gen(function* () {
    const { call, alice } = yield* inProcessPoppy();
    let runs = 0;
    const holds = fc.asyncProperty(
      fc.stringMatching(/^[A-Za-z0-9_-]{1,40}$/u),
      fc.string({ maxLength: 60 }),
      (id, words) =>
        Effect.gen(function* () {
          runs += 1;
          const body = { id: `${runs}-${id}`, message: text(words) };
          const first = yield* call("POST", "/conversations", { body });
          expect(first.status).toBe(201);
          expect(yield* call("POST", "/conversations", { body })).toEqual(
            first,
          );
        }).pipe(Effect.runPromise),
    );
    yield* Effect.tryPromise(() => fc.assert(holds, { numRuns: 20 }));
    expect(yield* messagesOf(alice)).toHaveLength(runs);
  }));

/** A question, then once more detail, each judged by the provider, then the server's answer. */
const asking = Either.getOrThrow(
  compileDefinitions([
    `(norm ask)
(message question :sender client
  (field words :type string :description "A question.")
  (effect (start-instance) (set asked)))
(message detail :sender client
  (field words :type string :description "More about the question.")
  (precondition asked)
  (effect (clear asked) (set detailed)))
(message answer :sender server
  (precondition detailed)
  (effect (end-instance)))
`,
  ]),
);

it("answers a retry sent while the first request is still being checked with the first response, and sends nothing twice", () =>
  Effect.gen(function* () {
    const gate = yield* Ref.make(yield* Deferred.make<undefined>());
    const opened = Effect.flatMap(Ref.get(gate), (held) =>
      Deferred.succeed(held, undefined),
    );
    const { call, alice } = yield* inProcessPoppy({
      norms: asking,
      provider: {
        answer: (request) =>
          Effect.flatMap(Ref.get(gate), (held) =>
            Effect.as(Deferred.await(held), answersTo(request)),
          ),
      },
    });
    /** Sends the same request twice at once while the provider holds its check, then lets the check finish. */
    const twice = (path: string, body: object) =>
      Effect.gen(function* () {
        const calls = yield* Effect.all(
          [0, 1].map(() => Effect.fork(call("POST", path, { body }))),
        );
        yield* Effect.sleep("200 millis");
        yield* opened;
        return yield* Fiber.joinAll(calls);
      });
    const said = (type: string, words: string) => ({
      author: { type: "agent" },
      data: { type, norm: "ask", words },
    });

    const [first, retried] = yield* twice("/conversations", {
      id: "question",
      message: said("question", "When is the salon open?"),
    });
    expect(first?.status).toBe(201);
    expect(retried).toEqual(first);
    yield* Ref.set(gate, yield* Deferred.make<undefined>());
    const [sent, resent] = yield* twice(
      `/conversations/${conversationIdOf(first?.body)}/messages`,
      { id: "detail", message: said("detail", "On Saturdays.") },
    );
    expect(sent?.status).toBe(202);
    expect(resent).toEqual(sent);
    expect(yield* messagesOf(alice)).toHaveLength(2);
  }));

it("refuses a request whose read after it names a bad cursor before it does anything", () =>
  Effect.gen(function* () {
    const { call, alice } = yield* inProcessPoppy();
    const started = yield* call("POST", "/conversations", {
      body: { id: "opening", message: text("Hello") },
    });
    const conversationId = conversationIdOf(started.body);
    for (const [path, id] of [
      [
        `/conversations/${conversationId}/messages?wait=1&cursor=999999`,
        "late",
      ],
      ["/conversations?wait=1&cursor=5", "another"],
    ] as const) {
      expect(
        (yield* call("POST", path, { body: { id, message: text("Hi") } })).body,
      ).toEqual({ error: "invalid_cursor" });
    }
    expect(yield* messagesOf(alice)).toHaveLength(1);
  }));

it("accepts a request that carries the company's default access token", () =>
  Effect.gen(function* () {
    const { call } = yield* inProcessPoppy();
    const started = yield* call("POST", "/conversations", {
      body: { id: "opening", message: text("Hello") },
      signing: { accessToken: "the-company-default-token" },
    });
    expect(started.status).toBe(201);
    expect(
      yield* call(
        "GET",
        `/conversations/${conversationIdOf(started.body)}/events`,
      ),
    ).toMatchObject({ status: 200 });
  }));

it("answers conversation_not_found alike for another user's conversation, an unknown one and an id that names none", () =>
  Effect.gen(function* () {
    const { call } = yield* inProcessPoppy();
    const started = yield* call("POST", "/conversations", {
      body: { id: "opening", message: text("Hello") },
    });
    const conversationId = conversationIdOf(started.body);
    for (const [path, userId] of [
      [`/conversations/${conversationId}/events`, "user-two"],
      [`/conversations/${yield* newConversationId}/events`, "user-one"],
      ["/conversations/not-an-id/events", "user-one"],
    ] as const) {
      expect(yield* call("GET", path, { userId })).toEqual({
        status: 404,
        retryAfter: null,
        body: { error: "conversation_not_found" },
      });
    }
    const posted = yield* call(
      "POST",
      `/conversations/${conversationId}/messages`,
      {
        userId: "user-two",
        body: { id: "intrusion", message: text("Mine now") },
      },
    );
    expect(posted.status).toBe(404);
  }));

it("closes a conversation: its read ends with a state event, nothing more can be sent in it, and closing it again changes nothing", () =>
  Effect.gen(function* () {
    const { call, alice } = yield* inProcessPoppy();
    const started = yield* call("POST", "/conversations", {
      body: { id: "opening", message: text("Hello") },
    });
    const conversationId = conversationIdOf(started.body);
    const at = `/conversations/${conversationId}`;
    for (const id of ["close", "close-again"]) {
      expect(
        (yield* call("POST", `${at}/close`, { body: { id } })).status,
      ).toBe(202);
    }
    const read = yield* call("GET", `${at}/events`);
    const events = eventsOf(read.body);
    expect(read.body).toMatchObject({ closed: true, working: false });
    expect(events.map((event) => event.type)).toEqual(["message", "state"]);
    const past = yield* call(
      "GET",
      `${at}/events?cursor=${events.at(-1)?.id ?? ""}`,
    );
    expect(eventsOf(past.body)).toEqual([]);
    for (const [path, body] of [
      [`${at}/messages`, { id: "late", message: text("Still there?") }],
      [`${at}/handoff`, { id: "handoff" }],
    ] as const) {
      expect((yield* call("POST", path, { body })).body).toEqual({
        error: "conversation_closed",
      });
    }
    expect(
      (yield* send(alice, { conversationId, message: say("Late reply") }).pipe(
        Effect.flip,
      )).reason,
    ).toBe("closed");
  }));

it("takes a handoff request and its cancel, which change neither the state nor the events", () =>
  Effect.gen(function* () {
    const { call } = yield* inProcessPoppy();
    const started = yield* call("POST", "/conversations", {
      body: { id: "opening", message: text("Hello") },
    });
    const at = `/conversations/${conversationIdOf(started.body)}`;
    for (const [path, id] of [
      [`${at}/handoff`, "handoff"],
      [`${at}/handoff/cancel`, "cancel"],
    ] as const) {
      expect((yield* call("POST", path, { body: { id } })).status).toBe(202);
    }
    const read = yield* call("GET", `${at}/events`);
    expect(read.body).toMatchObject({ handoff: "none", responder: "agent" });
    expect(eventsOf(read.body)).toHaveLength(1);
  }));

it("holds a read with wait until the server agent replies, and answers a message posted with wait as such a read", () =>
  Effect.gen(function* () {
    const { call, alice } = yield* inProcessPoppy();
    const started = yield* call("POST", "/conversations?wait=1", {
      body: { id: "opening", message: text("Hello") },
    });
    expect(started.status).toBe(201);
    const [sent] = eventsOf(started.body);
    const conversationId = conversationIdOf(started.body);
    const waiting = yield* Effect.fork(
      call(
        "GET",
        `/conversations/${conversationId}/events?wait=30&cursor=${sent?.id ?? ""}`,
      ),
    );
    yield* Effect.sleep("200 millis");
    yield* send(alice, { conversationId, message: say("Hi") });
    const woken = yield* Fiber.join(waiting);
    expect(eventsOf(woken.body).map((event) => event.message?.id)).toEqual([
      (yield* messagesOf(alice, conversationId)).at(-1)?.message.id,
    ]);
    expect(woken.body).toMatchObject({ working: false });
  }));

it("answers a message posted with wait with the server agent's reply in the same response", () =>
  Effect.gen(function* () {
    const { call, alice } = yield* inProcessPoppy();
    const started = yield* call("POST", "/conversations", {
      body: { id: "opening", message: text("Hello") },
    });
    const conversationId = conversationIdOf(started.body);
    yield* send(alice, {
      conversationId,
      message: say("Hi"),
    });
    const read = yield* call("GET", `/conversations/${conversationId}/events`);
    const cursor = String(read.body?.cursor);
    const posting = yield* Effect.fork(
      call(
        "POST",
        `/conversations/${conversationId}/messages?wait=30&cursor=${cursor}`,
        { body: { id: "question", message: text("When are you open?") } },
      ),
    );
    const { events } = yield* callTool(alice, "read_events", {
      conversationId,
      cursor,
      wait: 25,
    });
    if (events.length === 0) {
      return yield* Effect.fail("Timed out waiting for the question.");
    }
    yield* send(alice, {
      conversationId,
      message: say("From nine"),
    });
    const posted = yield* Fiber.join(posting);
    expect(posted.status).toBe(202);
    expect(eventsOf(posted.body).map((event) => event.message?.id)).toEqual([
      "question",
      (yield* messagesOf(alice, conversationId)).at(-1)?.message.id,
    ]);
    expect(posted.body).toMatchObject({ working: false });
  }));

it("refuses a cursor that is not a place in the conversation, and a Direct Conversation, which the endpoint does not offer, after checking its parent as Poppy does", () =>
  Effect.gen(function* () {
    const { call } = yield* inProcessPoppy();
    const started = yield* call("POST", "/conversations", {
      body: { id: "opening", message: text("Hello") },
    });
    const conversationId = conversationIdOf(started.body);
    for (const cursor of ["999999", "99999999999", "evt_1"]) {
      expect(
        (yield* call(
          "GET",
          `/conversations/${conversationId}/events?cursor=${cursor}`,
        )).body,
      ).toEqual({ error: "invalid_cursor" });
    }
    const direct = (parent: string) =>
      call("POST", "/conversations", {
        body: {
          id: `direct-${parent.length}`,
          parent_conversation_id: parent,
          message: { author: { type: "human" }, text: "Hi, it's me" },
        },
      });
    expect((yield* direct(conversationId)).body).toMatchObject({
      error: "invalid_request",
    });
    expect((yield* direct("cnv_unknown")).body).toEqual({
      error: "conversation_not_found",
    });
    yield* call("POST", `/conversations/${conversationId}/close`, {
      body: { id: "close" },
    });
    expect((yield* direct(conversationId)).body).toEqual({
      error: "conversation_closed",
    });
  }));

it("shows a conversation the server agent closed over MCP as closed", () =>
  Effect.gen(function* () {
    const { call, alice } = yield* inProcessPoppy();
    const started = yield* call("POST", "/conversations", {
      body: { id: "opening", message: text("Hello") },
    });
    const conversationId = conversationIdOf(started.body);
    yield* callTool(alice, "close_conversation", { conversationId });
    const read = yield* call("GET", `/conversations/${conversationId}/events`);
    expect(read.body).toMatchObject({ closed: true });
  }));
