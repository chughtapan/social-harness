/** @file Checks conversation histories and cursor resumption through MCP and the conversation service. */

import { scopedLive as it } from "@effect/vitest";
import { Clock, Effect, FastCheck as fc, Record } from "effect";
import { expect } from "vitest";
import type { FirewallRule } from "../firewall/index.js";
import {
  agent,
  callTool,
  currentCursor,
  messageFrom,
  readEvents,
  readMessages,
  type ReadParams,
  say,
  send,
  type SignedIn,
} from "../../tests/support/host.js";
import { inProcessServer } from "../../tests/support/in-process-server.js";
import { ConversationId } from "../messages.js";
import { PAGE_SIZE } from "../storage.js";
const norms = new Map(
  ["left", "right"].map((name) => [
    name,
    `(norm ${name})
(message open :sender either (effect (start-instance)))
(message close :sender server (effect (end-instance)))`,
  ]),
);

const rule: FirewallRule = {
  check: (message) => {
    switch (message.content.text) {
      case "failing":
        return Effect.fail("PRIVATE cause");
      case "refused":
        return Effect.succeed({ type: "blocked", feedback: ["Not that."] });
      default:
        return Effect.succeed({ type: "allowed" });
    }
  },
};

/** Each remaining client differs from the first in just one ID. */
const agents = {
  server: "alice",
  first: { issuer: "app", subject: "user", agentId: "one" },
  otherAgent: { issuer: "app", subject: "user", agentId: "two" },
  otherUser: { issuer: "app", subject: "another", agentId: "one" },
  otherApp: { issuer: "another", subject: "user", agentId: "one" },
} as const;
type Name = keyof typeof agents;
const clients = ["first", "otherAgent", "otherUser", "otherApp"] as const;

type Fields = Readonly<Record<string, string>>;

const message = fc.constantFrom<Fields>(
  say("hello"),
  say("refused"),
  say("failing"),
  { norm: "unknown", type: "say", text: "hello" },
  { norm: "left", type: "open" },
  { norm: "left", type: "close" },
  { norm: "right", type: "open" },
  { norm: "right", type: "close" },
);
const step = fc.record({
  author: fc.constantFrom<Name>("server", "server", "first", ...clients),
  /** Counted among the conversations started so far. The one after them is new. */
  target: fc.nat({ max: 2 }),
  /** The fields to send, or none to close the conversation. */
  fields: fc.option(message, { freq: 4 }),
});

const signInAll = (server: Server) =>
  Effect.all(Record.map(agents, (owner) => server.signInAs(owner)));

type Server = Effect.Effect.Success<ReturnType<typeof inProcessServer>>;

type Client = Exclude<Name, "server">;

interface Conversation {
  readonly id: string;
  readonly client: Client;
  readonly closed: boolean;
  /** The norms with an active instance. */
  readonly active: readonly string[];
}

interface Shown {
  readonly readers: readonly Name[];
  readonly event: { readonly conversationId: string };
}

interface Expectation {
  readonly reply: object;
  readonly next?: Conversation;
  readonly shown?: readonly Shown[];
}

function expectationOf(
  conversation: Conversation,
  author: Name,
  fields: Fields | null,
): Expectation {
  const { id: conversationId, client, closed } = conversation;
  if (author !== "server" && author !== client) {
    return { reply: { reason: "unknown_conversation" } };
  }
  if (fields === null) {
    const event = { conversationId, type: "closed" };
    return {
      reply: { conversationId },
      next: { ...conversation, closed: true },
      shown: closed ? [] : [{ readers: ["server", client], event }],
    };
  }
  return closed
    ? { reply: { reason: "closed" } }
    : checked(conversation, author, fields);
}

