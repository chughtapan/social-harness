/**
 * @file What the proxy of the setup skill does between a PAP client and a
 * PAP server, in shadow mode and when it enforces, as the client, the server
 * and Social Harness observe it.
 */

import type { ConversationEvent } from "@datalayer/personal-agent-protocol";
import {
  companyRequestListener,
  type Turn,
} from "@datalayer/personal-agent-protocol/server";
import { NodeContext } from "@effect/platform-node";
import { scopedLive as it } from "@effect/vitest";
import { Effect, FastCheck as fc, Fiber, Schema } from "effect";
import { expect } from "vitest";
import type { FirewallRule } from "../../firewall.js";
import {
  type ProxyMode,
  type Send,
  sessionVerifier,
} from "../../../skills/setup/references/proxy.js";
import {
  CLIENT_ID,
  CLIENT_USER,
  clientAgent,
  eventsOf,
  eventually,
  texts,
} from "../../../tests/support/pap-client.js";
import {
  API_KEY,
  company,
  CONVERSATIONS,
  DOMAIN,
  freePort,
  type Listed,
  listening,
  nodeProcess,
  proxyTo,
  recorder,
  referenceFile,
  RETURNS,
  sendToPort,
  serverSend,
  stoppedWith,
  stoppedWithoutEach,
} from "../../../tests/support/pap-server.js";
import { papSharness } from "../../../tests/support/pap-sharness.js";
import { say } from "../../norms/index.js";

const PROXY_FILE = referenceFile("proxy.ts");
const SHOP = `https://${DOMAIN}`;
const TASKS = "/poppy/tasks";
const DISCOVERY = "/.well-known/poppy.json";
const AGENT_ID = "agt_1";
const CLIENT = { iss: CLIENT_ID, sub: CLIENT_USER };
/** The Client Agent as Social Harness records the sender of its messages. */
const SENDER = { clientId: CLIENT_ID, userId: CLIENT_USER, agentId: AGENT_ID };
const SETTINGS = {
  PROXY_UPSTREAM: "https://shop.internal:8443",
  PROXY_PORT: "0",
  PROXY_PATH: CONVERSATIONS,
  SHARNESS_URL: "https://sharness.example",
  SHARNESS_PAP_API_KEY: API_KEY,
};

/** An agent that answers each message with its text or its data. */
const ECHO = {
  respond: ({ text, data }: Turn) =>
    Promise.resolve([text === undefined ? { data } : { text: `re: ${text}` }]),
};

const JsonObject = Schema.Record({ key: Schema.String, value: Schema.Unknown });

/** The text of a message that `firewall` blocks. */
const BLOCKED = "bad";

/** The feedback `firewall` gives for a blocked message. */
const FEEDBACK = ["Name a day.", "Then ask again."];

/** Blocks a message whose text is `BLOCKED`. */
const firewall: FirewallRule = {
  check: ({ content }) =>
    Effect.succeed(
      content.text === BLOCKED
        ? { type: "blocked", feedback: FEEDBACK }
        : { type: "allowed" },
    ),
};

/** The paths whose responses a proxy that enforces reads. */
const READ_ENFORCING = [CONVERSATIONS, TASKS, DISCOVERY];

/** The proxy's answer to a request that waited for Social Harness in vain. */
const UNAVAILABLE = {
  status: 503,
  body: { error: "temporarily_unavailable" },
};

const words = fc.string({ minLength: 1, maxLength: 20 });
const content = fc.oneof(
  fc.record({ text: words }),
  fc.record({ data: fc.record({ norm: fc.constant("booking"), day: words }) }),
);
const step = fc.oneof(
  fc.record({ content, wait: fc.boolean() }),
  fc.constantFrom("page" as const, "stream" as const),
);

