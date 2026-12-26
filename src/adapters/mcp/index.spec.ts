/** @file What docs/adapters/mcp.md and docs/architecture.md say of the tools' callers and results, as an agent's host observes them. */

import { scopedLive as it } from "@effect/vitest";
import { Effect, FastCheck as fc } from "effect";
import { expect } from "vitest";
import type { FirewallRule } from "../../firewall.js";
import {
  agent,
  callTool,
  messageFrom,
  messagesOf,
  readEvents,
  say,
  send,
  type SignedIn,
} from "../../../tests/support/host.js";
import { inProcessServer } from "../../../tests/support/in-process-server.js";
import { PAGE_SIZE } from "../../conversations.js";
import { ConversationId } from "../../messages.js";

const feedback = ["Not that.", "Nor this."];

/** Blocks the text `refused`, and cannot check the text `failing`. */
const rule: FirewallRule = {
  check: (message) => {
    switch (message.content.text) {
      case "failing":
        return Effect.fail("PRIVATE cause");
      case "refused":
        return Effect.succeed({ type: "blocked", feedback });
      default:
        return Effect.succeed({ type: "allowed" });
    }
  },
};

/** Client Agents by what a verified connection carries. Each of the last four differs from the first in one ID, and the last has the Server Agent's subject. */
const clients = {
  first: { issuer: "app", subject: "user", agentId: "one" },
  otherAgent: { issuer: "app", subject: "user", agentId: "two" },
  otherUser: { issuer: "app", subject: "another", agentId: "one" },
  otherApp: { issuer: "another", subject: "user", agentId: "one" },
  namesake: { issuer: "app", subject: "alice", agentId: "one" },
};

/** Some text for a model to read. The reason says which refusal it explains. */
const explanation: unknown = expect.any(String);

/** What a refused call tells the caller. */
const refused = (reason: string) => ({ reason, message: explanation });

/** One call: who makes it, in which conversation, and the message unless it closes the conversation. */
interface Call {
  readonly by: "server" | "client" | "stranger";
  /** Without one, the message starts a conversation. */
  readonly conversationId?: string;
  readonly message?: Readonly<Record<string, string>>;
  /** What the caller is told. */
  readonly answer: object;
}

/** Makes the call, and returns the result or what a failed call tells the caller. */
const answerTo = (caller: SignedIn, { conversationId, message }: Call) => {
  const calling =
    message === undefined
      ? callTool(caller, "close_conversation", { conversationId })
      : send(caller, { conversationId, message });
  return Effect.merge(calling);
};

it("answers an accepted message or close with the conversation ID, a blocked Server Agent with the feedback, a failed check with a request to retry, and a refusal with its reason", () =>
  Effect.gen(function* () {
    const { signInAs } = yield* inProcessServer({ firewall: rule });
    const callers = {
      server: yield* signInAs("alice"),
      client: yield* signInAs("bob"),
      stranger: yield* signInAs("carol"),
    };
    const started = yield* send(callers.client, { message: say("hello") });
    const { conversationId } = started;
    const unavailable = {
      reason: "unavailable",
      message: "Service temporarily unavailable. Try again.",
    };
    const calls: readonly Call[] = [
      { by: "server", conversationId, message: say("hello"), answer: started },
      // A Client Agent reads the feedback as a reply in the conversation.
      {
        by: "client",
        conversationId,
        message: say("refused"),
        answer: started,
      },
      {
        by: "server",
        conversationId,
        message: say("refused"),
        answer: { reason: "blocked", feedback, message: feedback.join("\n") },
      },
      {
        by: "client",
        conversationId,
        message: say("failing"),
        answer: unavailable,
      },
      { by: "client", message: say("failing"), answer: unavailable },
      {
        by: "server",
        message: say("hello"),
        answer: refused("unknown_conversation"),
      },
      // Agents do not choose IDs.
      {
        by: "client",
        conversationId: "chosen",
        message: say("hello"),
        answer: refused("unknown_conversation"),
      },
      {
        by: "client",
        conversationId: "chosen",
        answer: refused("unknown_conversation"),
      },
      {
        by: "stranger",
        conversationId,
        message: say("hello"),
        answer: refused("unknown_conversation"),
      },
      {
        by: "stranger",
        conversationId,
        answer: refused("unknown_conversation"),
      },
      { by: "server", conversationId, answer: started },
      { by: "client", conversationId, answer: started },
      {
        by: "client",
        conversationId,
        message: say("hello"),
        answer: refused("closed"),
      },
    ];
    for (const call of calls) {
      const { answer, ...made } = call;
      expect(
        yield* answerTo(callers[call.by], call),
        JSON.stringify(made),
      ).toEqual(answer);
    }
    const other = yield* send(callers.client, { message: say("hello") });
    expect(other.conversationId).not.toBe(conversationId);
  }));

it("takes a caller with the Server Agent's issuer and subject for the Server Agent, and any other for the Client Agent of its issuer, subject and agent ID", () =>
  Effect.gen(function* () {
    const { signInAs } = yield* inProcessServer();
    const server = yield* signInAs("alice");
    const sent = [];
    for (const [name, identity] of Object.entries(clients)) {
      const client = yield* signInAs(identity);
      const { conversationId } = yield* send(client, { message: say(name) });
      const { issuer, subject, agentId } = identity;
      const sender = agent(agentId, { clientId: issuer, userId: subject });
      const message = { sender, fields: say(name) };
      sent.push({ conversationId, message });
      expect(yield* messagesOf(client)).toMatchObject([{ message }]);
    }
    expect(yield* messagesOf(server)).toMatchObject(sent);
    for (const { conversationId, message } of sent) {
      yield* send(server, { conversationId, message: message.fields });
    }
    const replies = sent.map(({ conversationId, message }) => ({
      conversationId,
      message: { sender: "server", fields: message.fields },
    }));
    expect(yield* messagesOf(server)).toMatchObject([...sent, ...replies]);
  }));

it.prop(
  "returns up to a page size of events a call, each with the ID that resumes after it, and continues after a cursor where that call ended",
  [fc.integer({ min: 0, max: 120 }), fc.nat()],
  ([count, resumption]) =>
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
      let page = yield* callTool(reader, "read_events");
      const pages = [page.events];
      while (page.hasMore) {
        page = yield* callTool(reader, "read_events", { cursor: page.cursor });
        pages.push(page.events);
      }
      expect(pages.map((events) => events.length)).toEqual([
        ...Array.from({ length: Math.floor(count / PAGE_SIZE) }).fill(
          PAGE_SIZE,
        ),
        ...(count % PAGE_SIZE > 0 || count === 0 ? [count % PAGE_SIZE] : []),
      ]);
      const all = pages.flat();
      const timestamp = new Date(0).toISOString();
      expect(all).toMatchObject(
        sent.map((message) => ({ timestamp, data: { message } })),
      );
      const from = resumption % (count + 1);
      const rest = yield* readEvents(reader, {
        cursor: all[from - 1]?.eventId,
      });
      expect(rest.events).toEqual(all.slice(from));
    }),
  { fastCheck: { numRuns: 8 } },
);
