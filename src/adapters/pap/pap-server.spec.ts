/**
 * @file What the PAP Server of the setup skill does for a Client Agent, as a
 * signed PAP client observes it.
 */

import type {
  ConversationEvent,
  ConversationResponse,
} from "@datalayer/personal-agent-protocol";
import type { CompanyService } from "@datalayer/personal-agent-protocol/server";
import { Command } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { scopedLive as it } from "@effect/vitest";
import { Effect, FastCheck as fc, Stream } from "effect";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, vi } from "vitest";
import {
  papServer,
  respond,
  type ServerAgent,
} from "../../../skills/setup/references/pap-server.js";
import {
  type Send,
  sendOverHttp,
  shadowProxy,
} from "../../../skills/setup/references/proxy.js";
import {
  CLIENT_ID,
  clientIdentity,
  clientNetwork,
  signedClient,
} from "../../../tests/support/pap-client.js";

const SERVER_FILE = fileURLToPath(
  new URL("../../../skills/setup/references/pap-server.ts", import.meta.url),
);
const DOMAIN = "owner.example";
const SETTINGS = {
  PAP_DOMAIN: DOMAIN,
  PAP_PORT: "0",
  PAP_NAME: "Owner",
  PAP_DESCRIPTION: "Answers questions about the owner's calendar",
};

it.prop(
  "publishes a conversations endpoint under its domain, where a signed client's conversation holds each message it sent followed by the agent's reply",
  [
    fc.array(fc.string({ minLength: 1, maxLength: 20 }), {
      minLength: 1,
      maxLength: 4,
    }),
  ],
  ([messages]) =>
    Effect.gen(function* () {
      const { conversations, session, endpoint } = yield* world(respond);
      const [first, ...rest] = messages;
      const started = yield* Effect.tryPromise(() =>
        conversations.start(endpoint, agentMessage(first ?? ""), { session }),
      );
      const id = started.conversation_id;
      for (const message of rest) {
        yield* Effect.tryPromise(() =>
          conversations.send(endpoint, id, agentMessage(message), {
            session,
            wait: 0,
          }),
        );
      }
      const page = yield* Effect.tryPromise(() =>
        conversations.readUntilDone(endpoint, id, { session }),
      );

      expect(endpoint).toBe(`https://${DOMAIN}/poppy/conversations`);
      expect(texts(page.events)).toEqual(
        messages.flatMap((message) => [
          message,
          `The placeholder agent received: ${message}`,
        ]),
      );
    }),
  { fastCheck: { numRuns: 10 } },
);

it("gives the client the reply of the agent function it was built with", () =>
  Effect.gen(function* () {
    const agent: ServerAgent = (turn) =>
      Promise.resolve(`${turn.clientId} asked for ${turn.text}`);
    const { conversations, session, endpoint } = yield* world(agent);
    const started = yield* Effect.tryPromise(() =>
      conversations.start(endpoint, agentMessage("a table"), {
        session,
        wait: 0,
      }),
    );

    expect(texts(eventsOf(started)).at(-1)).toBe(
      `${CLIENT_ID} asked for a table`,
    );
  }));

it("answers that the agent could not reply when the agent function fails, and the conversation goes on", () =>
  Effect.gen(function* () {
    const agent: ServerAgent = (turn) =>
      turn.text === "fail"
        ? Promise.reject(new Error("agent offline"))
        : respond(turn);
    const { conversations, session, endpoint } = yield* world(agent);
    const started = yield* Effect.tryPromise(() =>
      conversations.start(endpoint, agentMessage("fail"), { session, wait: 0 }),
    );
    const next = yield* Effect.tryPromise(() =>
      conversations.send(
        endpoint,
        started.conversation_id,
        agentMessage("two"),
        {
          session,
          wait: 0,
        },
      ),
    );

    expect(texts(eventsOf(next))).toEqual([
      "fail",
      "The agent could not answer this message.",
      "two",
      "The placeholder agent received: two",
    ]);
  }));

it("refuses a request that carries no Session", () =>
  Effect.gen(function* () {
    const { server } = yield* world(respond);
    const response = yield* Effect.tryPromise(() =>
      server(
        new Request(`https://${DOMAIN}/poppy/conversations`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "req_1", message: agentMessage("hello") }),
        }),
      ),
    );

    expect(response.ok).toBe(false);
  }));

