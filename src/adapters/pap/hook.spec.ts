/**
 * @file What the hook of the setup skill does in a PAP server behind the
 * proxy in full-enforcement mode, as the client, the server's agent and
 * Social Harness observe it.
 */

import type { Reply, Turn } from "@datalayer/personal-agent-protocol/server";
import { scopedLive as it } from "@effect/vitest";
import { Effect, FastCheck as fc } from "effect";
import { expect } from "vitest";
import type { FirewallRule } from "../../firewall.js";
import {
  enforcement,
  UNANSWERED,
} from "../../../skills/setup/references/hook.js";
import { sessionVerifier } from "../../../skills/setup/references/proxy.js";
import {
  CLIENT_ID,
  CLIENT_USER,
  clientAgent,
  eventsOf,
  texts,
} from "../../../tests/support/pap-client.js";
import {
  API_KEY,
  company,
  DOMAIN,
  proxyTo,
  serverSend,
} from "../../../tests/support/pap-server.js";
import { papSharness } from "../../../tests/support/pap-sharness.js";
import { say } from "../../norms/index.js";

const AGENT_ID = "agt_1";

/** The Client Agent as Social Harness records the sender of its messages. */
const SENDER = { clientId: CLIENT_ID, userId: CLIENT_USER, agentId: AGENT_ID };

/** The feedback `firewall` gives for a blocked message. */
const FEEDBACK = ["Do not share the address.", "Ask for a time instead."];

/** Blocks a message whose text names the address. */
const firewall: FirewallRule = {
  check: ({ content }) => {
    const names =
      typeof content.text === "string" && content.text.includes("address");
    return Effect.succeed(
      names ? { type: "blocked", feedback: FEEDBACK } : { type: "allowed" },
    );
  },
};

it.prop(
  "sends Social Harness each reply once, as the server's, after the client message it answers and in the conversation of that message, for the message that starts a conversation and for each later one",
  [
    fc.array(fc.string({ minLength: 1, maxLength: 20 }), {
      minLength: 1,
      maxLength: 4,
    }),
  ],
  ([later]) =>
    Effect.gen(function* () {
      const { chat, exchanged } = yield* world();
      const { conversation_id: id } = yield* chat.start(
        { text: "first" },
        { requestId: "req_0", wait: 0 },
      );
      // The client reads the first reply again from a page and a stream, before the messages that follow.
      yield* chat.read(id);
      yield* chat.stream(id, 2);
      for (const [index, words] of later.entries()) {
        const requestId = `req_${index + 1}`;
        yield* chat.send(id, { text: words }, { requestId, wait: 0 });
      }

      const messages = ["first", ...later];
      const checked = yield* exchanged(2 * messages.length);
      expect(checked).toMatchObject(
        messages.flatMap((words, index) => [
          {
            id: `req_${index}`,
            sender: SENDER,
            fields: say(words),
            result: "allowed",
          },
          { sender: "server", fields: say(`re: ${words}`), result: "allowed" },
        ]),
      );
      const conversations = checked.map((message) => message.conversationId);
      expect(new Set(conversations).size).toBe(1);
    }),
  { fastCheck: { numRuns: 10 } },
);

it("keeps a blocked reply from the client and gives the agent the feedback to answer once more, and the client receives that answer, or a fixed text when it is blocked too", () =>
  Effect.gen(function* () {
    const { chat, turns } = yield* world({
      firewall,
      respond: ({ text = "" }) => {
        if (text.endsWith("always")) {
          return [{ text: "the address again" }];
        }
        const retried = text.includes(FEEDBACK.join("\n"));
        return [{ text: retried ? "at noon" : "the address" }];
      },
    });
    const started = yield* chat.start({ text: "where" });
    const page = yield* chat.send(
      started.conversation_id,
      { text: "always" },
      { wait: 0 },
    );

    expect(texts(eventsOf(page))).toEqual([
      "where",
      "at noon",
      "always",
      UNANSWERED,
    ]);
    expect(turns).toHaveLength(4);
    expect(turns[1]?.text).toContain(FEEDBACK.join("\n"));
    expect(turns[1]?.text).toContain("where");
  }));

it("answers a client message that Social Harness blocked with the feedback, which the client reads as the reply, and gives the agent no turn for it, for the message that starts a conversation and for a later one", () =>
  Effect.gen(function* () {
    const { chat, turns, exchanged } = yield* world({ firewall });
    const blocked = { text: "my address" };
    const started = yield* chat.start(blocked, { wait: 0 });
    const id = started.conversation_id;
    yield* chat.send(id, { text: "one" }, { wait: 0 });
    const page = yield* chat.send(id, blocked, { wait: 0 });

    const feedback = FEEDBACK.join("\n");
    expect(texts(eventsOf(page))).toEqual([
      blocked.text,
      feedback,
      "one",
      "re: one",
      blocked.text,
      feedback,
    ]);
    expect(turns.map((turn) => turn.text)).toEqual(["one"]);
    const checked = yield* exchanged(4);
    expect(checked).toMatchObject([
      { sender: SENDER, fields: say(blocked.text), result: "blocked" },
      { sender: SENDER, fields: say("one"), result: "allowed" },
      { sender: "server", fields: say("re: one"), result: "allowed" },
      { sender: SENDER, fields: say(blocked.text), result: "blocked" },
    ]);
    const conversations = checked.map((message) => message.conversationId);
    expect(new Set(conversations).size).toBe(1);
  }));

