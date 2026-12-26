/**
 * @file What the enforcement hook of the setup skill does in a PAP server
 * behind the shadow proxy, as the client, the server's agent and Social
 * Harness observe it.
 */

import type {
  ConversationEvent,
  ConversationResponse,
  StreamItem,
} from "@datalayer/personal-agent-protocol";
import {
  buildCompany,
  type CompanyAgent,
  CompanyAgents,
  CompanyConfig,
  type CompanyService,
  type Reply,
  type Turn,
} from "@datalayer/personal-agent-protocol/server";
import { scopedLive as it } from "@effect/vitest";
import { Chunk, Effect, FastCheck as fc, Schema, Stream } from "effect";
import { expect } from "vitest";
import {
  enforcement,
  type HookOptions,
  UNANSWERED,
  UNCHECKED,
} from "../../../skills/setup/references/hook.js";
import {
  type Send,
  shadowProxy,
} from "../../../skills/setup/references/proxy.js";
import {
  CLIENT_ID,
  CLIENT_USER,
  clientIdentity,
  clientNetwork,
  signedClient,
} from "../../../tests/support/pap-client.js";
import { papSharness } from "../../../tests/support/pap-sharness.js";

const DOMAIN = "shop.example";
const CONVERSATIONS = "/poppy/conversations";
const SHARNESS_URL = "https://sharness.example";
const API_KEY = "shared-server-key";
const SENDER = { iss: CLIENT_ID, sub: CLIENT_USER, agent_id: "agt_1" };
const FEEDBACK = ["Do not share the address.", "Ask for a time instead."];
const BLOCKED = Response.json({ type: "blocked", feedback: FEEDBACK });
const RETURNS: Skill = ["returns", "How to return an order.", "# Returns\n"];

it("answers a blocked client message with the feedback, the same in the POST response, the events page and the stream, and keeps the message from the agent", () =>
  Effect.gen(function* () {
    const { conversations, session, endpoint, turns, received } = yield* world({
      result: ({ sender }) => (sender === "server" ? undefined : BLOCKED),
    });
    const started = yield* Effect.tryPromise(() =>
      conversations.start(endpoint, agentMessage("the address"), {
        session,
        wait: 0,
      }),
    );
    const id = started.conversation_id;
    const page = yield* Effect.tryPromise(() =>
      conversations.readEvents(endpoint, id, { session }),
    );
    const streamed = yield* eventsFrom(
      conversations.stream(endpoint, id, { session }),
      2,
    );

    const exchange = ["the address", FEEDBACK.join("\n")];
    expect(texts(eventsOf(started))).toEqual(exchange);
    expect(page.events).toEqual(eventsOf(started));
    expect(streamed).toEqual(eventsOf(started));
    expect(turns).toEqual([]);
    expect(received).toMatchObject([{ message: { text: "the address" } }]);
  }));

