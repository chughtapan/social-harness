/**
 * @file What the shadow proxy of the setup skill does between a PAP client
 * and a PAP server, as the client, the server and Social Harness observe it.
 */

import type {
  ConversationEvent,
  ConversationResponse,
  StreamItem,
} from "@datalayer/personal-agent-protocol";
import {
  buildCompany,
  CompanyAgents,
  CompanyConfig,
  companyRequestListener,
  type CompanyService,
  type Turn,
} from "@datalayer/personal-agent-protocol/server";
import { Command } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { scopedLive as it } from "@effect/vitest";
import { Chunk, Effect, FastCheck as fc, Schema, Stream } from "effect";
// eslint-disable-next-line agent-code-guard/prefer-effect-platform -- The PAP SDK serves a company as a node:http request listener.
import { createServer, type RequestListener } from "node:http";
import { fileURLToPath } from "node:url";
import { expect, vi } from "vitest";
import {
  type Send,
  sendOverHttp,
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

const PROXY_FILE = fileURLToPath(
  new URL("../../../skills/setup/references/proxy.ts", import.meta.url),
);
const DOMAIN = "shop.example";
const SHOP = `https://${DOMAIN}`;
const UPSTREAM = "https://shop.internal:8443";
const CONVERSATIONS = "/poppy/conversations";
const TASKS = "/poppy/tasks";
const DISCOVERY = "/.well-known/poppy.json";
const RETURNS: Skill = ["returns", "How to return an order.", "# Returns\n"];
const API_KEY = "shared-server-key";
const AGENT_ID = "agt_1";
const CLIENT = { iss: CLIENT_ID, sub: CLIENT_USER };
const SETTINGS = {
  PROXY_UPSTREAM: "https://shop.internal:8443",
  PROXY_PORT: "0",
  PROXY_PATH: CONVERSATIONS,
  SHARNESS_URL: "https://sharness.example",
  SHARNESS_PAP_API_KEY: API_KEY,
};

const JsonObject = Schema.Record({ key: Schema.String, value: Schema.Unknown });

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
      const { conversations, session, endpoint, copies, client, server } =
        yield* world(agentId);
      const sender =
        agentId === undefined ? CLIENT : { ...CLIENT, agent_id: agentId };
      const expected: Copy[] = [];
      const seen = (found: readonly Copy[]) => {
        const known = new Set(expected.map((copy) => copy.id));
        expected.push(...found.filter((copy) => !known.has(copy.id)));
      };
      const started = yield* Effect.tryPromise(() =>
        conversations.start(endpoint, agentMessage(opening), {
          session,
          requestId: "req_0",
        }),
      );
      const conversationId = started.conversation_id;
      seen([{ conversationId, id: "req_0", sender, message: opening }]);
      // The last message asks for a page of the whole conversation, so every reply has been read.
      const last = { content: { text: "last" }, wait: true };
      for (const [index, next] of [...steps, last].entries()) {
        if (next === "page") {
          const page = yield* Effect.tryPromise(() =>
            conversations.readEvents(endpoint, conversationId, { session }),
          );
          seen(copiesOf(conversationId, page.events, sender));
          continue;
        }
        if (next === "stream") {
          const sent = expected.filter((copy) => copy.sender === sender);
          const events = yield* eventsFrom(
            conversations.stream(endpoint, conversationId, { session }),
            2 * sent.length,
          );
          seen(copiesOf(conversationId, events, sender));
          continue;
        }
        const id = `req_${index + 1}`;
        const options = { session, requestId: id };
        const answer = yield* Effect.tryPromise(() =>
          conversations.send(
            endpoint,
            conversationId,
            agentMessage(next.content),
            next.wait ? { ...options, wait: 0 } : options,
          ),
        );
        seen([{ conversationId, id, sender, message: next.content }]);
        seen(copiesOf(conversationId, eventsOf(answer), sender));
      }

      yield* eventually(() => {
        expect(copies).toEqual(expected);
      });
      expect(server.requests).toEqual(client.requests.map(asForwarded));
      expect(client.responses).toEqual(server.responses);
    }),
  { fastCheck: { numRuns: 20 } },
);