function checked(
  conversation: Conversation,
  author: Name,
  fields: Fields,
): Expectation {
  const { id: conversationId, client, active } = conversation;
  const event = (sender: Name, sent: object) => ({
    conversationId,
    type: "message",
    message: { sender: participantOf(sender), fields: sent },
  });
  const result = resultOf(author, fields, active);
  if (result === "failing") {
    const message = "Service temporarily unavailable. Try again.";
    return { reply: { reason: "unavailable", message } };
  }
  if (result === "allowed") {
    const { norm = "", type } = fields;
    const others = active.filter((name) => name !== norm);
    return {
      reply: { conversationId },
      next: {
        ...conversation,
        active: type === "open" ? [...others, norm] : others,
      },
      shown: [{ readers: ["server", client], event: event(author, fields) }],
    };
  }
  const feedback: unknown = expect.any(String);
  return author === "server"
    ? { reply: { reason: "blocked", feedback: [feedback] } }
    : {
        reply: { conversationId },
        next: conversation,
        shown: [
          event(author, fields),
          event("server", { ...say(""), text: feedback }),
        ].map((each) => ({ readers: [client], event: each })),
      };
}

const participantOf = (name: Name) => {
  if (name === "server") {
    return name;
  }
  const { issuer, subject, agentId } = agents[name];
  return agent(agentId, { clientId: issuer, userId: subject });
};

function resultOf(
  author: Name,
  { norm = "", type, text }: Fields,
  active: readonly string[],
) {
  if (norm === "message") {
    return text === "hello" ? "allowed" : text;
  }
  const isActive = active.includes(norm);
  const mayOpen = type === "open" && !isActive;
  const mayClose = type === "close" && isActive && author === "server";
  return mayOpen || mayClose ? "allowed" : "refused";
}

const submit = (
  author: SignedIn,
  fields: Fields | null,
  conversationId?: string,
) =>
  (fields === null
    ? callTool(author, "close_conversation", { conversationId })
    : callTool(author, "send_message", { conversationId, message: fields })
  ).pipe(
    Effect.merge,
    Effect.map((reply): Readonly<Record<string, unknown>> => ({ ...reply })),
  );

it.prop(
  "keeps each conversation to the client that started it, runs one instance of each norm in it, tells only the sender of a blocked message, and shows no one a message it could not check",
  [fc.array(step, { minLength: 20, maxLength: 40 }), fc.nat()],
  ([steps, resumption]) =>
    Effect.gen(function* () {
      const server = yield* inProcessServer({ norms, rule });
      const connections = yield* signInAll(server);
      const starts = yield* Effect.all(Record.map(connections, currentCursor));
      const conversations: Conversation[] = [];
      const shown: Shown[] = [];
      for (const { author, target, fields } of steps) {
        const known = conversations[target];
        if (known === undefined && (author === "server" || fields === null)) {
          continue;
        }
        const connection = connections[author];
        const reply = yield* submit(connection, fields, known?.id);
        const started = {
          id: String(reply.conversationId),
          client: author === "server" ? "first" : author,
          closed: false,
          active: [],
        } satisfies Conversation;
        const expectation = expectationOf(known ?? started, author, fields);
        expect(reply).toMatchObject(expectation.reply);
        shown.push(...(expectation.shown ?? []));
        if (expectation.next !== undefined) {
          conversations[known ? target : conversations.length] =
            expectation.next;
        }
      }

      const ids = conversations.map(({ id }) => id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const reader of ["server", ...clients] as const) {
        const read = (params: ReadParams) =>
          Effect.map(
            readEvents(connections[reader], params),
            ({ events }) => events,
          );
        const expected = shown
          .filter(({ readers }) => readers.includes(reader))
          .map(({ event }) => event);
        const cursor = starts[reader];
        const all = yield* read({ cursor });
        expect(all.map(({ data }) => data)).toMatchObject(expected);
        const from = resumption % (all.length + 1);
        expect(
          yield* read({ cursor: all[from - 1]?.eventId ?? cursor }),
        ).toEqual(all.slice(from));
        for (const id of ids) {
          expect(
            (yield* read({ conversationId: id, cursor })).map(
              ({ data }) => data,
            ),
          ).toMatchObject(
            expected.filter(({ conversationId }) => conversationId === id),
          );
        }
      }
    }),
  { fastCheck: { numRuns: 40 } },
);

interface Followed {
  readonly entries: readonly unknown[];
  readonly cursor: string;
  readonly reads: number;
}

