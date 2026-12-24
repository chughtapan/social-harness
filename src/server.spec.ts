/** @file Conversation operations as observed through the two agents' MCP connections. */

import { FileSystem } from "@effect/platform";
import { NodeFileSystem } from "@effect/platform-node";
import { scopedLive as it } from "@effect/vitest";
import {
  Array as Arr,
  Deferred,
  Effect,
  Either,
  FastCheck as fc,
  Fiber,
  Schema,
} from "effect";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import type { DecisionRequest } from "./decision-provider.js";
import type { FirewallRule } from "./firewall.js";
import { openTestDatabase } from "../tests/support/database.js";
import {
  type Answering,
  answersTo,
} from "../tests/support/decision-provider.js";
import {
  callTool,
  messagesOf,
  readMessages,
  say,
  send,
  type SignedIn,
} from "../tests/support/host.js";
import { inProcessServer } from "../tests/support/in-process-server.js";
import { openEvents } from "./database.js";
import { newConversationId } from "./messages.js";
import { compileDefinitions } from "./norms.js";

/** The text of the message a provider is asked to judge. */
const candidateText = (request: DecisionRequest) =>
  Schema.decodeUnknownSync(
    Schema.parseJson(
      Schema.Struct({ candidate: Schema.Struct({ words: Schema.String }) }),
    ),
  )(request.state).candidate.words;

/** A firewall that allows every message a client sends and decides each of the server agent's with `decide`. */
const decidingServerMessages = (
  decide: () => ReturnType<FirewallRule["check"]>,
): FirewallRule => ({
  check: ({ sender }) =>
    sender === "server" ? decide() : Effect.succeed({ type: "allowed" }),
});

/** A server with its server agent Alice and her client Bob signed in. */
const aliceAndBob = (options?: Parameters<typeof inProcessServer>[0]) =>
  Effect.gen(function* () {
    const server = yield* inProcessServer(options);
    const alice = yield* server.signInAs("alice");
    const bob = yield* server.signInAs("bob");
    return { server, alice, bob };
  });

const toolsForAgents = new Set([
  "read_skill",
  "send_message",
  "read_events",
  "close_conversation",
]);

it("gives the server agent the conversation tools and the norms skill", () =>
  Effect.gen(function* () {
    const { alice } = yield* aliceAndBob();
    const { tools } = yield* Effect.tryPromise(() => alice.mcp.listTools());
    expect(new Set(tools.map((tool) => tool.name))).toEqual(toolsForAgents);
    const reply = yield* Effect.tryPromise(() =>
      alice.mcp.callTool({
        name: "read_skill",
        arguments: { uri: "skill://norms/SKILL.md" },
      }),
    );
    expect(
      Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }))(
        reply.structuredContent,
      ).text,
    ).toContain("(norm message");
    expect(reply.content).toEqual([
      { type: "text", text: JSON.stringify(reply.structuredContent) },
    ]);
  }));

it("lets a client start a conversation by leaving out the conversation ID", () =>
  Effect.gen(function* () {
    const { bob } = yield* aliceAndBob();
    const { tools } = yield* Effect.tryPromise(() => bob.mcp.listTools());
    expect(new Set(tools.map((tool) => tool.name))).toEqual(toolsForAgents);
    expect(
      Object.keys(
        tools.find((tool) => tool.name === "send_message")?.inputSchema
          .properties ?? {},
      ),
    ).toEqual(["conversationId", "message"]);
    const { conversationId } = yield* send(bob, { message: say("hello") });
    const again = yield* send(bob, { conversationId, message: say("again") });
    const other = yield* send(bob, { message: say("elsewhere") });
    expect(again.conversationId).toBe(conversationId);
    expect(other.conversationId).not.toBe(conversationId);
    expect(yield* messagesOf(bob, conversationId)).toMatchObject(
      ["hello", "again"].map((words) => ({
        conversationId,
        message: { sender: { agentId: "bob" }, fields: say(words) },
      })),
    );
    expect(
      (yield* messagesOf(bob)).map((event) => event.conversationId),
    ).toEqual([conversationId, conversationId, other.conversationId]);
  }));