it.prop(
  "forwards each request once as the client sent it, returns the server's own response, and copies each message once: a client message when the server accepts it and a reply when the client first reads it from a POST, a page or a stream",
  [
    fc.option(fc.constant(AGENT_ID), { nil: undefined }),
    content,
    fc.array(step, { maxLength: 6 }),
  ],
  ([agentId, opening, steps]) =>
    Effect.gen(function* () {
      const { chat, copies, client, server } = yield* world(agentId);
      const sender =
        agentId === undefined ? CLIENT : { ...CLIENT, agent_id: agentId };
      const expected: Copy[] = [];
      const seen = (found: readonly Copy[]) => {
        const known = new Set(expected.map((copy) => copy.id));
        expected.push(...found.filter((copy) => !known.has(copy.id)));
      };
      const started = yield* chat.start(opening, { requestId: "req_0" });
      const conversationId = started.conversation_id;
      seen([{ conversationId, id: "req_0", sender, message: opening }]);
      // The last message asks for a page of the whole conversation, so every reply has been read.
      const last = { content: { text: "last" }, wait: true };
      for (const [index, next] of [...steps, last].entries()) {
        if (next === "page") {
          const page = yield* chat.read(conversationId);
          seen(copiesOf(conversationId, page.events, sender));
          continue;
        }
        if (next === "stream") {
          const sent = expected.filter((copy) => copy.sender === sender);
          const events = yield* chat.stream(conversationId, 2 * sent.length);
          seen(copiesOf(conversationId, events, sender));
          continue;
        }
        const id = `req_${index + 1}`;
        const options = { requestId: id };
        const answer = yield* chat.send(
          conversationId,
          next.content,
          next.wait ? { ...options, wait: 0 } : options,
        );
        seen([{ conversationId, id, sender, message: next.content }]);
        seen(copiesOf(conversationId, eventsOf(answer), sender));
      }

      yield* eventually(() => {
        expect(copies).toEqual(expected);
      });
      expect(server.requests).toEqual(
        client.requests.map(asForwarded([CONVERSATIONS])),
      );
      expect(client.responses).toEqual(server.responses);
    }),
  { fastCheck: { numRuns: 20 } },
);

it("forwards the headers of a request except those of its own connection and the two in which only the proxy tells the server's hook anything", () =>
  Effect.gen(function* () {
    const { front, server } = yield* world(AGENT_ID);
    const headers = {
      connection: "keep-alive, x-hop",
      "keep-alive": "timeout=5",
      "x-hop": "1",
      "x-trace": "abc",
      "accept-encoding": "gzip",
      "sharness-conversation": "cnv_other",
      "sharness-feedback": "Say%20this.",
    };
    yield* Effect.tryPromise(() =>
      front(new Request(`${SHOP}/poppy/1.0.json`, { headers })),
    );

    expect(server.requests.at(-1)?.headers).toEqual({
      "x-trace": "abc",
      "accept-encoding": "gzip",
    });
  }));

it("passes each frame of a stream to the client, and copies its reply, before the server sends the next", () =>
  Effect.gen(function* () {
    const copies: unknown[] = [];
    const frames = new TransformStream<Uint8Array, Uint8Array>();
    const headers = { "content-type": "text/event-stream" };
    const streaming: Send = () =>
      Promise.resolve(new Response(frames.readable, { headers }));
    const proxy = proxyTo(streaming, recorder(copies));
    const response = yield* Effect.tryPromise(() =>
      proxy(new Request(`${SHOP}${CONVERSATIONS}/cnv_1/events`)),
    );
    const body = yield* Effect.fromNullable(response.body);
    const client = body.pipeThrough(new TextDecoderStream()).getReader();
    const server = frames.writable.getWriter();

    for (const name of ["one", "two"]) {
      const id = `msg_${name}`;
      const message = { id, role: "company", text: name };
      const event = JSON.stringify({ type: "message", message });
      const frame = `id: evt_${name}\ndata: ${event}\n\n`;
      yield* Effect.forkScoped(
        Effect.tryPromise(() => server.write(new TextEncoder().encode(frame))),
      );
      const received = yield* Effect.tryPromise(() => client.read());
      expect(received.value).toBe(frame);
      yield* eventually(() => {
        expect(copies.at(-1)).toMatchObject({ id, message: { text: name } });
      });
    }
  }));

