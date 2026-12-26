/** @file What docs/architecture.md says of conversations, observed through the operations every adapter shares. */

import { scopedLive as it } from "@effect/vitest";
import { Effect, FastCheck as fc, Fiber, type Scope } from "effect";
import { expect } from "vitest";
import type { FirewallRule } from "./firewall.js";
import { openTestStore } from "../tests/support/database.js";
import { agent, messageFrom, say } from "../tests/support/host.js";
import {
  ConversationError,
  type Conversations,
  createConversations,
  PAGE_SIZE,
} from "./conversations.js";
import { ConversationId, type Participant } from "./messages.js";
import { serverNorms } from "./norms/index.js";

const norms = new Map(
  ["left", "right"].map((name) => [
    name,
    `(norm ${name})
(message open :sender either (effect (start-instance)))
(message close :sender server (effect (end-instance)))`,
  ]),
);

/** Blocks the text `refused`, and cannot check the text `failing`. */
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

/**
 * The Server Agent and five Client Agents, each of the last four differing
 * from the first in one ID. The bystander sends nothing.
 */
const agents = {
  server: "server",
  first: agent("one"),
  otherAgent: agent("two"),
  otherUser: agent("one", { userId: "another" }),
  otherApp: agent("one", { clientId: "another" }),
  bystander: agent("three"),
} as const satisfies Record<string, Participant>;
type Name = keyof typeof agents;
const clients = ["first", "otherAgent", "otherUser", "otherApp"] as const;
const readers = ["server", ...clients, "bystander"] as const;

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
  /** Whether a server started on the same store takes over from this step on. */
  restarts: fc.constantFrom(false, false, false, true),
});

/** Starts a server. Each start loads the conversations from the store. */
type Start = Effect.Effect<Conversations, never, Scope.Scope>;

/** The conversations of a server on a store of its own, and the start of another server on that store. */
const open = Effect.fn(function* (rules: readonly FirewallRule[] = []) {
  const { store } = yield* openTestStore();
  const published = yield* serverNorms(norms);
  const start: Start = createConversations(store, published, rules);
  return { store, start, conversations: yield* start };
});

type Client = Exclude<Name, "server">;

/** A conversation as the documentation describes it. */
interface Conversation {
  readonly id: ConversationId;
  readonly client: Client;
  readonly closed: boolean;
  /** Whether the last allowed message is the client's. */
  readonly awaitingReply: boolean;
  /** The norms with an active instance. */
  readonly active: readonly string[];
}

/** An event, and the agents that see it. */
interface Shown {
  readonly readers: readonly Name[];
  readonly event: { readonly conversationId: string };
}

/** What the operation returns or fails with, the conversation afterwards if there is one, and the events it gains. */
interface Outcome {
  readonly reply: unknown;
  readonly next?: Conversation;
  readonly shown?: readonly Shown[];
}

function outcomeOf(
  author: Name,
  fields: Fields | null,
  conversation?: Conversation,
): Outcome {
  const isParticipant = author === "server" || author === conversation?.client;
  if (conversation === undefined || !isParticipant) {
    return { reply: new ConversationError({ type: "unknown_conversation" }) };
  }
  const { id: conversationId, client, closed } = conversation;
  if (fields === null) {
    const event = { conversationId, type: "closed" };
    return {
      reply: undefined,
      next: { ...conversation, closed: true, awaitingReply: false, active: [] },
      shown: closed ? [] : [{ readers: ["server", client], event }],
    };
  }
  return closed
    ? { reply: new ConversationError({ type: "closed" }) }
    : checked(conversation, author, fields);
}

/** The outcome of a message in an open conversation of its author. */
function checked(
  conversation: Conversation,
  author: Name,
  fields: Fields,
): Outcome {
  const { id: conversationId, client, active } = conversation;
  const event = (sender: Name, sent: object) => ({
    conversationId,
    type: "message",
    message: { sender: agents[sender], fields: sent },
  });
  const decision = decide(author, fields, active);
  if (decision === "failing") {
    // The message is stored without a result, so its sender keeps the conversation.
    const reply = new ConversationError({ type: "unavailable" });
    return { reply, next: conversation };
  }
  if (decision === "allowed") {
    const { norm = "", type } = fields;
    const others = active.filter((name) => name !== norm);
    return {
      reply: { type: "allowed" },
      next: {
        ...conversation,
        awaitingReply: author !== "server",
        active: type === "open" ? [...others, norm] : others,
      },
      shown: [{ readers: ["server", client], event: event(author, fields) }],
    };
  }
  const feedback: unknown = expect.any(String);
  const told = [
    event(author, fields),
    event("server", { ...say(""), text: feedback }),
  ];
  return {
    reply: { type: "blocked", feedback: [feedback] },
    next: conversation,
    shown:
      author === "server"
        ? []
        : told.map((each) => ({ readers: [client], event: each })),
  };
}