it("refuses a call with a wrong or an unknown argument without running the tool", () =>
  Effect.gen(function* () {
    const server = yield* inProcessServer();
    const alice = yield* server.signInAs("alice");
    const conversationId = yield* newConversationId;
    for (const wrong of [{ message: 1 }, { extra_field: "x" }]) {
      const failure = yield* callTool(alice, "send_message", {
        conversationId,
        message: say("hello"),
        ...wrong,
      }).pipe(Effect.flip);
      expect(failure.message).toContain(Object.keys(wrong)[0]);
    }
  }));

it("answers a failed call with the failure's message and its fields", () =>
  Effect.gen(function* () {
    const feedback = [
      "Send a greeting first.",
      "Say only what the greeting needs.",
    ];
    const pending = [...feedback];
    const { server, alice, bob } = yield* aliceAndBob({
      firewall: decidingServerMessages(() =>
        Effect.map(Effect.fromNullable(pending.shift()), (text) => ({
          type: "blocked" as const,
          feedback: [text],
        })).pipe(Effect.orDie),
      ),
    });
    const carol = yield* server.signInAs("carol");
    const { conversationId } = yield* send(bob, { message: say("hi") });
    for (const message of feedback) {
      expect(
        yield* Effect.flip(
          send(alice, { conversationId, message: say("hello") }),
        ),
      ).toEqual({
        reason: "blocked",
        feedback: [message],
        message,
      });
    }
    const stranger = yield* newConversationId;
    for (const [agent, named] of [
      [alice, stranger],
      [carol, stranger],
      [carol, conversationId],
    ] as const) {
      expect(
        yield* Effect.flip(
          send(agent, { conversationId: named, message: say("hi") }),
        ),
      ).toEqual({
        reason: "unknown_conversation",
        message: "Unknown conversation. Check the conversation ID.",
      });
      expect(yield* messagesOf(agent, named)).toEqual([]);
    }
  }));

it("answers a call that dies without the defect's text", () =>
  Effect.gen(function* () {
    const server = yield* inProcessServer({
      firewall: decidingServerMessages(() =>
        Effect.dieMessage("PRIVATE relation does not exist"),
      ),
    });
    const alice = yield* server.signInAs("alice");
    const bob = yield* server.signInAs("bob");
    const { conversationId } = yield* send(bob, { message: say("hi") });
    const died = yield* send(alice, {
      conversationId,
      message: say("hello"),
    }).pipe(Effect.flip);
    expect(Object.keys(died)).toEqual(["message"]);
    expect(died.message).not.toContain("PRIVATE");
    yield* server.sql`DROP TABLE events`;
    const failure = yield* callTool(alice, "read_events").pipe(Effect.flip);
    expect(failure).toHaveProperty("message");
    expect(failure.message).not.toContain("relation");
  }));

it("interrupts only the aborted call, whose conversation the next send then uses", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<undefined>();
    const interrupted = yield* Deferred.make<undefined>();
    let first = true;
    const server = yield* inProcessServer({
      firewall: decidingServerMessages(() =>
        Effect.suspend(() => {
          if (!first) {
            return Effect.succeed({ type: "allowed" as const });
          }
          first = false;
          return Deferred.succeed(entered, undefined).pipe(
            Effect.zipRight(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          );
        }),
      ),
    });
    const alice = yield* server.signInAs("alice");
    const bob = yield* server.signInAs("bob");
    const { conversationId } = yield* send(bob, { message: say("hi") });
    const hello = { conversationId, message: say("hello") };

    const waiting = yield* Effect.fork(send(alice, hello));
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(waiting);
    yield* Deferred.await(interrupted);

    expect(yield* send(alice, hello)).toEqual({ conversationId });
  }));