it.prop(
  "stores simultaneous messages once each in one order for both agents, and a reader that follows its cursor misses none",
  [fc.array(fc.boolean(), { minLength: 2, maxLength: 16 })],
  ([sends]) =>
    Effect.gen(function* () {
      const connections = yield* signInAll(yield* inProcessServer());
      const { server, first } = connections;
      const startCursor = yield* currentCursor(server);
      const opening = yield* callTool(first, "send_message", {
        message: say("0"),
      });
      const { conversationId } = opening;
      const start: Followed = { entries: [], reads: 0, cursor: startCursor };
      const follow = (followed: Followed) =>
        readMessages(server, { conversationId, cursor: followed.cursor }).pipe(
          Effect.map(({ entries, cursor }) => ({
            entries: [...followed.entries, ...entries],
            cursor,
            reads: followed.reads + 1,
          })),
        );
      const send = (author: SignedIn, text: string) =>
        callTool(author, "send_message", {
          conversationId,
          message: say(text),
        });
      const [, followed] = yield* Effect.all(
        [
          Effect.forEach(
            sends,
            (fromServer, index) =>
              send(fromServer ? server : first, String(index + 1)),
            { concurrency: 16 },
          ),
          Effect.iterate(start, {
            while: ({ reads }) => reads < 10,
            body: follow,
          }),
        ],
        { concurrency: 2 },
      );
      const { entries } = yield* readMessages(first, opening);
      expect((yield* follow(followed)).entries).toEqual(entries);
      const texts = entries.map(({ message }) => message.fields.text);
      const sent = sends.map((...[, index]) => String(index + 1));
      expect(texts).toHaveLength(1 + sent.length);
      expect(new Set(texts)).toEqual(new Set(["0", ...sent]));
    }),
  { fastCheck: { numRuns: 15 } },
);

it.prop(
  "lets only one of the clients that name the same new conversation at once start it",
  [fc.uniqueArray(fc.string({ minLength: 1 }), { minLength: 2, maxLength: 6 })],
  ([agentIds]) =>
    Effect.gen(function* () {
      const { conversations } = yield* inProcessServer();
      const results = yield* Effect.forEach(
        agentIds,
        (agentId) => {
          const sending = conversations.send(
            ConversationId.make("contested"),
            messageFrom(agent(agentId), say("Mine"), agentId),
          );
          return Effect.catchTag(sending, "ConversationError", ({ type }) =>
            Effect.succeed({ type }),
          );
        },
        { concurrency: 6 },
      );
      expect(results.filter(({ type }) => type === "allowed")).toHaveLength(1);
      expect(
        results.filter(({ type }) => type === "unknown_conversation"),
      ).toHaveLength(agentIds.length - 1);
    }),
  { fastCheck: { numRuns: 15 } },
);

it("starts an MCP read without a cursor after existing messages", () =>
  Effect.gen(function* () {
    const { signInAs } = yield* inProcessServer();
    const client = yield* signInAs("bob");
    const server = yield* signInAs("alice");
    const { conversationId } = yield* send(client, {
      message: say("already sent"),
    });
    const start = yield* callTool(client, "read_events", { conversationId });
    expect(start).toMatchObject({ events: [], hasMore: false });

    const message = say("new reply");
    yield* send(server, { conversationId, message });
    const page = yield* callTool(client, "read_events", {
      conversationId,
      cursor: start.cursor,
    });
    expect(page.events).toMatchObject([
      { data: { message: { fields: message } } },
    ]);
    const next = yield* callTool(client, "read_events", {
      conversationId,
      cursor: page.cursor,
    });
    expect(next).toMatchObject({ events: [], hasMore: false });
  }));

it("returns feedback exactly once when a blocked message fills the page", () =>
  Effect.gen(function* () {
    const { conversations } = yield* inProcessServer({ rule });
    const client = agent("reader");
    const conversationId = ConversationId.make("blocked");
    const message = messageFrom(client, say("refused"));
    const sent = yield* conversations.send(conversationId, message);
    const read = (cursor: typeof sent.cursor) =>
      conversations.readEvents(client, {
        conversationId,
        cursor,
        maxEvents: 1,
      });

    const first = yield* read(sent.cursor);
    expect(first).toMatchObject({ entries: [{ message }], hasMore: true });

    const second = yield* read(first.cursor);
    expect(second).toMatchObject({
      entries: [{ message: { sender: "server", fields: say("Not that.") } }],
      hasMore: false,
    });
    const next = yield* read(second.cursor);
    expect(next).toMatchObject({ entries: [], hasMore: false });
  }));