it("forwards the headers of a request except those of its own connection", () =>
  Effect.gen(function* () {
    const { proxy, server } = yield* world(AGENT_ID);
    const headers = {
      connection: "keep-alive, x-hop",
      "keep-alive": "timeout=5",
      "x-hop": "1",
      "x-trace": "abc",
      "accept-encoding": "gzip",
    };
    yield* Effect.tryPromise(() =>
      proxy(new Request(`${SHOP}/poppy/1.0.json`, { headers })),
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
    const proxy = shadowProxy({
      upstream: UPSTREAM,
      conversationsPath: CONVERSATIONS,
      sharnessUrl: SETTINGS.SHARNESS_URL,
      apiKey: API_KEY,
      sendUpstream: () =>
        Promise.resolve(new Response(frames.readable, { headers })),
      sendSharness: recorder(copies),
      skillTimeoutMs: 3000,
      log: () => {},
    });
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
    const { conversations, session, endpoint } = yield* world(AGENT_ID, slow);
    const page = yield* Effect.tryPromise(() =>
      conversations.start(endpoint, agentMessage({ text: "hello" }), {
        session,
        wait: 0,
      }),
    );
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
    const { conversations, session, endpoint, logs, client, server } =
      yield* world(AGENT_ID, failing);
    const page = yield* Effect.tryPromise(() =>
      conversations.start(endpoint, agentMessage({ text: "hello" }), {
        session,
        requestId: "req_one",
        wait: 0,
      }),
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
    const { conversations, session, endpoint } = yield* world(
      AGENT_ID,
      refusing,
    );
    const started = yield* Effect.tryPromise(() =>
      conversations.start(endpoint, agentMessage({ text: "one" }), {
        session,
        wait: 0,
      }),
    );
    const id = started.conversation_id;
    // Social Harness cannot be reached for the first read, accepts the copy on the second and has it by the third.
    yield* Effect.repeatN(
      Effect.tryPromise(() =>
        conversations.readEvents(endpoint, id, { session }),
      ),
      2,
    );
    const page = yield* Effect.tryPromise(() =>
      conversations.send(endpoint, id, agentMessage({ text: "two" }), {
        session,
        wait: 0,
      }),
    );

    const sender = { ...CLIENT, agent_id: AGENT_ID };
    const [sent, reply, ...later] = copiesOf(id, eventsOf(page), sender);
    expect(later).toHaveLength(2);
    // Copies of one conversation arrive in order, so the later exchange closes the list.
    yield* eventually(() => {
      expect(attempts).toEqual([sent, reply, reply, reply, ...later]);
    });
  }));

it("copies only messages: a request to close and the state event it leaves are forwarded and not copied", () =>
  Effect.gen(function* () {
    const { conversations, session, endpoint, copies } = yield* world(AGENT_ID);
    const sender = { ...CLIENT, agent_id: AGENT_ID };
    const closed = yield* Effect.tryPromise(() =>
      conversations.start(endpoint, agentMessage({ text: "one" }), { session }),
    );
    yield* Effect.tryPromise(() =>
      conversations.close(endpoint, closed.conversation_id, { session }),
    );
    const page = yield* Effect.tryPromise(() =>
      conversations.readEvents(endpoint, closed.conversation_id, { session }),
    );
    const next = yield* Effect.tryPromise(() =>
      conversations.start(endpoint, agentMessage({ text: "two" }), {
        session,
        wait: 0,
      }),
    );

    expect(page.events.map((event) => event.type)).toContain("state");
    const expected = [
      ...copiesOf(closed.conversation_id, page.events, sender),
      ...copiesOf(next.conversation_id, eventsOf(next), sender),
    ];
    yield* eventually(() => {
      expect(copies).toEqual(expected);
    });
  }));

it("lists the server's own skills and then the norms skill to a client that follows the discovery document to the tasks endpoint, and serves the skill's text at its URL, whether the server lists skills, only other tasks or has no tasks endpoint", () =>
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

it("gives the client the server's own tasks response and logs one line when Social Harness cannot be reached for its skills", () =>
  Effect.gen(function* () {
    const unreachable: Send = () =>
      Promise.reject(new Error("connection refused"));
    const { skills, logs, client, server } = yield* world(
      AGENT_ID,
      unreachable,
    );
    const read = yield* skills;

    expect(read).toEqual([{ name: RETURNS[0], text: RETURNS[2] }]);
    expect(client.responses).toEqual(server.responses);
    expect(logs).toEqual([
      "Social Harness did not answer: connection refused for the skills it lists",
    ]);
  }));

it("names the environment variable that is not set and stops", () =>
  Effect.gen(function* () {
    for (const name of Object.keys(SETTINGS)) {
      const command = Command.make(process.execPath, PROXY_FILE).pipe(
        Command.env({ ...SETTINGS, [name]: "" }),
      );
      const started = yield* Command.start(command);
      const errors = yield* started.stderr.pipe(
        Stream.decodeText(),
        Stream.mkString,
      );

      expect(errors).toBe(
        `Set ${name}. The top of proxy.ts says what it holds.\n`,
      );
      expect(yield* started.exitCode).toBe(1);
    }
  }).pipe(Effect.provide(NodeContext.layer)));

it("gives the client the server's own tasks response when Social Harness accepts the request for its skills and never answers", () =>
  Effect.gen(function* () {
    const silent: Send = ({ signal }) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      signal.addEventListener("abort", () => {
        reject(new Error("timed out"));
      });
      return promise;
    };
    const { skills, logs, client, server } = yield* world(AGENT_ID, silent, {
      skillTimeoutMs: 50,
    });
    const read = yield* skills;

    expect(read).toEqual([{ name: RETURNS[0], text: RETURNS[2] }]);
    expect(client.responses).toEqual(server.responses);
    expect(logs).toEqual([
      "Social Harness did not answer: timed out for the skills it lists",
    ]);
  }));

it("adds the norms skill at the tasks endpoint the server's discovery document names, which a proxy that has seen no request reads from the server, when the endpoint is not beside the conversations path", () =>
  Effect.gen(function* () {
    const sharness = yield* papSharness(API_KEY);
    const { skills, restart } = yield* world(AGENT_ID, sharness.send, {
      conversationsPath: "/elsewhere/conversations",
    });
    restart();
    const read = yield* skills;

    expect(read).toEqual([
      { name: RETURNS[0], text: RETURNS[2] },
      { name: "norms", text: sharness.skillText },
    ]);
  }));

it("lets a client discover the norms skill and read its text when it runs under Node as its environment configures it, in front of a server with no tasks endpoint", () =>
  Effect.gen(function* () {
    const sharness = yield* papSharness(API_KEY);
    const { network, identity } = yield* proxyProcess(sharness.port);
    const { skills } = yield* signedClient(
      network,
      identity.privateKey,
      DOMAIN,
    );

    expect(yield* skills).toEqual([
      { name: "norms", text: sharness.skillText },
    ]);
  }).pipe(Effect.provide(NodeContext.layer)));

it("runs under Node as its environment configures it, between a client and a server on sockets, and keeps the Host the client named", () =>
  Effect.gen(function* () {
    const copies: unknown[] = [];
    const sharnessPort = yield* listening((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const copy: unknown = JSON.parse(Buffer.concat(chunks).toString());
        copies.push({ key: request.headers.authorization, copy });
        response.end("{}");
      });
    });
    const { network, identity, hosts } = yield* proxyProcess(sharnessPort);
    const { conversations, session, endpoint } = yield* signedClient(
      network,
      identity.privateKey,
      DOMAIN,
      { agentId: AGENT_ID },
    );
    const { conversation_id: id } = yield* Effect.tryPromise(() =>
      conversations.start(endpoint, agentMessage({ text: "hello" }), {
        session,
      }),
    );
    const streamed = yield* eventsFrom(
      conversations.stream(endpoint, id, { session }),
      2,
    );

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
    expect(hosts).toEqual(new Set(["shop.example"]));
  }).pipe(Effect.provide(NodeContext.layer)));