/** A norm of one message type that either member sends, whose described field gives it the one text rule here. */
const chat = Either.getOrThrow(
  compileDefinitions([
    `(norm chat)
(message say :sender either
  (field words :type string :description "Nothing private.")
  (effect (start-instance) (end-instance)))
`,
  ]),
);

const chatMessage = (words: string) => ({ norm: "chat", type: "say", words });

/** What the sender of a `say` that breaks the field's description reads. */
const nothingPrivate =
  "words must contain only what its description says: Nothing private.";

/** A provider that finds a message in violation exactly when it says `private`, whichever member sent it. */
const privateViolation: Answering = {
  answer: (request) =>
    Effect.succeed(
      answersTo(
        request,
        {},
        candidateText(request) === "private" ? "violation" : "compliant",
      ),
    ),
};

it("stores each send as a new message in the conversation", () =>
  Effect.gen(function* () {
    const { alice, bob } = yield* aliceAndBob();
    const { conversationId } = yield* send(bob, { message: say("Hello") });
    yield* send(alice, { conversationId, message: say("Hello") });
    yield* send(alice, { conversationId, message: say("Hello") });
    const [, first, second] = yield* messagesOf(bob, conversationId);
    expect(first).toMatchObject({
      conversationId,
      message: { sender: "server", fields: say("Hello") },
    });
    expect(second).toMatchObject({
      conversationId,
      message: { sender: "server", fields: say("Hello") },
    });
    expect(first?.message.id).not.toBe(second?.message.id);
  }));

it("checks the messages of one conversation in order while another conversation progresses", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<undefined>();
    const release = yield* Deferred.make<undefined>();
    const assessed: string[] = [];
    const { server, alice, bob } = yield* aliceAndBob({
      norms: chat,
      provider: {
        answer: (request) =>
          Effect.gen(function* () {
            const text = candidateText(request);
            assessed.push(text);
            if (text === "First") {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            return answersTo(request);
          }),
      },
    });
    const carol = yield* server.signInAs("carol");
    const texts = Effect.map(messagesOf(alice), (messages) =>
      messages.map(({ message }) => message.fields.words),
    );
    const { conversationId } = yield* send(bob, {
      message: chatMessage("Opening"),
    });

    const first = yield* Effect.forkScoped(
      send(bob, { conversationId, message: chatMessage("First") }),
    );
    yield* Deferred.await(entered);
    const second = yield* Effect.forkScoped(
      send(bob, { conversationId, message: chatMessage("Second") }),
    );
    yield* send(bob, { message: chatMessage("Elsewhere") });
    yield* send(carol, { message: chatMessage("Independent") });

    const progressed = ["Opening", "Elsewhere", "Independent"];
    expect(yield* texts).toEqual(progressed);
    expect(assessed).toEqual(["Opening", "First", "Elsewhere", "Independent"]);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.joinAll([first, second]);
    expect(yield* texts).toEqual([...progressed, "First", "Second"]);
    expect(assessed.at(-1)).toBe("Second");
  }));

it("reads events in pages of fifty and repeats the same page for the same cursor", () =>
  Effect.gen(function* () {
    const { alice, bob } = yield* aliceAndBob();
    const read = (cursor?: string) =>
      callTool(alice, "read_events", { cursor });
    const start = yield* read();
    expect(start.events).toEqual([]);
    const sent = yield* Effect.forEach(
      Array.from({ length: 57 }),
      () =>
        Effect.map(
          send(bob, { message: say("Hello") }),
          ({ conversationId }) => conversationId,
        ),
      { concurrency: 1 },
    );
    const first = yield* read(start.cursor);
    const rest = yield* read(first.cursor);
    expect(first.events.map(({ data }) => data.conversationId)).toEqual(
      sent.slice(0, 50),
    );
    expect(rest.events.map(({ data }) => data.conversationId)).toEqual(
      sent.slice(50),
    );
    expect(yield* read(first.cursor)).toEqual(rest);
    expect(yield* read()).toEqual(first);
  }));