it("answers the client while Social Harness still holds a copy, and then delivers the client message before its reply", () =>
  Effect.gen(function* () {
    const copies: unknown[] = [];
    const record = recorder(copies);
    const held = yield* Effect.makeLatch();
    const slow: Send = (request) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* held.await;
          return yield* Effect.tryPromise(() => record(request));
        }),
      );
    const { chat } = yield* world(AGENT_ID, slow);
    const page = yield* chat.start({ text: "hello" }, { wait: 0 });
    yield* held.open;

    const sender = { ...CLIENT, agent_id: AGENT_ID };
    const expected = copiesOf(page.conversation_id, eventsOf(page), sender);
    expect(expected).toMatchObject([{ sender }, { sender: "server" }]);
    yield* eventually(() => {
      expect(copies).toEqual(expected);
    });
  }));

it("gives the client the server's response and logs one line when Social Harness refuses a copy or cannot be reached", () =>
  Effect.gen(function* () {
    let asked = 0;
    const failing: Send = () => {
      asked += 1;
      return asked === 1
        ? Promise.resolve(new Response(null, { status: 503 }))
        : Promise.reject(new Error("connection refused"));
    };
    const { chat, logs, client, server } = yield* world(AGENT_ID, failing);
    const page = yield* chat.start(
      { text: "hello" },
      { requestId: "req_one", wait: 0 },
    );

    const id = page.conversation_id;
    const reply = eventsOf(page).at(-1)?.message?.id;
    yield* eventually(() => {
      expect(logs).toEqual([
        `Social Harness answered 503 for message req_one in conversation ${id}`,
        `Social Harness did not answer: connection refused for message ${reply} in conversation ${id}`,
      ]);
    });
    expect(client.responses).toEqual(server.responses);
  }));

it("sends the copy of a reply again each time a client reads it until Social Harness accepts it, and not after that", () =>
  Effect.gen(function* () {
    const attempts: unknown[] = [];
    const record = recorder(attempts);
    // Social Harness refuses the second copy it receives and cannot be reached for the third: both are of the first reply.
    const refusing: Send = (request) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const accepted = yield* Effect.tryPromise(() => record(request));
          if (attempts.length === 2) {
            return new Response(null, { status: 503 });
          }
          return attempts.length === 3
            ? yield* Effect.tryPromise(() =>
                Promise.reject(new Error("connection refused")),
              )
            : accepted;
        }),
      );
    const { chat } = yield* world(AGENT_ID, refusing);
    const started = yield* chat.start({ text: "one" }, { wait: 0 });
    const id = started.conversation_id;
    // Social Harness cannot be reached for the first read, accepts the copy on the second and has it by the third.
    yield* Effect.repeatN(chat.read(id), 2);
    const page = yield* chat.send(id, { text: "two" }, { wait: 0 });

    const sender = { ...CLIENT, agent_id: AGENT_ID };
    const [sent, reply, ...later] = copiesOf(id, eventsOf(page), sender);
    expect(later).toHaveLength(2);
    // Copies of one conversation arrive in order, so the later exchange closes the list.
    yield* eventually(() => {
      expect(attempts).toEqual([sent, reply, reply, reply, ...later]);
    });
  }));

it("copies only an agent's messages with either text or data: a message with both, a request to close and the state event it leaves are forwarded and not copied", () =>
  Effect.gen(function* () {
    const { chat, copies } = yield* world(AGENT_ID);
    const sender = { ...CLIENT, agent_id: AGENT_ID };
    const closed = yield* chat.start({ text: "one" });
    const both = { text: "two", data: { day: "monday" } };
    yield* chat.send(closed.conversation_id, both, { wait: 0 });
    yield* chat.close(closed.conversation_id);
    const page = yield* chat.read(closed.conversation_id);
    const next = yield* chat.start({ text: "three" }, { wait: 0 });

    expect(page.events.map((event) => event.type)).toContain("state");
    expect(texts(page.events)).toEqual(["one", "re: one", "two", "re: two"]);
    const expected = [
      ...copiesOf(closed.conversation_id, page.events, sender),
      ...copiesOf(next.conversation_id, eventsOf(next), sender),
    ];
    expect(expected.map((copy) => copy.message)).toEqual(
      ["one", "re: one", "re: two", "three", "re: three"].map((text) => ({
        text,
      })),
    );
    yield* eventually(() => {
      expect(copies).toEqual(expected);
    });
  }));