/**
 * The proxy as a process of its own, started with `node proxy.ts`, in front
 * of a PAP server on a socket, with `sharness` at `sharnessPort`. `network`
 * reaches the proxy for a client with `identity`, and `hosts` holds each
 * `Host` the server received.
 */
const proxyProcess = Effect.fn("proxyProcess")(function* (
  sharnessPort: number,
) {
  const hosts = new Set<string | undefined>();
  const identity = clientIdentity();
  const proxyPort = yield* Effect.scoped(listening(() => {}));
  const network = clientNetwork(identity, (request) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const url = new URL(request.url);
        const body = yield* Effect.tryPromise(() => request.arrayBuffer());
        const headers = new Headers(request.headers);
        headers.set("host", "shop.example");
        const address = `http://127.0.0.1:${proxyPort}${url.pathname}${url.search}`;
        const { method } = request;
        const sent = body.byteLength === 0 ? null : body;
        return yield* Effect.tryPromise(() =>
          sendOverHttp(new Request(address, { method, headers, body: sent })),
        );
      }),
    ),
  );
  const serve = companyRequestListener(echoCompany(network));
  const upstreamPort = yield* listening((request, response) => {
    hosts.add(request.headers.host);
    serve(request, response);
  });
  const command = Command.make(process.execPath, PROXY_FILE).pipe(
    Command.env({
      ...SETTINGS,
      PROXY_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
      PROXY_PORT: String(proxyPort),
      SHARNESS_URL: `http://127.0.0.1:${sharnessPort}`,
    }),
  );
  const started = yield* Command.start(command);
  yield* started.stderr.pipe(
    Stream.decodeText(),
    Stream.takeUntil((line) => line.includes("listening")),
    Stream.runDrain,
  );
  return { network, identity, hosts };
});

/** How one world's server and proxy are set up. */
interface Setup {
  /** What the server lists at its tasks endpoint. Without it, the `returns` skill. */
  readonly listed?: Listed;
  /** The conversations path the proxy is given. Without it, the server's own. */
  readonly conversationsPath?: string;
  /** How long the proxy waits for the skills of Social Harness. */
  readonly skillTimeoutMs?: number;
}