it("retains both firewall decisions and returns blocked feedback only to the sender", () =>
  Effect.gen(function* () {
    const { server, alice, bob } = yield* aliceAndBob({
      norms: chat,
      provider: privateViolation,
    });
    const { conversationId } = yield* send(bob, {
      message: chatMessage("hello"),
    });
    const privateMessage = { conversationId, message: chatMessage("private") };
    expect(yield* send(bob, privateMessage)).toEqual({ conversationId });
    expect(yield* Effect.flip(send(alice, privateMessage))).toMatchObject({
      reason: "blocked",
      feedback: [nothingPrivate],
    });
    const decisions = yield* server.store.read({ conversationId });
    expect(
      decisions.entries.filter((entry) => entry.type !== "message"),
    ).toMatchObject([
      { type: "allowed" },
      { type: "blocked", feedback: [nothingPrivate] },
      { type: "blocked", feedback: [nothingPrivate] },
    ]);
    expect(yield* messagesOf(alice, conversationId)).toHaveLength(1);
    expect(yield* messagesOf(bob, conversationId)).toMatchObject([
      { message: { fields: chatMessage("hello") } },
      { message: { fields: privateMessage.message } },
      { message: { sender: "server", fields: say(nothingPrivate) } },
    ]);
  }));

it("asks the sender to retry without persisting a failed check", () =>
  Effect.gen(function* () {
    const { server, bob } = yield* aliceAndBob({
      norms: chat,
      provider: { answer: () => Effect.succeed({ answers: {} }) },
    });
    expect(
      yield* Effect.flip(send(bob, { message: chatMessage("Hello") })),
    ).toEqual({
      reason: "unavailable",
      message: "Service temporarily unavailable. Try again.",
    });
    expect((yield* server.store.read()).entries).toEqual([]);
    expect(yield* messagesOf(bob)).toEqual([]);
  }));

/** The client's `open` starts an instance and the server's `close` ends it. */
const exchange = Either.getOrThrow(
  compileDefinitions([
    `(norm exchange)
(message open :sender client (effect (start-instance) (set opened)))
(message close :sender server (precondition opened) (effect (end-instance)))
`,
  ]),
);

const open = { norm: "exchange", type: "open" };
const close = { norm: "exchange", type: "close" };

it("returns feedback to a client that uses an unpublished norm or sends out of turn", () =>
  Effect.gen(function* () {
    const { alice, bob } = yield* aliceAndBob({ norms: exchange });
    for (const message of [say("Hello, can you help?"), close]) {
      const { conversationId } = yield* send(bob, { message });
      const history = yield* messagesOf(bob, conversationId);
      expect(history).toMatchObject([
        { message: { fields: message } },
        { message: { sender: "server" } },
      ]);
      expect(history[1]?.message.fields.text).toBeTypeOf("string");
    }
    yield* send(bob, { message: open });
    expect(yield* messagesOf(alice)).toHaveLength(1);
  }));

it("starts a fresh norm instance each time the previous instance ends", () =>
  Effect.gen(function* () {
    const { alice, bob } = yield* aliceAndBob({ norms: exchange });
    let conversationId: string | undefined;
    for (let instance = 0; instance < 3; instance += 1) {
      const opened = yield* send(bob, { conversationId, message: open });
      conversationId = opened.conversationId;
      yield* send(alice, { conversationId, message: close });
    }
    const opened = (yield* messagesOf(alice)).filter(
      ({ message }) => message.sender !== "server",
    );
    expect(opened).toHaveLength(3);
    expect(new Set(opened.map((event) => event.conversationId))).toEqual(
      new Set([conversationId]),
    );
  }));