it("in shadow mode, gives the client the server's own discovery document, tasks response and answer to a request for a skill of Social Harness", () =>
  Effect.gen(function* () {
    const { skills, front, client, server } = yield* world(AGENT_ID);
    const read = yield* skills;
    const norms = new Request(`${SHOP}/pap/skills/norms/SKILL.md`);
    yield* Effect.tryPromise(() => front(norms));

    expect(read).toEqual([{ name: RETURNS[0], text: RETURNS[2] }]);
    expect(server.requests).toEqual(client.requests);
    expect(client.responses).toEqual(server.responses);
  }));

it("when it enforces, lists the server's own skills and then the norms skill to a client that follows the discovery document to the tasks endpoint, and serves the skill's text at its URL, whether the server lists skills, only other tasks or has no tasks endpoint", () =>
  Effect.gen(function* () {
    const sharness = yield* papSharness(API_KEY);
    const excluded = { task: "Cancel an order" };
    const servers: Listed[] = [
      { skills: [RETURNS] },
      { excludedTasks: [excluded] },
      {},
    ];
    for (const listed of servers) {
      const { skills, client, server } = yield* world(AGENT_ID, sharness.send, {
        listed,
        mode: "client-enforcement",
      });
      const read = yield* skills;

      const own = (listed.skills ?? []).map(([name, , text]) => ({
        name,
        text,
      }));
      expect(read).toEqual([
        ...own,
        { name: "norms", text: sharness.skillText },
      ]);
      const tasks = { endpoint: `${SHOP}${TASKS}` };
      expect(bodyAt(client, DISCOVERY)).toEqual({
        ...bodyAt(server, DISCOVERY),
        tasks,
      });
      expect(bodyAt(client, TASKS)).toMatchObject(
        listed.excludedTasks === undefined
          ? {}
          : { excluded_tasks: [excluded] },
      );
    }
  }));

it("when it enforces, gives the client the server's own tasks response and logs one line when Social Harness cannot be reached for its skills", () =>
  Effect.gen(function* () {
    const unreachable: Send = () =>
      Promise.reject(new Error("connection refused"));
    const { skills, logs, client, server } = yield* world(
      AGENT_ID,
      unreachable,
      { mode: "client-enforcement" },
    );
    const read = yield* skills;

    expect(read).toEqual([{ name: RETURNS[0], text: RETURNS[2] }]);
    expect(client.responses).toEqual(server.responses);
    expect(logs).toEqual([
      "Social Harness did not answer: connection refused for the skills it lists",
    ]);
  }));

