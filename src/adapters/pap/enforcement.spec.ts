/**
 * @file What the enforcement hook of the setup skill does in a PAP server
 * behind the shadow proxy, as the client, the server's agent and Social
 * Harness observe it.
 */

import type { Reply, Turn } from "@datalayer/personal-agent-protocol/server";
import { scopedLive as it } from "@effect/vitest";
import { Effect, FastCheck as fc, Schema } from "effect";
import { expect } from "vitest";
import type { Send } from "../../../skills/setup/references/proxy.js";
import {
  enforcement,
  UNANSWERED,
  UNCHECKED,
} from "../../../skills/setup/references/hook.js";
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
  RETURNS,
  serverSend,
  type Skill,
} from "../../../tests/support/pap-server.js";
import { papSharness } from "../../../tests/support/pap-sharness.js";

const SENDER = { iss: CLIENT_ID, sub: CLIENT_USER, agent_id: "agt_1" };
const FEEDBACK = ["Do not share the address.", "Ask for a time instead."];
const BLOCKED = Response.json({ type: "blocked", feedback: FEEDBACK });

it("answers a blocked client message with the feedback, the same in the POST response, the events page and the stream, and keeps the message from the agent", () =>
  Effect.gen(function* () {
    const { chat, turns, received } = yield* world({
      result: ({ sender }) => (sender === "server" ? undefined : BLOCKED),
    });
    const started = yield* chat.start({ text: "the address" }, { wait: 0 });
    const id = started.conversation_id;
    const page = yield* chat.read(id);
    const streamed = yield* chat.stream(id, 2);

    const exchange = ["the address", FEEDBACK.join("\n")];
    expect(texts(eventsOf(started))).toEqual(exchange);
    expect(page.events).toEqual(eventsOf(started));
    expect(streamed).toEqual(eventsOf(started));
    expect(turns).toEqual([]);
    expect(received).toMatchObject([{ message: { text: "the address" } }]);
  }));

