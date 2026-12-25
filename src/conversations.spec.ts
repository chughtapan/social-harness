/** @file What docs/architecture.md says of conversations, observed through the agents' MCP connections. */

import { scopedLive as it } from "@effect/vitest";
import { Effect, Either, FastCheck as fc } from "effect";
import { expect } from "vitest";
import type { FirewallRule } from "./firewall.js";
import {
  agent,
  callTool,
  messageFrom,
  readEvents,
  readMessages,
  say,
  type SignedIn,
} from "../tests/support/host.js";
import { inProcessServer } from "../tests/support/in-process-server.js";
import { ConversationId } from "./messages.js";
import { compileNorms, messageNorms } from "./norms/index.js";

const twoNorms = ["left", "right"].map(
  (name) => `(norm ${name})
(message open :sender either (effect (start-instance)))
(message close :sender server (effect (end-instance)))`,
);
const norms = Either.getOrThrow(
  compileNorms([
    ...messageNorms.published.map(({ document }) => document),
    ...twoNorms,
  ]),
);

/** Blocks the text `refused`, and cannot check the text `failing`. */
const rule: FirewallRule = {
  check: (sent) => {
    switch (sent.message.fields.text) {
      case "failing":
        return Effect.fail("PRIVATE cause");
      case "refused":
        return Effect.succeed({ type: "blocked", feedback: ["Not that."] });
      default:
        return Effect.succeed({ type: "allowed" });
    }
  },
};

/** The Server Agent and four Client Agents, of which the last three each differ from the first in one ID. */
const agents = {
  server: "alice",
  first: { issuer: "app", subject: "user", agentId: "one" },
  otherAgent: { issuer: "app", subject: "user", agentId: "two" },
  otherUser: { issuer: "app", subject: "another", agentId: "one" },
  otherApp: { issuer: "another", subject: "user", agentId: "one" },
} as const;
type Name = keyof typeof agents;
type Client = Exclude<Name, "server">;
const clients = ["first", "otherAgent", "otherUser", "otherApp"] as const;

const participantOf = (name: Name) => {
  if (name === "server") {
    return name;
  }
  const { issuer, subject, agentId } = agents[name];
  return agent(agentId, { clientId: issuer, userId: subject });
};

/** Two servers of one deployment. */
const deployment = Effect.fnUntraced(function* (firewall?: FirewallRule) {
  const one = yield* inProcessServer({ norms, firewall });
  const two = yield* inProcessServer({
    norms,
    firewall,
    database: one.database,
  });
  return [one, two] as const;
});

/** Every agent signed in to each server of a deployment. */
const signInAll = Effect.fnUntraced(function* ([one, two]: Deployment) {
  const signIn = (server: typeof one) =>
    Effect.all({
      server: server.signInAs(agents.server),
      first: server.signInAs(agents.first),
      otherAgent: server.signInAs(agents.otherAgent),
      otherUser: server.signInAs(agents.otherUser),
      otherApp: server.signInAs(agents.otherApp),
    });
  return [yield* signIn(one), yield* signIn(two)] as const;
});

type Deployment = Effect.Effect.Success<ReturnType<typeof deployment>>;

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
  server: fc.constantFrom(0 as const, 1 as const),
  author: fc.constantFrom<Name>("server", "server", "first", ...clients),
  /** Counted among the conversations started so far. The one after them is new. */
  target: fc.nat({ max: 2 }),
  /** The fields to send, or none to close the conversation. */
  fields: fc.option(message, { freq: 4 }),
});

/** A conversation as the documentation describes it. */
interface Conversation {
  readonly id: string;
  readonly client: Client;
  readonly closed: boolean;
  /** The norms with an active instance. */
  readonly active: readonly string[];
}

/** An event, and the agents that see it. */
interface Shown {
  readonly readers: readonly Name[];
  readonly event: { readonly conversationId: string };
}

/** What the author is told, the conversation afterwards if it changes, and the events it gains. */
interface Outcome {
  readonly reply: object;
  readonly next?: Conversation;
  readonly shown?: readonly Shown[];
}