it("runs one norm instance in each of a client's conversations", () =>
  Effect.gen(function* () {
    const { alice, bob } = yield* aliceAndBob({ norms: exchange });
    const first = yield* send(bob, { message: open });
    const second = yield* send(bob, { message: open });
    yield* send(alice, { ...first, message: close });
    yield* send(alice, { ...second, message: close });
    yield* send(bob, { ...second, message: open });
    expect(
      (yield* messagesOf(alice, second.conversationId)).map(
        ({ message }) => message.fields,
      ),
    ).toEqual([open, close, open]);
  }));

it("continues a conversation's history from the cursor a page returned, with what was sent since", () =>
  Effect.gen(function* () {
    const { alice, bob } = yield* aliceAndBob();
    const { conversationId } = yield* send(bob, { message: say("Message 0") });
    const write = (text: string) =>
      send(bob, { conversationId, message: say(text) });
    for (let i = 1; i < 51; i += 1) {
      yield* write(`Message ${i}`);
    }
    yield* send(bob, { message: say("Another conversation") });
    const first = yield* callTool(alice, "read_events", { conversationId });
    yield* write("Later message");
    const rest = yield* callTool(alice, "read_events", {
      conversationId,
      cursor: first.cursor,
    });
    expect(first.events).toHaveLength(50);
    expect(rest.events).toMatchObject(
      ["Message 50", "Later message"].map((text) => ({
        data: { message: { fields: say(text) } },
      })),
    );
    expect(rest.hasMore).toBe(false);
  }));

it("closes a conversation for both members, who can still read it, while their other conversations go on", () =>
  Effect.gen(function* () {
    const { alice, bob } = yield* aliceAndBob();
    const { conversationId } = yield* send(bob, { message: say("Hello") });
    const other = yield* send(bob, { message: say("Elsewhere") });

    for (const closer of [bob, alice]) {
      expect(
        yield* callTool(closer, "close_conversation", { conversationId }),
      ).toEqual({ conversationId });
    }
    for (const sender of [bob, alice]) {
      expect(
        yield* send(sender, { conversationId, message: say("Late") }).pipe(
          Effect.flip,
        ),
      ).toEqual({
        reason: "closed",
        message: "This conversation is closed.",
      });
    }
    expect(yield* messagesOf(alice, conversationId)).toMatchObject([
      { message: { fields: say("Hello") } },
    ]);
    yield* send(alice, {
      conversationId: other.conversationId,
      message: say("Still open"),
    });
    expect(
      yield* callTool(bob, "close_conversation", {
        conversationId: yield* newConversationId,
      }).pipe(Effect.flip),
    ).toMatchObject({ reason: "unknown_conversation" });
  }));

it("returns every conversation's messages in order and limits each client to its own", () =>
  Effect.gen(function* () {
    const server = yield* inProcessServer();
    const alice = yield* server.signInAs("alice");
    const expected: Array<{
      conversationId: string;
      message: { sender: { userId: string } };
    }> = [];
    for (const userId of ["one", "two", "three", "two"]) {
      const client = yield* server.signInAs(userId);
      const { conversationId } = yield* send(client, { message: say("Hello") });
      yield* send(client, { conversationId, message: say("Again") });
      const event = { conversationId, message: { sender: { userId } } };
      expected.push(event, event);
    }
    const two = yield* server.signInAs("two");
    expect(yield* messagesOf(alice)).toMatchObject(expected);
    expect(yield* messagesOf(two)).toMatchObject(
      expected.filter(({ message }) => message.sender.userId === "two"),
    );
  }));

it("reads conversation openings a page of fifty at a time, continuing after the cursor a page returned", () =>
  Effect.gen(function* () {
    const { alice, bob } = yield* aliceAndBob();
    const started = yield* Effect.forEach(
      Array.from({ length: 51 }),
      () =>
        Effect.map(
          send(bob, { message: say("Hello") }),
          ({ conversationId }) => conversationId,
        ),
      { concurrency: 1 },
    );

    const first = yield* callTool(alice, "read_events");
    const rest = yield* callTool(alice, "read_events", {
      cursor: first.cursor,
    });

    expect(
      [...first.events, ...rest.events].map(({ data }) => data.conversationId),
    ).toEqual(started);
    expect(first.events).toHaveLength(50);
    expect(rest.hasMore).toBe(false);
  }));