it("when it enforces, holds a client message until Social Harness allows it, then forwards it as the client sent it, and sends the messages of one conversation in order under one ID with the sender its Session names", () =>
  Effect.gen(function* () {
    const sharness = yield* papSharness(API_KEY);
    const allowed = yield* Effect.makeLatch();
    let asked = 0;
    const held: Send = (request) =>
      Effect.runPromise(
        Effect.gen(function* () {
          asked += 1;
          yield* allowed.await;
          return yield* Effect.tryPromise(() => sharness.send(request));
        }),
      );
    const { chat, client, server } = yield* world(AGENT_ID, held, {
      mode: "client-enforcement",
    });
    const starting = yield* Effect.fork(
      chat.start({ text: "one" }, { requestId: "req_one", wait: 0 }),
    );
    yield* eventually(() => {
      expect(asked).toBe(1);
    });
    expect(posted(server)).toEqual([]);
    yield* allowed.open;
    const started = yield* Fiber.join(starting);
    const id = started.conversation_id;
    const page = yield* chat.send(id, { text: "two" }, { wait: 0 });

    const exchanged = yield* sharness.exchanged(4);
    expect(exchanged).toMatchObject([
      { id: "req_one", sender: SENDER, fields: say("one"), result: "allowed" },
      { sender: "server", fields: say("re: one"), result: "allowed" },
      { sender: SENDER, fields: say("two"), result: "allowed" },
      { sender: "server", fields: say("re: two"), result: "allowed" },
    ]);
    expect(new Set(exchanged.map((sent) => sent.conversationId)).size).toBe(1);
    expect(texts(eventsOf(page))).toContain("re: two");
    expect(server.requests).toEqual(
      client.requests.map(asForwarded(READ_ENFORCING)),
    );
    expect(client.responses).toEqual(server.responses);
  }));

it("in client-enforcement mode, keeps a blocked message from the server and answers the client with 422 and the feedback, for a first message, for the same request sent again and for a later message", () =>
  Effect.gen(function* () {
    const sharness = yield* papSharness(API_KEY, { firewall });
    const { chat, client, server } = yield* world(AGENT_ID, sharness.send, {
      mode: "client-enforcement",
    });
    const blocked = {
      status: 422,
      body: {
        error: "message_blocked",
        error_description: FEEDBACK.join("\n"),
      },
    };
    yield* Effect.flip(chat.start({ text: BLOCKED }, { requestId: "req_bad" }));
    expect(answered(client)).toEqual(blocked);
    yield* Effect.flip(chat.start({ text: BLOCKED }, { requestId: "req_bad" }));
    expect(answered(client)).toEqual(blocked);
    expect(yield* sharness.exchanged(1)).toMatchObject([
      { id: "req_bad", result: "blocked" },
    ]);

    const started = yield* chat.start({ text: "one" }, { wait: 0 });
    yield* Effect.flip(chat.send(started.conversation_id, { text: BLOCKED }));
    expect(answered(client)).toEqual(blocked);
    const page = yield* chat.read(started.conversation_id);
    expect(texts(page.events)).toEqual(["one", "re: one"]);
    expect(posted(server)).toHaveLength(1);
  }));

it("when it enforces, answers 400 with invalid_session to a message whose Session JWT was signed for another request, and sends it to neither Social Harness nor the server", () =>
  Effect.gen(function* () {
    const sharness = yield* papSharness(API_KEY);
    const { chat, client, front, server } = yield* world(
      AGENT_ID,
      sharness.send,
      { mode: "client-enforcement" },
    );
    const started = yield* chat.start({ text: "one" }, { wait: 0 });
    const session = client.requests.at(-1)?.headers["poppy-session"] ?? "";
    const forged = new Request(
      `${SHOP}${CONVERSATIONS}/${started.conversation_id}/messages`,
      {
        method: "POST",
        headers: { "poppy-session": session, "poppy-version": "1.0" },
        body: JSON.stringify({
          id: "req_forged",
          message: { author: { type: "agent" }, text: "two" },
        }),
      },
    );
    const response = yield* Effect.tryPromise(() => front(forged));
    const body: unknown = yield* Effect.tryPromise(() => response.json());

    expect(response.status).toBe(400);
    expect(body).toMatchObject({ error: "invalid_session" });
    const exchanged = yield* sharness.exchanged(2);
    expect(exchanged.map(({ fields }) => fields.text)).toEqual([
      "one",
      "re: one",
    ]);
    expect(posted(server)).toHaveLength(1);
  }));