it("gives the agent a structured client message as the turn's data, and the client each reply as the agent wrote it, a text or data", () =>
  Effect.gen(function* () {
    const offered = { norm: "booking", type: "ask", day: "tuesday" };
    const { chat, turns, exchanged } = yield* world({
      respond: () => [{ text: "Not on monday." }, { data: offered }],
    });
    const asked = { norm: "booking", type: "ask", day: "monday" };
    const page = yield* chat.start({ data: asked }, { wait: 0 });

    expect(turns).toMatchObject([{ data: asked }]);
    const messages = eventsOf(page).map(({ message }) => message);
    expect(messages).toMatchObject([
      { role: "user", data: asked },
      { role: "company", text: "Not on monday." },
      { role: "company", data: offered },
    ]);
    expect(yield* exchanged(3)).toMatchObject([
      { sender: SENDER, fields: asked, result: "allowed" },
      { sender: "server", fields: say("Not on monday."), result: "allowed" },
      { sender: "server", fields: offered, result: "allowed" },
    ]);
  }));

it("blocks a reply that carries both text and data, and tells the agent to give one of them", () =>
  Effect.gen(function* () {
    const data = { norm: "booking", type: "ask", day: "tuesday" };
    const { chat, turns, exchanged } = yield* world({
      respond: ({ text = "" }) =>
        text.startsWith("when") ? [{ text: "On tuesday.", data }] : [{ data }],
    });
    const page = yield* chat.start({ text: "when" }, { wait: 0 });

    expect(turns).toHaveLength(2);
    expect(turns[1]?.text).toContain("Give a reply text or data, not both.");
    const messages = eventsOf(page).map(({ message }) => message);
    expect(messages).toMatchObject([{ text: "when" }, { data }]);
    expect(yield* exchanged(2)).toMatchObject([
      { fields: say("when") },
      { sender: "server", fields: data, result: "allowed" },
    ]);
  }));

it("answers with a fixed text and logs one line when Social Harness cannot be reached for a reply", () =>
  Effect.gen(function* () {
    const { chat, logs } = yield* world({ unreachable: true });
    const page = yield* chat.start({ text: "hello" }, { wait: 0 });

    expect(texts(eventsOf(page))).toEqual(["hello", UNANSWERED]);
    expect(logs).toHaveLength(1);
  }));

it("keeps back the reply to a message that reached the server without the proxy, which Social Harness has not checked", () =>
  Effect.gen(function* () {
    const { chat } = yield* world({ direct: true });
    const page = yield* chat.start({ text: "hello" }, { wait: 0 });

    expect(texts(eventsOf(page))).toEqual(["hello", UNANSWERED]);
  }));

it("delivers the agent's opening of a Direct Conversation, which answers no client message, as the agent wrote it, without Social Harness", () =>
  Effect.gen(function* () {
    const hook = enforcement({
      sharnessUrl: "https://sharness.example",
      apiKey: API_KEY,
      send: () => Promise.reject(new Error("connection refused")),
      log: () => {},
    });
    const opening = [{ text: "Your order has shipped." }];
    const agent = hook.agent({ respond: () => Promise.resolve(opening) });
    const replies = yield* Effect.tryPromise(() =>
      agent.respond({
        conversationId: "cnv_direct",
        author: "agent",
        scopes: [],
        clientId: CLIENT_ID,
        isDirect: true,
        supportsOperations: false,
        opening: true,
        context: {},
      }),
    );

    expect(replies).toEqual(opening);
  }));

/** How one world's agent and Social Harness behave. */
interface Behaviour {
  /** The agent's replies to a turn. Without it the agent repeats the text. */
  readonly respond?: (turn: Turn) => readonly Reply[];
  /** The rule of Social Harness after its norm check. Without it, the server's own. */
  readonly firewall?: FirewallRule;
  /** Whether Social Harness cannot be reached for a reply. */
  readonly unreachable?: boolean;
  /** Whether the client reaches the server without the proxy. */
  readonly direct?: boolean;
}

/**
 * A PAP server with the hook, a signed PAP client that reaches it through the
 * proxy in full-enforcement mode, and Social Harness, which the hook and the
 * proxy both send to. `turns` holds each turn the agent answered, `logs` each
 * line the hook logged, and `exchanged` reads what Social Harness has checked.
 */
const world = Effect.fn("world")(function* (behaviour: Behaviour = {}) {
  const turns: Turn[] = [];
  const logs: string[] = [];
  const sharness = yield* papSharness(API_KEY, {
    firewall: behaviour.firewall,
  });
  const hook = enforcement({
    sharnessUrl: "https://sharness.example",
    apiKey: API_KEY,
    send: behaviour.unreachable
      ? () => Promise.reject(new Error("connection refused"))
      : sharness.send,
    log: (line) => logs.push(line),
  });
  const respond = (turn: Turn) => {
    turns.push(turn);
    const replies = behaviour.respond?.(turn) ?? [{ text: `re: ${turn.text}` }];
    return Promise.resolve(replies);
  };
  const agent = clientAgent((request) => front(request));
  const served = company(agent.network, hook.agent({ respond }));
  const server = serverSend(hook.service(served));
  const verifySession = yield* Effect.tryPromise(() =>
    sessionVerifier(agent.network),
  );
  const front = behaviour.direct
    ? server
    : proxyTo(server, sharness.send, {
        mode: "full-enforcement",
        verifySession,
      });
  const client = yield* agent.connect(DOMAIN, { agentId: AGENT_ID });
  return { ...client, turns, logs, exchanged: sharness.exchanged };
});