/** Whether the firewall allows a message, blocks it or cannot check it. */
function decide(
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

/** The conversation a step starts under a new ID. Only a Client Agent's message starts one. */
function startedBy(
  id: ConversationId,
  author: Name,
  fields: Fields | null,
): Conversation | undefined {
  if (author === "server" || fields === null) {
    return undefined;
  }
  return {
    id,
    client: author,
    closed: false,
    awaitingReply: false,
    active: [],
  };
}

/** A step as the server takes it: who acts, in which conversation, and the message unless the step closes it. */
interface Submission {
  readonly id: ConversationId;
  readonly author: Name;
  readonly fields: Fields | null;
  readonly msgId: string;
}

/** Sends the fields, or closes the conversation without any, and returns the result or the error. */
const submit = (
  server: Conversations,
  { id, author, fields, msgId }: Submission,
) => {
  const participant = agents[author];
  const submitting =
    fields === null
      ? server.close(id, participant)
      : server.send(id, messageFrom(participant, fields, msgId));
  return Effect.merge(submitting);
};

/** Where a read starts: one conversation or all, after a cursor or from the start. */
type ReadParams = Parameters<Conversations["readEvents"]>[1];

/** Follows the cursor through every remaining page of what the reader sees. */
const readAll = Effect.fn(function* (
  server: Conversations,
  reader: Participant,
  params: ReadParams = {},
) {
  let page = yield* server.readEvents(reader, params);
  const entries = [...page.entries];
  while (page.hasMore) {
    page = yield* server.readEvents(reader, { ...params, cursor: page.cursor });
    entries.push(...page.entries);
  }
  return { entries, cursor: page.cursor };
});

/** A conversation as the server holds it, in the model's terms. */
const heldBy = Effect.fn(function* (server: Conversations, id: ConversationId) {
  const { client, closed, awaitingReply, activeInstances } =
    yield* server.state(id);
  const active = new Set(activeInstances.keys());
  return { id, client, closed, awaitingReply, active };
});

it.prop(
  "keeps each conversation to the client that started it, runs one instance of each norm in it, tells only the sender of a blocked message, shows no one a message it could not check, and holds all of it in the store alone",
  [fc.array(step, { minLength: 20, maxLength: 40 }), fc.nat()],
  ([steps, resumption]) =>
    Effect.gen(function* () {
      const { start, conversations: first } = yield* open([rule]);
      let server = first;
      const conversations: Conversation[] = [];
      const shown: Shown[] = [];
      for (const [index, { restarts, ...taken }] of steps.entries()) {
        if (restarts) {
          server = yield* start;
        }
        const { author, target, fields } = taken;
        const known = conversations[target];
        const id =
          known?.id ?? ConversationId.make(`new-${conversations.length}`);
        const msgId = `message-${index}`;
        const reply = yield* submit(server, { id, author, fields, msgId });
        const conversation = known ?? startedBy(id, author, fields);
        const outcome = outcomeOf(author, fields, conversation);
        expect(reply).toEqual(outcome.reply);
        shown.push(...(outcome.shown ?? []));
        if (outcome.next !== undefined) {
          conversations[known ? target : conversations.length] = outcome.next;
        }
      }

      const later = yield* start;
      for (const { id, client, active, ...rest } of conversations) {
        const expected = {
          ...rest,
          id,
          client: agents[client],
          active: new Set(active),
        };
        expect(yield* heldBy(server, id)).toEqual(expected);
        expect(yield* heldBy(later, id)).toEqual(expected);
      }
      const last = yield* later.lastCursor;
      for (const reader of readers) {
        const read = (params: ReadParams) =>
          readAll(later, agents[reader], params);
        const expected = shown
          .filter((each) => each.readers.includes(reader))
          .map(({ event }) => event);
        const all = yield* read({});
        expect(all).toMatchObject({ entries: expected, cursor: last });
        const from = resumption % (all.entries.length + 1);
        const resumed = yield* read({ cursor: all.entries[from - 1]?.cursor });
        expect(resumed).toEqual({ ...all, entries: all.entries.slice(from) });
        for (const { id } of conversations) {
          expect(yield* read({ conversationId: id })).toMatchObject({
            entries: expected.filter(
              ({ conversationId }) => conversationId === id,
            ),
            cursor: last,
          });
        }
      }
    }),
  { fastCheck: { numRuns: 40 } },
);

/** What a reader has read by following its cursor. */
interface Followed {
  readonly entries: readonly unknown[];
  readonly cursor?: string;
  readonly reads: number;
}

it.prop(
  "stores simultaneous messages once each in one order for both agents, and a reader that follows its cursor misses none",
  [fc.array(fc.boolean(), { minLength: 2, maxLength: 16 })],
  ([sends]) =>
    Effect.gen(function* () {
      const { conversations } = yield* open();
      const conversationId = ConversationId.make("shared");
      const send = (sender: Participant, text: string) =>
        conversations.send(
          conversationId,
          messageFrom(sender, say(text), text),
        );
      yield* send(agents.first, "0");
      const start: Followed = { entries: [], reads: 0 };
      const follow = (followed: Followed) =>
        readAll(conversations, "server", {
          conversationId,
          cursor: followed.cursor,
        }).pipe(
          Effect.map(({ entries, cursor }) => ({
            entries: [...followed.entries, ...entries],
            cursor,
            reads: followed.reads + 1,
          })),
        );
      const [, followed] = yield* Effect.all(
        [
          Effect.forEach(
            sends,
            (fromServer, index) =>
              send(fromServer ? "server" : agents.first, String(index + 1)),
            { concurrency: 16 },
          ),
          Effect.iterate(start, {
            while: ({ reads }) => reads < 10,
            body: follow,
          }),
        ],
        { concurrency: 2 },
      );
      const { entries } = yield* readAll(conversations, agents.first, {
        conversationId,
      });
      expect((yield* follow(followed)).entries).toEqual(entries);
      const texts = entries.flatMap((event) =>
        event.type === "message" ? [event.message.fields.text] : [],
      );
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
      const { conversations } = yield* open();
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

it("reports the cursor of the last event in the store", () =>
  Effect.gen(function* () {
    const { conversations, store } = yield* open();
    const conversationId = ConversationId.make("latest");
    const message = messageFrom(agent("one"), say("hello"), "hello");
    yield* conversations.send(conversationId, message);
    const first = yield* store.readPage();
    expect(yield* conversations.lastCursor).toBe(first.cursor);

    yield* conversations.close(conversationId, message.sender);
    const last = yield* store.readPage();
    expect(last.cursor).not.toBe(first.cursor);
    expect(yield* conversations.lastCursor).toBe(last.cursor);
  }));

it("waits up to the seconds given for a reader's first event, and returns at once when there is one", () =>
  Effect.gen(function* () {
    const { conversations } = yield* open();
    const cursor = yield* conversations.lastCursor;
    const nothing = { entries: [], cursor, hasMore: false };
    expect(
      yield* conversations.readEvents("server", { cursor, wait: 0.3 }),
    ).toEqual(nothing);

    const waiting = yield* Effect.fork(
      conversations.readEvents("server", { cursor, wait: 20 }),
    );
    const message = messageFrom(agent("one"), say("hello"), "hello");
    yield* conversations.send(ConversationId.make("awaited"), message);
    const woken = yield* Fiber.join(waiting);
    expect(woken.entries).toMatchObject([{ message }]);
    expect(
      yield* conversations.readEvents("server", { wait: 20 }),
    ).toMatchObject({ entries: [{ message }], cursor: woken.cursor });
  }));

it.prop(
  "returns up to a page size of events a page, and the page after a cursor continues where it ended",
  [fc.integer({ min: 0, max: 120 })],
  ([count]) =>
    Effect.gen(function* () {
      const { conversations, store } = yield* open();
      const conversationId = ConversationId.make("long");
      const sent = Array.from({ length: count }).map((...[, index]) =>
        messageFrom(agent("one"), say(String(index)), String(index)),
      );
      yield* store.append(
        sent.flatMap((message) => [
          { type: "message", conversationId, timestamp: 0, message },
          { type: "allowed", conversationId, timestamp: 0, msgId: message.id },
        ]),
      );
      let page = yield* conversations.readEvents("server");
      const pages = [page.entries];
      while (page.hasMore) {
        page = yield* conversations.readEvents("server", {
          cursor: page.cursor,
        });
        pages.push(page.entries);
      }
      expect(pages.map((entries) => entries.length)).toEqual([
        ...Array.from({ length: Math.floor(count / PAGE_SIZE) }).fill(
          PAGE_SIZE,
        ),
        ...(count % PAGE_SIZE > 0 || count === 0 ? [count % PAGE_SIZE] : []),
      ]);
      expect(pages.flat()).toMatchObject(sent.map((message) => ({ message })));
    }),
  { fastCheck: { numRuns: 8 } },
);