it("keeps a blocked reply from the client and gives the agent the feedback to answer once more, and the client receives that answer, or a fixed text when it is blocked too", () =>
  Effect.gen(function* () {
    const { chat, turns } = yield* world({
      respond: ({ text = "" }) => {
        if (text.endsWith("always")) {
          return [{ text: "the address again" }];
        }
        const retried = text.includes(FEEDBACK.join("\n"));
        return [{ text: retried ? "at noon" : "the address" }];
      },
      result: ({ sender, message }) =>
        sender === "server" && message.text?.includes("address") === true
          ? BLOCKED
          : undefined,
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
    expect(turns[1]).toContain(FEEDBACK.join("\n"));
    expect(turns[1]).toContain("where");
  }));

it("passes an allowed message to the agent and the agent's replies to the client as they are", () =>
  Effect.gen(function* () {
    const { chat, turns } = yield* world({
      respond: ({ text, data }) => [{ text: `re: ${text}` }, { data }],
    });
    const data = { norm: "booking", day: "monday" };
    const page = yield* chat.start({ text: "a table", data }, { wait: 0 });

    const messages = eventsOf(page).map(({ message }) => message);
    expect(messages).toMatchObject([
      { role: "user", text: "a table", data },
      { role: "company", text: "re: a table" },
      { role: "company", data },
    ]);
    expect(turns).toEqual(["a table"]);
  }));

it.prop(
  "sends Social Harness each message once and in conversation order, a client message under its request ID with the sender of its Session, and both directions under the PAP conversation ID",
  [fc.array(fc.string({ minLength: 1, maxLength: 20 }), { maxLength: 4 })],
  ([later]) =>
    Effect.gen(function* () {
      const { chat, received } = yield* world({});
      const { conversation_id: conversationId } = yield* chat.start(
        { text: "first" },
        { requestId: "req_0", wait: 0 },
      );
      for (const [index, words] of later.entries()) {
        const requestId = `req_${index + 1}`;
        yield* chat.send(
          conversationId,
          { text: words },
          { requestId, wait: 0 },
        );
      }
      // The client reads every reply again from a page and a stream, which the proxy watches.
      yield* chat.read(conversationId);
      yield* chat.stream(conversationId, 2 * (later.length + 1));

      // The hook chooses the ID of a reply.
      const withClientIds = received.map(({ id, ...rest }) =>
        rest.sender === "server" ? rest : { id, ...rest },
      );
      expect(withClientIds).toEqual(
        ["first", ...later].flatMap((words, index) => [
          {
            conversationId,
            id: `req_${index}`,
            sender: SENDER,
            message: { text: words },
          },
          {
            conversationId,
            sender: "server",
            message: { text: `re: ${words}` },
          },
        ]),
      );
    }),
  { fastCheck: { numRuns: 10 } },
);

it("answers with a fixed text and keeps the message from the agent when Social Harness cannot be reached", () =>
  Effect.gen(function* () {
    const { chat, turns } = yield* world({
      result: () => new Error("connection refused"),
    });
    const page = yield* chat.start({ text: "hello" }, { wait: 0 });

    expect(texts(eventsOf(page))).toEqual(["hello", UNCHECKED]);
    expect(turns).toEqual([]);
  }));

it("lists the server's own skills and then the norms skill once to a client that follows the discovery document to the tasks endpoint, and serves the skill's text at its URL, with the shadow proxy in front or without it, whether or not the server lists skills", () =>
  Effect.gen(function* () {
    for (const direct of [true, false]) {
      for (const listed of [[RETURNS], []]) {
        const { skills, skillText } = yield* world({ direct, listed });
        const read = yield* skills;

        const own = listed.map(([name, , text]) => ({ name, text }));
        expect(read).toEqual([...own, { name: "norms", text: skillText }]);
      }
    }
  }));

it("lists the server's own skills when Social Harness cannot be reached for its skills", () =>
  Effect.gen(function* () {
    const { skills } = yield* world({
      direct: true,
      listed: [RETURNS],
      unlisted: true,
    });
    const read = yield* skills;

    expect(read).toEqual([{ name: RETURNS[0], text: RETURNS[2] }]);
  }));

/** One body Social Harness received. */
const Submission = Schema.Struct({
  conversationId: Schema.String,
  id: Schema.String,
  sender: Schema.Union(
    Schema.Literal("server"),
    Schema.Record({ key: Schema.String, value: Schema.String }),
  ),
  message: Schema.Struct({
    text: Schema.optional(Schema.String),
    data: Schema.optional(Schema.Unknown),
  }),
});

type Submission = typeof Submission.Type;

/** How one world's agent and Social Harness behave. */
interface Behaviour {
  /** The agent's replies to a turn. Without it the agent repeats the text. */
  readonly respond?: (turn: Turn) => readonly Reply[];
  /** The response of Social Harness to a message, or the error that keeps the message from reaching it. Without one the message is allowed. */
  readonly result?: (submission: Submission) => Response | Error | undefined;
  /** The skills the server lists itself. Without any it has no tasks endpoint. */
  readonly listed?: readonly Skill[];
  /** Whether the client reaches the server without the shadow proxy. */
  readonly direct?: boolean;
  /** Whether Social Harness cannot be reached for its skills. */
  readonly unlisted?: boolean;
}

/**
 * A PAP server with the enforcement hook, a signed PAP client that reaches it
 * through the shadow proxy, and Social Harness in memory, which the hook and
 * the proxy both send to. `turns` holds the text of each turn the agent
 * answered, `received` each body Social Harness received. The `pap` adapter
 * of `sharness` answers each `GET`, and `skillText` is the norms skill it
 * serves.
 */
const world = Effect.fn("world")(function* (behaviour: Behaviour) {
  const turns: Array<string | undefined> = [];
  const received: Submission[] = [];
  const adapter = yield* papSharness(API_KEY);
  const listing: Send = behaviour.unlisted
    ? () => Promise.reject(new Error("connection refused"))
    : adapter.send;
  const sharness: Send = (request) =>
    request.method === "GET" ? listing(request) : checking(request);
  const checking: Send = (request) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const body: unknown = yield* Effect.tryPromise(() => request.json());
        const submission = yield* Schema.decodeUnknown(Submission)(body);
        received.push(submission);
        const response = behaviour.result?.(submission);
        if (response instanceof Error) {
          return yield* Effect.tryPromise(() => Promise.reject(response));
        }
        return response?.clone() ?? Response.json({ type: "allowed" });
      }),
    );
  const hook = enforcement({
    sharnessUrl: "https://sharness.example",
    apiKey: API_KEY,
    send: sharness,
    log: () => {},
  });
  const respond = (turn: Turn) => {
    turns.push(turn.text);
    const replies = behaviour.respond?.(turn) ?? [{ text: `re: ${turn.text}` }];
    return Promise.resolve(replies);
  };
  const agent = clientAgent((request) => front(request));
  const listed = { skills: behaviour.listed ?? [] };
  const served = company(agent.network, hook.agent({ respond }), listed);
  const server = serverSend(hook.service(served));
  const front = behaviour.direct ? server : proxyTo(server, sharness);
  const client = yield* agent.connect(DOMAIN, { agentId: SENDER.agent_id });
  return { ...client, turns, received, skillText: adapter.skillText };
});