it("prepares an empty database and leaves a prepared one as it is", () =>
  Effect.gen(function* () {
    const { url } = yield* openTestDatabase();
    const store = yield* openEvents(url);
    const event = {
      conversationId: yield* newConversationId,
      timestamp: 1,
      type: "kept",
    };
    yield* store.append([event]);
    expect((yield* (yield* openEvents(url)).read()).entries).toEqual([event]);
  }));

it("refuses an incompatible event table", () =>
  Effect.gen(function* () {
    const database = yield* openTestDatabase();
    yield* database.sql`CREATE TABLE events (value TEXT NOT NULL)`;
    expect(yield* Effect.flip(openEvents(database.url))).toHaveProperty(
      "_tag",
      "SqlError",
    );
  }));

it("leaves records in unrelated tables unchanged", () =>
  Effect.gen(function* () {
    const database = yield* openTestDatabase();
    yield* database.sql`CREATE TABLE retained (value TEXT NOT NULL)`;
    yield* database.sql`INSERT INTO retained VALUES ('prior installation')`;
    yield* openEvents(database.url);
    expect(yield* database.sql`SELECT * FROM retained`).toEqual([
      { value: "prior installation" },
    ]);
  }));

const accounts = fc.array(
  fc.record({
    issuer: fc.constantFrom("https://issuer.example", "https://other.example"),
    subject: fc.constantFrom("owner", "another", "third"),
  }),
  { minLength: 1, maxLength: 6 },
);

it.prop(
  "keeps the same identity for each issuer and subject across concurrent connections",
  [accounts],
  ([owners]) =>
    Effect.gen(function* () {
      const server = yield* inProcessServer();
      const identityOf = (owner: (typeof owners)[number]) =>
        Effect.gen(function* () {
          const client = yield* server.signInAs(owner);
          const { conversationId } = yield* send(client, {
            message: say("Hello"),
          });
          return (yield* messagesOf(client, conversationId))[0]?.message.sender;
        });
      const identities = yield* Effect.forEach(owners, identityOf, {
        concurrency: owners.length,
      });
      expect(
        yield* Effect.forEach(owners, identityOf, { concurrency: 1 }),
      ).toEqual(identities);
      expect(identities).toEqual(
        owners.map(({ issuer, subject }) => ({
          clientId: issuer,
          userId: subject,
          agentId: subject,
        })),
      );
    }),
  { fastCheck: { numRuns: 10 } },
);

const refusingByText = Effect.gen(function* () {
  const check: FirewallRule["check"] = (message) =>
    Effect.succeed(
      message.fields.text === "refused"
        ? { type: "blocked", feedback: ["Not that."] }
        : { type: "allowed" },
    );
  const { server, alice, bob } = yield* aliceAndBob({ firewall: { check } });
  const clients = { bob, carol: yield* server.signInAs("carol") };
  const read = (cursor?: string) =>
    Effect.map(readMessages(alice, { cursor }), (page) => ({
      ids: page.entries.map((entry) => entry.conversationId),
      cursor: page.cursor,
    }));
  return { clients, read, latest: server.store.latest };
});

const steps = fc.array(
  fc.oneof(
    fc.record({
      step: fc.constant("send" as const),
      author: fc.constantFrom("bob" as const, "carol" as const),
      readable: fc.boolean(),
    }),
    fc.record({
      step: fc.constant("read" as const),
      /** Which earlier read's cursor the read presents, counted back from the latest; none when absent. */
      cursor: fc.option(fc.nat({ max: 5 }), { nil: undefined }),
    }),
  ),
  { maxLength: 40 },
);