for (const scenario of [
  "after a message",
  "on an empty page",
  "during a wait",
] as const) {
  it(`advances past hidden events ${scenario} and resumes exactly once`, () =>
    Effect.gen(function* () {
      const { conversations } = yield* inProcessServer();
      const reader = agent("reader");
      const conversationId = ConversationId.make("mine");
      const { cursor } = yield* conversations.readEvents(reader);
      const first = messageFrom(reader, say("first"), "first");
      if (scenario === "after a message") {
        yield* conversations.send(conversationId, first);
      }
      const other = agent("other", { userId: "other" });
      const hidden = conversations.send(
        ConversationId.make("other"),
        messageFrom(other, say("private"), "private"),
      );
      let page;
      if (scenario === "during a wait") {
        // The timeout expires only after the other agent's message commits.
        const expire = yield* Effect.once(Effect.orDie(hidden));
        const clock = Object.assign(Clock.make(), {
          sleep: () => expire,
        });
        page = yield* Effect.withClock(
          conversations.readEvents(reader, { cursor, wait: 1 }),
          clock,
        );
      } else {
        yield* hidden;
        page = yield* conversations.readEvents(reader, { cursor });
      }
      expect(page.entries).toMatchObject(
        scenario === "after a message" ? [{ message: first }] : [],
      );
      expect(page.hasMore).toBe(false);
      expect(page.cursor).not.toBe(cursor);
      expect(page.cursor).toBe(
        (yield* conversations.readEvents(reader)).cursor,
      );

      const later = messageFrom(reader, say("later"), "later");
      yield* conversations.send(conversationId, later);
      const resumed = yield* conversations.readEvents(reader, {
        cursor: page.cursor,
      });
      expect(resumed.entries).toMatchObject([{ message: later }]);
      const next = yield* conversations.readEvents(reader, {
        cursor: resumed.cursor,
      });
      expect(next.entries).toEqual([]);
    }));
}

it("reports the cursor of the last event in the store", () =>
  Effect.gen(function* () {
    const { conversations, store } = yield* inProcessServer();
    const conversationId = ConversationId.make("latest");
    const message = messageFrom(agent("one"), say("hello"), "hello");
    yield* conversations.send(conversationId, message);
    const filter = {
      "conversation.message-delivered": {},
      "conversation.closed": {},
    };
    const first = yield* store.readPage({ filter });
    expect(yield* store.lastCursor).toBe(first.cursor);

    yield* conversations.close(conversationId, message.sender);
    const last = yield* store.readPage({ filter });
    expect(last.cursor).not.toBe(first.cursor);
    expect(yield* store.lastCursor).toBe(last.cursor);
  }));

it.prop(
  "limits the number of events on each page, and the page after a cursor continues where it ended",
  [fc.integer({ min: 0, max: 120 })],
  ([count]) =>
    Effect.gen(function* () {
      const { store, signInAs } = yield* inProcessServer();
      const reader = yield* signInAs("alice");
      const cursor = yield* currentCursor(reader);
      const conversationId = ConversationId.make("long");
      const sent = Array.from({ length: count }).map((...[, index]) =>
        messageFrom(agent("one"), say(String(index)), String(index)),
      );
      const client = agent("one");
      const started = {
        type: "conversation.started",
        conversationId,
        timestamp: 0,
        client,
      };
      yield* store.append([
        started,
        ...sent.map((message) => ({
          type: "conversation.message-delivered",
          conversationId,
          timestamp: 0,
          message,
          client,
        })),
      ]);
      const pages: unknown[][] = [];
      let page = yield* callTool(reader, "read_events", { cursor });
      pages.push(page.events.map(({ data }) => data));
      while (page.hasMore) {
        page = yield* callTool(reader, "read_events", { cursor: page.cursor });
        pages.push(page.events.map(({ data }) => data));
      }
      expect(pages.map((events) => events.length)).toEqual([
        ...Array.from({ length: Math.floor(count / PAGE_SIZE) }).fill(
          PAGE_SIZE,
        ),
        ...(count % PAGE_SIZE > 0 || count === 0 ? [count % PAGE_SIZE] : []),
      ]);
      expect(pages.flat()).toMatchObject(sent.map((message) => ({ message })));
    }),
  { fastCheck: { numRuns: 8 } },
);