it("when it enforces, answers 400 with invalid_request to a message Social Harness does not take, one a person wrote or one with both text and data, and sends it to neither Social Harness nor the server", () =>
  Effect.gen(function* () {
    const sharness = yield* papSharness(API_KEY);
    const { front, server } = yield* world(AGENT_ID, sharness.send, {
      mode: "client-enforcement",
    });
    const refused = [
      { author: { type: "human" }, text: "one" },
      { author: { type: "agent" }, text: "one", data: { day: "monday" } },
    ];
    for (const message of refused) {
      const written = new Request(SHOP + CONVERSATIONS, {
        method: "POST",
        body: JSON.stringify({ id: "req_refused", message }),
      });
      const response = yield* Effect.tryPromise(() => front(written));
      const body: unknown = yield* Effect.tryPromise(() => response.json());

      expect(response.status).toBe(400);
      expect(body).toMatchObject({ error: "invalid_request" });
    }
    expect(yield* sharness.exchanged(0)).toEqual([]);
    expect(posted(server)).toEqual([]);
  }));

it("when it enforces, keeps a message from the server and answers 503 when Social Harness gives no result, and logs one line", () =>
  Effect.gen(function* () {
    const away: Send = () =>
      Promise.resolve(new Response(null, { status: 503 }));
    const { chat, client, logs, server } = yield* world(AGENT_ID, away, {
      mode: "client-enforcement",
    });
    yield* Effect.flip(chat.start({ text: "one" }, { requestId: "req_one" }));

    expect(answered(client)).toEqual(UNAVAILABLE);
    expect(client.responses.at(-1)?.headers["retry-after"]).toBe("1");
    expect(posted(server)).toEqual([]);
    expect(logs).toHaveLength(1);
  }));

it("when it enforces, answers a first message with 503 until Social Harness knows the conversation by the server's ID, and then with the server's own response to the same request sent again", () =>
  Effect.gen(function* () {
    const sharness = yield* papSharness(API_KEY);
    let refused = false;
    // Social Harness cannot be reached for the first alias it is given.
    const once: Send = (request) => {
      const names = new URL(request.url).pathname === "/pap/conversations";
      if (!names || refused) {
        return sharness.send(request);
      }
      refused = true;
      return Promise.reject(new Error("connection refused"));
    };
    const { chat, client } = yield* world(AGENT_ID, once, {
      mode: "client-enforcement",
    });
    const first = { requestId: "req_one", wait: 0 };
    yield* Effect.flip(chat.start({ text: "one" }, first));
    expect(answered(client)).toEqual(UNAVAILABLE);
    const started = yield* chat.start({ text: "one" }, first);
    yield* chat.send(started.conversation_id, { text: "two" }, { wait: 0 });

    const exchanged = yield* sharness.exchanged(4);
    expect(exchanged.map(({ fields }) => fields.text)).toEqual([
      "one",
      "re: one",
      "two",
      "re: two",
    ]);
    expect(new Set(exchanged.map((sent) => sent.conversationId)).size).toBe(1);
  }));

it("in full-enforcement mode, tells the server's hook the ID Social Harness knows a conversation by, with the message that starts it and no other, and forwards a blocked message with its feedback", () =>
  Effect.gen(function* () {
    const sharness = yield* papSharness(API_KEY, { firewall });
    const { chat, server } = yield* world(AGENT_ID, sharness.send, {
      mode: "full-enforcement",
    });
    const started = yield* chat.start({ text: "one" }, { wait: 0 });
    yield* chat.send(started.conversation_id, { text: BLOCKED }, { wait: 0 });

    const [first, second] = yield* sharness.exchanged(2);
    expect(second).toMatchObject({
      conversationId: first?.conversationId,
      result: "blocked",
    });
    const told = posted(server).map(({ headers }) => ({
      conversation: headers["sharness-conversation"],
      feedback: headers["sharness-feedback"],
    }));
    expect(told).toEqual([
      { conversation: first?.conversationId, feedback: undefined },
      {
        conversation: undefined,
        feedback: encodeURIComponent(FEEDBACK.join("\n")),
      },
    ]);
  }));

it("names the environment variable that is not set and stops", () =>
  Effect.gen(function* () {
    const stopped = yield* stoppedWithoutEach(PROXY_FILE, SETTINGS);

    expect(stopped).toEqual(
      Object.keys(SETTINGS).map((name) => ({
        errors: `Set ${name}. The top of proxy.ts says what it holds.\n`,
        exitCode: 1,
      })),
    );
  }).pipe(Effect.provide(NodeContext.layer)));