it("serves a client through the shadow proxy, which copies the client message and the reply to Social Harness", () =>
  Effect.gen(function* () {
    const copies: unknown[] = [];
    const proxied = (server: Send) =>
      shadowProxy({
        upstream: "http://127.0.0.1:8080",
        conversationsPath: "/poppy/conversations",
        tasksPath: "/poppy/tasks",
        sharnessUrl: "https://sharness.example",
        apiKey: "key",
        sendUpstream: server,
        sendSharness: recorder(copies),
        log: () => {},
      });
    const { conversations, session, endpoint } = yield* world(respond, proxied);
    yield* Effect.tryPromise(() =>
      conversations.start(endpoint, agentMessage("hello"), {
        session,
        wait: 0,
      }),
    );

    yield* Effect.tryPromise(() =>
      vi.waitFor(() => {
        expect(copies).toMatchObject([
          { message: { text: "hello" } },
          {
            sender: "server",
            message: { text: "The placeholder agent received: hello" },
          },
        ]);
      }),
    );
  }));

it("names the environment variable that is not set and stops", () =>
  Effect.gen(function* () {
    for (const name of Object.keys(SETTINGS)) {
      const command = Command.make(process.execPath, SERVER_FILE).pipe(
        Command.env({ ...SETTINGS, [name]: "" }),
      );
      const started = yield* Command.start(command);
      const errors = yield* started.stderr.pipe(
        Stream.decodeText(),
        Stream.mkString,
      );

      expect(errors).toBe(
        `Set ${name}. The top of pap-server.ts says what it holds.\n`,
      );
      expect(yield* started.exitCode).toBe(1);
    }
  }).pipe(Effect.provide(NodeContext.layer)));

it("runs under Node as its environment configures it and publishes its domain to a request for any Host", () =>
  Effect.gen(function* () {
    const port = yield* freePort;
    const command = Command.make(process.execPath, SERVER_FILE).pipe(
      Command.env({ ...SETTINGS, PAP_PORT: String(port) }),
    );
    const started = yield* Command.start(command);
    yield* started.stderr.pipe(
      Stream.decodeText(),
      Stream.takeUntil((line) => line.includes(`port ${port}`)),
      Stream.runDrain,
    );
    const address = `http://127.0.0.1:${port}/.well-known/poppy.json`;
    const response = yield* Effect.tryPromise(() =>
      sendOverHttp(
        new Request(address, { headers: { host: "other.example" } }),
      ),
    );
    const document: unknown = yield* Effect.tryPromise(() => response.json());

    expect(document).toMatchObject({
      organization: { name: "Owner", domain: DOMAIN },
      agent: {
        protocols: [
          {
            endpoint: `https://${DOMAIN}/poppy/conversations`,
            description: SETTINGS.PAP_DESCRIPTION,
          },
        ],
      },
    });
  }).pipe(Effect.provide(NodeContext.layer)));

const OPTIONS = {
  domain: DOMAIN,
  name: SETTINGS.PAP_NAME,
  description: SETTINGS.PAP_DESCRIPTION,
};

/**
 * A PAP Server in memory that answers with `agent`, and a signed PAP client
 * with a Session there. The client reaches the server through `front`.
 * `server` sends a request straight to the server.
 */
const world = Effect.fn("world")(function* (
  agent: ServerAgent,
  front?: (server: Send) => Send,
) {
  const identity = clientIdentity();
  const network = clientNetwork(identity, (request) => entry(request));
  const server = serverSend(papServer({ ...OPTIONS, agent, fetch: network }));
  const entry = front?.(server) ?? server;
  const opened = yield* signedClient(network, identity.privateKey, DOMAIN);
  return { ...opened, server };
});

/** Answers every copy with an allowed result, and keeps it. */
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

/** The PAP Server as a send, with its event stream as the response body. */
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
        return answer.stream === undefined
          ? Response.json(answer.body, { status, headers })
          : new Response(ReadableStream.from(answer.stream), {
              status,
              headers,
            });
      }),
    );
}

/** A PAP agent's message with the text `words`. */
function agentMessage(words: string) {
  return { author: { type: "agent" as const }, text: words };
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

/** A loopback port no listener holds. */
const freePort = Effect.async<number>((resume) => {
  const probe = createServer();
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    const port =
      typeof address === "object" && address !== null ? address.port : 0;
    probe.close(() => {
      resume(Effect.succeed(port));
    });
  });
});
