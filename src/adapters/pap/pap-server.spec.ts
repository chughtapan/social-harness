/**
 * @file What the PAP Server of the setup skill does for a Client Agent, as a
 * signed PAP client observes it.
 */

import type { CompanyAgent } from "@datalayer/personal-agent-protocol/server";
import { NodeContext } from "@effect/platform-node";
import { scopedLive as it } from "@effect/vitest";
import { Effect, FastCheck as fc } from "effect";
import { expect } from "vitest";
import type { Send } from "../../../skills/setup/references/proxy.js";
import {
  papServer,
  respond,
} from "../../../skills/setup/references/pap-server.js";
import {
  CLIENT_ID,
  clientAgent,
  eventsOf,
  eventually,
  texts,
} from "../../../tests/support/pap-client.js";
import {
  freePort,
  nodeProcess,
  proxyTo,
  recorder,
  referenceFile,
  sendToPort,
  serverSend,
  stoppedWithoutEach,
} from "../../../tests/support/pap-server.js";

const SERVER_FILE = referenceFile("pap-server.ts");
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
      const { chat } = yield* world({ respond });
      const [first, ...rest] = messages;
      const started = yield* chat.start({ text: first ?? "" });
      const id = started.conversation_id;
      for (const message of rest) {
        yield* chat.send(id, { text: message }, { wait: 0 });
      }
      const page = yield* chat.readUntilDone(id);

      expect(chat.endpoint).toBe(`https://${DOMAIN}/poppy/conversations`);
      expect(texts(page.events)).toEqual(
        messages.flatMap((message) => [
          message,
          `The placeholder agent received: ${message}`,
        ]),
      );
    }),
  { fastCheck: { numRuns: 10 } },
);

it("gives the client each reply of the agent it was built with, a text or data", () =>
  Effect.gen(function* () {
    const agent: CompanyAgent = {
      respond: ({ clientId, text, data }) =>
        Promise.resolve([{ text: `${clientId} asked for ${text}` }, { data }]),
    };
    const { chat } = yield* world(agent);
    const data = { seats: 2 };
    const started = yield* chat.start({ text: "a table", data }, { wait: 0 });

    const replies = eventsOf(started).flatMap(({ message }) =>
      message?.role === "company" ? [message] : [],
    );
    expect(replies).toMatchObject([
      { text: `${CLIENT_ID} asked for a table` },
      { data },
    ]);
  }));

it("refuses a request that carries no Session", () =>
  Effect.gen(function* () {
    const { server } = yield* world({ respond });
    const response = yield* Effect.tryPromise(() =>
      server(
        new Request(`https://${DOMAIN}/poppy/conversations`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "req_1",
            message: { author: { type: "agent" }, text: "hello" },
          }),
        }),
      ),
    );

    expect(response.ok).toBe(false);
  }));

it("serves a client through the proxy in shadow mode, which copies the client message and the reply to Social Harness", () =>
  Effect.gen(function* () {
    const copies: unknown[] = [];
    const proxied = (server: Send) => proxyTo(server, recorder(copies));
    const { chat } = yield* world({ respond }, proxied);
    yield* chat.start({ text: "hello" }, { wait: 0 });

    yield* eventually(() => {
      expect(copies).toMatchObject([
        { message: { text: "hello" } },
        {
          sender: "server",
          message: { text: "The placeholder agent received: hello" },
        },
      ]);
    });
  }));

it("names the environment variable that is not set and stops", () =>
  Effect.gen(function* () {
    const stopped = yield* stoppedWithoutEach(SERVER_FILE, SETTINGS);

    expect(stopped).toEqual(
      Object.keys(SETTINGS).map((name) => ({
        errors: `Set ${name}. The top of pap-server.ts says what it holds.\n`,
        exitCode: 1,
      })),
    );
  }).pipe(Effect.provide(NodeContext.layer)));

it("runs under Node as its environment configures it and publishes its domain to a request for any Host", () =>
  Effect.gen(function* () {
    const port = yield* freePort;
    const settings = { ...SETTINGS, PAP_PORT: String(port) };
    yield* nodeProcess(SERVER_FILE, settings, `port ${port}`);
    const send = sendToPort(port, "other.example");
    const response = yield* Effect.tryPromise(() =>
      send(new Request(`https://${DOMAIN}/.well-known/poppy.json`)),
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

/**
 * A PAP Server in memory that answers with `agent`, and a signed PAP client
 * with a Session there. The client reaches the server through `front`.
 * `server` sends a request straight to the server.
 */
const world = Effect.fn("world")(function* (
  agent: CompanyAgent,
  front?: (server: Send) => Send,
) {
  const client = clientAgent((request) => entry(request));
  const server = serverSend(
    papServer({
      domain: DOMAIN,
      name: SETTINGS.PAP_NAME,
      description: SETTINGS.PAP_DESCRIPTION,
      agent,
      fetch: client.network,
    }),
  );
  const entry = front?.(server) ?? server;
  const opened = yield* client.connect(DOMAIN);
  return { ...opened, server };
});