it("names the modes and stops when PROXY_MODE holds none of them", () =>
  Effect.gen(function* () {
    const settings = { ...SETTINGS, PROXY_MODE: "enforcement" };
    const stopped = yield* stoppedWith(PROXY_FILE, settings);

    expect(stopped).toEqual({
      errors:
        "Set PROXY_MODE to shadow, client-enforcement or full-enforcement.\n",
      exitCode: 1,
    });
  }).pipe(Effect.provide(NodeContext.layer)));

it("when it enforces, adds the norms skill at the tasks endpoint the server's discovery document names, which a proxy that has seen no request reads from the server, when the endpoint is not beside the conversations path", () =>
  Effect.gen(function* () {
    const sharness = yield* papSharness(API_KEY);
    const { skills, restart } = yield* world(AGENT_ID, sharness.send, {
      conversationsPath: "/elsewhere/conversations",
      mode: "client-enforcement",
    });
    restart();
    const read = yield* skills;

    expect(read).toEqual([
      { name: RETURNS[0], text: RETURNS[2] },
      { name: "norms", text: sharness.skillText },
    ]);
  }));

it("runs under Node as its environment configures it, between a client and a server on sockets, and keeps the Host the client named", () =>
  Effect.gen(function* () {
    const copies: unknown[] = [];
    const hosts = new Set<string | undefined>();
    const sharnessPort = yield* listening((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const copy: unknown = JSON.parse(Buffer.concat(chunks).toString());
        copies.push({ key: request.headers.authorization, copy });
        response.end("{}");
      });
    });
    const proxyPort = yield* freePort;
    const client = clientAgent(sendToPort(proxyPort, DOMAIN));
    const serve = companyRequestListener(company(client.network, ECHO));
    const upstreamPort = yield* listening((request, response) => {
      hosts.add(request.headers.host);
      serve(request, response);
    });
    const settings = {
      ...SETTINGS,
      PROXY_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
      PROXY_PORT: String(proxyPort),
      SHARNESS_URL: `http://127.0.0.1:${sharnessPort}`,
    };
    yield* nodeProcess(PROXY_FILE, settings, "listening");
    const { chat } = yield* client.connect(DOMAIN, {
      agentId: AGENT_ID,
    });
    const { conversation_id: id } = yield* chat.start({ text: "hello" });
    const streamed = yield* chat.stream(id, 2);

    const key = `Bearer ${API_KEY}`;
    const sender = { ...CLIENT, agent_id: AGENT_ID };
    const expected = copiesOf(id, streamed, sender).map((copy) => ({
      key,
      copy,
    }));
    expect(expected).toHaveLength(2);
    yield* eventually(() => {
      expect(copies).toEqual(expected);
    });
    expect(hosts).toEqual(new Set([DOMAIN]));
  }).pipe(Effect.provide(NodeContext.layer)));

/**
 * A PAP server, a signed PAP client and Social Harness in memory. The client
 * reaches the server through the proxy, by `front`. `client` and `server`
 * hold what crossed each side of the proxy, `copies` what Social Harness
 * received unless `sharness` answers in its place. `restart` puts a new
 * proxy, which has seen no request, in place of the first.
 */