it("returns the visible messages that followed any cursor in append order", () =>
  Effect.gen(function* () {
    const { clients, read, latest } = yield* refusingByText;
    const holds = fc.asyncProperty(steps, (sequence) =>
      Effect.gen(function* () {
        const start = String(yield* latest);
        const expected: string[] = [];
        const cursors: Array<{ cursor: string; through: number }> = [];
        for (const step of sequence) {
          if (step.step === "send") {
            const sent = yield* send(clients[step.author], {
              message: say(step.readable ? "hello" : "refused"),
            });
            if (step.readable) {
              expected.push(sent.conversationId);
            }
          } else {
            const presented =
              step.cursor === undefined
                ? undefined
                : cursors.at(-1 - step.cursor);
            const page = yield* read(presented?.cursor ?? start);
            expect(page.ids).toEqual(expected.slice(presented?.through ?? 0));
            cursors.push({ cursor: page.cursor, through: expected.length });
          }
        }
      }).pipe(Effect.runPromise),
    );
    yield* Effect.tryPromise(() => fc.assert(holds, { numRuns: 30 }));
  }));

it("gives simultaneous messages distinct places in the event stream", () =>
  Effect.gen(function* () {
    const { clients, read } = yield* refusingByText;
    const sent = yield* Effect.forEach(
      Arr.makeBy(12, (index) => (index % 2 === 0 ? "bob" : "carol")),
      (author) =>
        Effect.map(
          send(clients[author], { message: say("hello") }),
          ({ conversationId }) => conversationId,
        ),
      { concurrency: 12 },
    );
    const page = yield* read("0");
    expect(new Set(page.ids)).toEqual(new Set(sent));
    expect((yield* read(page.cursor)).ids).toEqual([]);
  }));

it("delivers the six hold-then-confirm messages and refuses a check-in before the hold ends", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const document = yield* fs.readFileString(
      fileURLToPath(
        new URL("../examples/meetings/hold-then-confirm.lisp", import.meta.url),
      ),
    );
    const norms = Either.getOrThrow(compileDefinitions([document]));
    const { alice, bob } = yield* aliceAndBob({
      norms,
      provider: { answer: (request) => Effect.succeed(answersTo(request)) },
    });
    const norm = "hold-then-confirm";
    const slot = "2030-06-04T15:00:00Z";
    const request = { norm, type: "request", topic: "Thesis outline" };
    const { conversationId } = yield* send(bob, { message: request });
    const write = (
      agent: SignedIn,
      message: Readonly<Record<string, unknown>>,
    ) => send(agent, { conversationId, message });
    const proposal = {
      norm,
      type: "propose",
      options: ["2030-06-03T15:00:00Z", slot],
      length: "PT30M",
    };
    const acceptance = { norm, type: "accept-proposal", available: [slot] };
    const hold = { norm, type: "agree", "recheck-after": 5 };
    const checkIn = { norm, type: "query-if" };
    const confirm = { norm, type: "confirm", slot };
    yield* write(alice, proposal);
    yield* write(bob, acceptance);
    yield* write(alice, hold);
    yield* write(bob, checkIn);
    const feedback = (yield* messagesOf(bob, conversationId)).at(-1)?.message;
    expect(feedback?.sender).toBe("server");
    expect(feedback?.fields.text).toBeTypeOf("string");
    yield* Effect.sleep("5 seconds");
    yield* write(bob, checkIn);
    yield* write(alice, confirm);
    const clientHistory = yield* messagesOf(bob, conversationId);
    const serverHistory = yield* messagesOf(alice, conversationId);
    expect(serverHistory.map(({ message }) => message.fields)).toEqual([
      request,
      proposal,
      acceptance,
      hold,
      checkIn,
      confirm,
    ]);
    expect(serverHistory).toEqual([
      ...clientHistory.slice(0, 4),
      ...clientHistory.slice(6),
    ]);
  }).pipe(Effect.provide(NodeFileSystem.layer)));