it("keeps a blocked reply from the client and gives the agent the feedback to answer once more, and the client receives that answer, or a fixed text when it is blocked too", () =>
  Effect.gen(function* () {
    const { conversations, session, endpoint, turns } = yield* world({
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
    const started = yield* Effect.tryPromise(() =>
      conversations.start(endpoint, agentMessage("where"), { session }),
    );
    const page = yield* Effect.tryPromise(() =>
      conversations.send(
        endpoint,
        started.conversation_id,
        agentMessage("always"),
        { session, wait: 0 },
      ),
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
    const { conversations, session, endpoint, turns } = yield* world({
      respond: ({ text, data }) => [{ text: `re: ${text}` }, { data }],
    });
    const data = { norm: "booking", day: "monday" };
    const page = yield* Effect.tryPromise(() =>
      conversations.start(
        endpoint,
        { ...agentMessage("a table"), data },
        { session, wait: 0 },
      ),
    );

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
      const { conversations, session, endpoint, received } = yield* world({});
      const { conversation_id: conversationId } = yield* Effect.tryPromise(() =>
        conversations.start(endpoint, agentMessage("first"), {
          session,
          requestId: "req_0",
          wait: 0,
        }),
      );
      for (const [index, words] of later.entries()) {
        yield* Effect.tryPromise(() =>
          conversations.send(endpoint, conversationId, agentMessage(words), {
            session,
            requestId: `req_${index + 1}`,
            wait: 0,
          }),
        );
      }
      // The client reads every reply again from a page and a stream, which the proxy watches.
      yield* Effect.tryPromise(() =>
        conversations.readEvents(endpoint, conversationId, { session }),
      );
      yield* eventsFrom(
        conversations.stream(endpoint, conversationId, { session }),
        2 * (later.length + 1),
      );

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

it("answers with a fixed text and keeps the message from the agent when Social Harness cannot be reached, and delivers the message and its reply when set to deliver", () =>
  Effect.gen(function* () {
    const result = () => new Error("connection refused");
    const refusing = yield* world({ result });
    const delivering = yield* world({ result, whenUnavailable: "deliver" });
    const answers: string[][] = [];
    for (const { conversations, session, endpoint } of [refusing, delivering]) {
      const page = yield* Effect.tryPromise(() =>
        conversations.start(endpoint, agentMessage("hello"), {
          session,
          wait: 0,
        }),
      );
      answers.push(texts(eventsOf(page)));
    }

    expect(answers).toEqual([
      ["hello", UNCHECKED],
      ["hello", "re: hello"],
    ]);
    expect(refusing.turns).toEqual([]);
    expect(delivering.turns).toEqual(["hello"]);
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

/** A skill as the SDK takes it: its name, its description and its text. */
type Skill = readonly [name: string, description: string, text: string];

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
  readonly whenUnavailable?: HookOptions["whenUnavailable"];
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
    sharnessUrl: SHARNESS_URL,
    apiKey: API_KEY,
    whenUnavailable: behaviour.whenUnavailable ?? "refuse",
    send: sharness,
    log: () => {},
  });
  const respond = (turn: Turn) => {
    turns.push(turn.text);
    const replies = behaviour.respond?.(turn) ?? [{ text: `re: ${turn.text}` }];
    return Promise.resolve(replies);
  };
  const identity = clientIdentity();
  const network = clientNetwork(identity, (request) => front(request));
  const listed = behaviour.listed ?? [];
  const agent = hook.agent({ respond });
  const service = hook.service(company(network, agent, listed));
  const proxy = shadowProxy({
    upstream: "https://shop.internal:8443",
    conversationsPath: CONVERSATIONS,
    tasksPath: "/poppy/tasks",
    sharnessUrl: SHARNESS_URL,
    apiKey: API_KEY,
    sendUpstream: serverSend(service),
    sendSharness: sharness,
    log: () => {},
  });
  const front = behaviour.direct ? serverSend(service) : proxy;
  const client = yield* signedClient(network, identity.privateKey, DOMAIN, {
    agentId: SENDER.agent_id,
  });
  return { ...client, turns, received, skillText: adapter.skillText };
});

/** A PAP server built with the SDK that answers with `agent` and lists `skills`. */
function company(
  network: typeof fetch,
  agent: CompanyAgent,
  skills: readonly Skill[],
): CompanyService {
  const config = new CompanyConfig({
    skills,
    name: "Shop",
    domain: DOMAIN,
    scopes: [],
    scopeDescriptions: {},
    agentDescription: "Answers each message",
    oauth: false,
    operations: false,
    device: false,
    direct: false,
    feedback: false,
  });
  const contributed = {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- The installed @datalayer/reactor exports none of the types the PAP SDK declarations name, so a contribution point is untyped.
    point: CompanyAgents,
    value: agent,
    options: { id: "agent" },
  };
  const plugins = [{ name: "agent", version: "1", contributes: [contributed] }];
  return buildCompany(config, {
    fetch: network,
    assertSafeUrl: () => {},
    plugins,
  });
}

/** The PAP server as a send, with its event stream as the response body. */
function serverSend(service: CompanyService): Send {
  return (request) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const url = new URL(request.url);
        const body = yield* Effect.tryPromise(() => request.arrayBuffer());
        const { status, headers, ...answer } = yield* Effect.tryPromise(() =>
          service.handle({
            method: request.method,
            url: `${service.config.base}${url.pathname}${url.search}`,
            headers: Object.fromEntries(request.headers),
            body: new Uint8Array(body),
          }),
        );
        if (answer.stream !== undefined) {
          const stream = ReadableStream.from(answer.stream);
          return new Response(stream, { status, headers });
        }
        // A skill's text is a string, served as it is.
        return typeof answer.body === "string"
          ? new Response(answer.body, { status, headers })
          : Response.json(answer.body, { status, headers });
      }),
    );
}

/** A PAP agent's message with the text `words`. */
function agentMessage(words: string) {
  return { author: { type: "agent" as const }, text: words };
}

/** The first `count` conversation events of a client's stream, which is then closed. */
function eventsFrom(items: AsyncIterable<StreamItem>, count: number) {
  return Stream.fromAsyncIterable(items, (error) => error).pipe(
    Stream.filter((item): item is ConversationEvent => "type" in item),
    Stream.take(count),
    Stream.runCollect,
    Effect.map(Chunk.toReadonlyArray),
    Effect.orDie,
  );
}

/** The events of the page a `POST` returned. */
function eventsOf(response: ConversationResponse) {
  return "events" in response ? response.events : [];
}

/** The text of each message among `events`, in their order. */
function texts(events: readonly ConversationEvent[]) {
  return events.flatMap(({ message }) =>
    message?.text === undefined ? [] : [message.text],
  );
}