const world = Effect.fn("world")(function* (
  agentId?: string,
  sharness?: Send,
  setup: Setup = {},
) {
  const copies: unknown[] = [];
  const logs: string[] = [];
  const client: Traffic = { requests: [], responses: [] };
  const server: Traffic = { requests: [], responses: [] };
  const front = watched((request) => running.proxy(request), client);
  const agent = clientAgent(front);
  const listed = setup.listed ?? { skills: [RETURNS] };
  const upstream = serverSend(company(agent.network, ECHO, listed));
  const mode: ProxyMode =
    setup.mode === undefined
      ? { mode: "shadow" }
      : {
          mode: setup.mode,
          verifySession: yield* Effect.tryPromise(() =>
            sessionVerifier(agent.network),
          ),
        };
  const started = () =>
    proxyTo(watched(upstream, server), sharness ?? recorder(copies), mode, {
      conversationsPath: setup.conversationsPath ?? CONVERSATIONS,
      log: (line) => logs.push(line),
    });
  const running = { proxy: started() };
  const restart = () => {
    running.proxy = started();
  };
  const connected = yield* agent.connect(
    DOMAIN,
    agentId === undefined ? {} : { agentId },
  );
  return { ...connected, front, restart, copies, logs, client, server };
});

/** How one world's server and proxy are set up. */
interface Setup {
  /** What the server lists at its tasks endpoint. Without it, the `returns` skill. */
  readonly listed?: Listed;
  /** The conversations path the proxy is given. Without it, the server's own. */
  readonly conversationsPath?: string;
  /** The mode in which the proxy enforces. Without it, shadow mode. */
  readonly mode?: "client-enforcement" | "full-enforcement";
}

/** The requests among `traffic` that send a message. */
function posted(traffic: Traffic) {
  return traffic.requests.filter((request) => request.method === "POST");
}

/** The status and JSON body of the last response among `traffic`. */
function answered(traffic: Traffic) {
  const last = traffic.responses.at(-1);
  const body: unknown = JSON.parse(last?.body ?? "{}");
  return { status: last?.status, body };
}

/** The requests and responses that crossed one side of the proxy. */
interface Traffic {
  readonly requests: Seen[];
  readonly responses: Seen[];
}

/** One request or response as a side of the proxy saw it. */
interface Seen {
  readonly status?: number;
  readonly method?: string;
  readonly target?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** The JSON object in the body of the last response to a request for `path` among `traffic`. */
function bodyAt(traffic: Traffic, path: string) {
  const index = traffic.requests.findLastIndex(
    (request) => request.target === path,
  );
  const body: unknown = JSON.parse(traffic.responses[index]?.body ?? "{}");
  return Schema.decodeUnknownSync(JsonObject)(body);
}

/** A send that passes each request to `next` and keeps what went each way. */
function watched(next: Send, traffic: Traffic): Send {
  return (request) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const url = new URL(request.url);
        const sent = yield* Effect.tryPromise(() => request.clone().text());
        traffic.requests.push({
          method: request.method,
          target: url.pathname + url.search,
          headers: Object.fromEntries(request.headers),
          body: sent,
        });
        const response = yield* Effect.tryPromise(() => next(request));
        const body = yield* Effect.tryPromise(() => response.text());
        const headers = Object.fromEntries(response.headers);
        traffic.responses.push({ status: response.status, headers, body });
        return new Response(body, response);
      }),
    );
}

/** A request as the proxy forwards it: one under `read`, the paths whose responses the proxy reads, asks for an uncompressed response. */
function asForwarded(read: readonly string[]) {
  return (request: Seen): Seen => {
    if (!read.some((path) => request.target?.startsWith(path) === true)) {
      return request;
    }
    const headers = { ...request.headers, "accept-encoding": "identity" };
    return { ...request, headers };
  };
}

/** The copies Social Harness receives for the messages among `events` that have either text or data, in their order, with the client's as from `sender`. */
function copiesOf(
  conversationId: string,
  events: readonly ConversationEvent[],
  sender: object,
): Copy[] {
  return events.flatMap(({ message }) => {
    if (message === undefined) {
      return [];
    }
    const { id, role, text, data } = message;
    if (text !== undefined && data !== undefined) {
      return [];
    }
    const content = text === undefined ? { data } : { text };
    const from = role === "company" ? "server" : sender;
    return [{ conversationId, id, sender: from, message: content }];
  });
}

/** One body Social Harness is expected to receive. */
interface Copy {
  readonly conversationId: string;
  readonly id?: string;
  readonly sender: object | string;
  readonly message: object;
}