function outcomeOf(
  conversation: Conversation,
  author: Name,
  fields: Fields | null,
): Outcome {
  const { id: conversationId, client, closed } = conversation;
  if (author !== "server" && author !== client) {
    return { reply: { reason: "unknown_conversation" } };
  }
  if (fields === null) {
    const event = { conversationId, type: "state", closed: true };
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
    message: { sender: participantOf(sender), fields: sent },
  });
  const decision = decide(author, fields, active);
  if (decision === "failing") {
    const message = "Service temporarily unavailable. Try again.";
    return { reply: { reason: "unavailable", message } };
  }
  if (decision === "allowed") {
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

/** Sends the fields, or closes the conversation without any, and returns what the agent is told. */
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
  "keeps each conversation to the client that started it, runs one instance of each norm in it, tells only the sender of a blocked message, and keeps nothing of a message it could not check",
  [fc.array(step, { minLength: 20, maxLength: 40 }), fc.nat()],
  ([steps, resumption]) =>
    Effect.gen(function* () {
      const connections = yield* signInAll(yield* deployment(rule));
      const conversations: Conversation[] = [];
      const shown: Shown[] = [];
      for (const { server, author, target, fields } of steps) {
        const known = conversations[target];
        if (known === undefined && (author === "server" || fields === null)) {
          continue;
        }
        const connection = connections[server][author];
        const reply = yield* submit(connection, fields, known?.id);
        const started = {
          id: String(reply.conversationId),
          client: author === "server" ? "first" : author,
          closed: false,
          active: [],
        } satisfies Conversation;
        const outcome = outcomeOf(known ?? started, author, fields);
        expect(reply).toMatchObject(outcome.reply);
        shown.push(...(outcome.shown ?? []));
        if (outcome.next !== undefined) {
          conversations[known ? target : conversations.length] = outcome.next;
        }
      }

      const ids = conversations.map(({ id }) => id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const reader of ["server", ...clients] as const) {
        const read = (params: { conversationId?: string; cursor?: string }) =>
          Effect.map(
            readEvents(connections[0][reader], params),
            ({ events }) => events,
          );
        const expected = shown
          .filter(({ readers }) => readers.includes(reader))
          .map(({ event }) => event);
        const all = yield* read({});
        expect(all.map(({ data }) => data)).toMatchObject(expected);
        const from = resumption % (all.length + 1);
        expect(yield* read({ cursor: all[from - 1]?.eventId })).toEqual(
          all.slice(from),
        );
        for (const id of ids) {
          expect(
            (yield* read({ conversationId: id })).map(({ data }) => data),
          ).toMatchObject(
            expected.filter(({ conversationId }) => conversationId === id),
          );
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
  [
    fc.array(fc.tuple(fc.constantFrom(0 as const, 1 as const), fc.boolean()), {
      minLength: 2,
      maxLength: 16,
    }),
    fc.boolean(),
  ],
  ([sends, checked]) =>
    Effect.gen(function* () {
      const servers = yield* deployment(checked ? rule : undefined);
      const connections = yield* signInAll(servers);
      const [{ server, first }] = connections;
      const { conversationId } = yield* callTool(first, "send_message", {
        message: say("0"),
      });
      const start: Followed = { entries: [], reads: 0 };
      const follow = (followed: Followed) =>
        readMessages(server, { conversationId, cursor: followed.cursor }).pipe(
          Effect.map(({ entries, cursor }) => ({
            entries: [...followed.entries, ...entries],
            cursor,
            reads: followed.reads + 1,
          })),
        );
      const send = (author: SignedIn, text: string) =>
        Effect.gen(function* () {
          const message = say(text);
          yield* callTool(author, "send_message", { conversationId, message });
          return [text];
        }).pipe(
          Effect.catchIf(
            ({ reason }) => reason === "unavailable",
            () => Effect.succeed([]),
          ),
        );
      const [accepted, followed] = yield* Effect.all(
        [
          Effect.forEach(
            sends,
            ([via, fromServer], index) =>
              send(
                connections[via][fromServer ? "server" : "first"],
                String(index + 1),
              ),
            { concurrency: 16 },
          ),
          Effect.iterate(start, {
            while: ({ reads }) => reads < 10,
            body: follow,
          }),
        ],
        { concurrency: 2 },
      );
      const { entries } = yield* readMessages(first, { conversationId });
      expect((yield* follow(followed)).entries).toEqual(entries);
      const texts = entries.map(({ message }) => message.fields.text);
      expect(texts).toHaveLength(1 + accepted.flat().length);
      expect(new Set(texts)).toEqual(new Set(["0", ...accepted.flat()]));
    }),
  { fastCheck: { numRuns: 15 } },
);

it.prop(
  "lets only one of the clients that name the same new conversation at once start it",
  [
    fc.uniqueArray(fc.string({ minLength: 1 }), { minLength: 2, maxLength: 6 }),
    fc.boolean(),
  ],
  ([agentIds, checked]) =>
    Effect.gen(function* () {
      const servers = yield* deployment(checked ? rule : undefined);
      const results = yield* Effect.forEach(
        agentIds,
        (agentId, index) => {
          const server = index % 2 === 0 ? servers[0] : servers[1];
          const sending = server.conversations.sendWithId(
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
    const { conversations, store } = yield* inProcessServer();
    const conversationId = ConversationId.make("latest");
    const message = messageFrom(agent("one"), say("hello"), "hello");
    yield* conversations.sendWithId(conversationId, message);
    const first = yield* store.read();
    expect(yield* conversations.latest).toBe(first.cursor);

    yield* conversations.close(conversationId, message.sender, undefined);
    const last = yield* store.read();
    expect(last.cursor).not.toBe(first.cursor);
    expect(yield* conversations.latest).toBe(last.cursor);
  }));

it("records receipts only on open conversations", () =>
  Effect.gen(function* () {
    const { conversations } = yield* inProcessServer();
    const conversationId = ConversationId.make("receipt");
    const receipt = (deduplicationKey: string) => (id: ConversationId) => [
      {
        type: "pap.request",
        conversationId: id,
        timestamp: 0,
        deduplicationKey,
        digest: "digest",
      },
    ];

    const before = yield* conversations.latest;
    const unknown = yield* Effect.either(
      conversations.record(conversationId, receipt("unknown")),
    );
    expect(unknown).toMatchObject({
      _tag: "Left",
      left: { _tag: "ConversationError", type: "unknown_conversation" },
    });
    expect(yield* conversations.latest).toBe(before);
    expect(yield* conversations.findReceipt("unknown")).toBeUndefined();

    yield* conversations.sendWithId(
      conversationId,
      messageFrom(agent("one"), say("hello"), "opening"),
    );
    yield* conversations.record(conversationId, receipt("open"));
    expect(yield* conversations.findReceipt("open")).toMatchObject({
      conversationId,
      payload: { deduplicationKey: "open" },
    });

    yield* conversations.close(conversationId, "server", () => []);
    const closed = yield* Effect.either(
      conversations.record(conversationId, receipt("closed")),
    );
    expect(closed).toMatchObject({
      _tag: "Left",
      left: { _tag: "ConversationError", type: "closed" },
    });
    expect(yield* conversations.findReceipt("closed")).toBeUndefined();
  }));

it.prop(
  "returns up to fifty events a page, and the page after a cursor continues where it ended",
  [fc.integer({ min: 0, max: 120 })],
  ([count]) =>
    Effect.gen(function* () {
      const { store, signInAs } = yield* inProcessServer();
      const reader = yield* signInAs("alice");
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
      const pages: unknown[][] = [];
      let page = yield* callTool(reader, "read_events");
      pages.push(page.events.map(({ data }) => data));
      while (page.hasMore) {
        page = yield* callTool(reader, "read_events", { cursor: page.cursor });
        pages.push(page.events.map(({ data }) => data));
      }
      expect(pages.map((events) => events.length)).toEqual([
        ...Array.from({ length: Math.floor(count / 50) }).fill(50),
        ...(count % 50 > 0 || count === 0 ? [count % 50] : []),
      ]);
      expect(pages.flat()).toMatchObject(sent.map((message) => ({ message })));
    }),
  { fastCheck: { numRuns: 8 } },
);