/**
 * A PAP server, a signed PAP client and Social Harness in memory. The client
 * reaches the server through the shadow proxy. `client` and `server` hold
 * what crossed each side of the proxy, `copies` what Social Harness received
 * unless `sharness` answers in its place. `restart` puts a new proxy, which
 * has seen no request, in place of the first.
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
  const identity = clientIdentity();
  const network = clientNetwork(identity, (request) => throughProxy(request));
  const listed = setup.listed ?? { skills: [RETURNS] };
  const company = companySend(echoCompany(network, listed));
  const started = () =>
    shadowProxy({
      upstream: UPSTREAM,
      conversationsPath: setup.conversationsPath ?? CONVERSATIONS,
      sharnessUrl: SETTINGS.SHARNESS_URL,
      apiKey: API_KEY,
      sendUpstream: watched(company, server),
      sendSharness: sharness ?? recorder(copies),
      skillTimeoutMs: setup.skillTimeoutMs ?? 3000,
      log: (line) => logs.push(line),
    });
  const running = { proxy: started() };
  const restart = () => {
    running.proxy = started();
  };
  const throughProxy = watched((request) => running.proxy(request), client);
  const agent = yield* signedClient(
    network,
    identity.privateKey,
    DOMAIN,
    agentId === undefined ? {} : { agentId },
  );
  const { proxy } = running;
  return { ...agent, proxy, restart, copies, logs, client, server };
});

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

/** A request as the proxy forwards it: one whose response the proxy reads asks for an uncompressed response. */
function asForwarded(request: Seen): Seen {
  const read = [CONVERSATIONS, TASKS, DISCOVERY].some(
    (path) => request.target?.startsWith(path) === true,
  );
  if (!read) {
    return request;
  }
  const headers = { ...request.headers, "accept-encoding": "identity" };
  return { ...request, headers };
}

/** Answers every copy at once with an allowed result, and keeps it. */
function recorder(copies: unknown[]): Send {
  return (request) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const copy: unknown = yield* Effect.tryPromise(() => request.json());
        copies.push(copy);
        return Response.json({ type: "allowed" });
      }),
    );
}

/** A skill as the SDK takes it: its name, its description and its text. */
type Skill = readonly [name: string, description: string, text: string];

/** What a PAP server lists at its tasks endpoint. With nothing to list it has no tasks endpoint. */
interface Listed {
  readonly skills?: readonly Skill[];
  readonly excludedTasks?: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

/** A PAP server built with the SDK that answers each message with its text or its data, and lists `listed`. */
function echoCompany(
  network: typeof fetch,
  listed: Listed = {},
): CompanyService {
  const config = new CompanyConfig({
    ...listed,
    name: "Shop",
    domain: DOMAIN,
    scopes: [],
    scopeDescriptions: {},
    agentDescription: "Repeats each message",
    oauth: false,
    operations: false,
    device: false,
    direct: false,
    feedback: false,
  });
  const respond = ({ text, data }: Turn) =>
    Promise.resolve([text === undefined ? { data } : { text: `re: ${text}` }]);
  /* eslint-disable @typescript-eslint/no-unsafe-assignment -- The installed @datalayer/reactor exports none of the types the PAP SDK declarations name, so a contribution point is untyped. */
  const agent = {
    point: CompanyAgents,
    value: { respond },
    options: { id: "agent" },
  };
  /* eslint-enable @typescript-eslint/no-unsafe-assignment -- The code below uses typed values only. */
  const plugins = [{ name: "echo", version: "1", contributes: [agent] }];
  return buildCompany(config, {
    fetch: network,
    assertSafeUrl: () => {},
    plugins,
  });
}

/** The PAP server as a send, with its event stream as the response body. */
function companySend(service: CompanyService): Send {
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

/** A PAP agent's message with `content`. */
function agentMessage(
  content: { text: string } | { data: Readonly<Record<string, unknown>> },
) {
  return { author: { type: "agent" as const }, ...content };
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

/** The copies Social Harness receives for the messages among `events`, in their order, with the client's as from `sender`. */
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

/** Waits until `assertion` passes. */
function eventually(assertion: () => void) {
  return Effect.tryPromise(() => vi.waitFor(assertion));
}

/** An HTTP listener on a free loopback port, closed with the scope. The port is the result. */
const listening = Effect.fn("listening")(function* (listener: RequestListener) {
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => createServer(listener)),
    (opened) =>
      Effect.sync(() => {
        opened.closeAllConnections();
        opened.close();
      }),
  );
  yield* Effect.async<boolean>((resume) => {
    server.listen(0, "127.0.0.1", () => {
      resume(Effect.succeed(true));
    });
  });
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : 0;
});
