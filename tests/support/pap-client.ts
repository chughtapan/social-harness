/**
 * @file A Client Agent in a test's own process, built with the PAP SDK: the
 * metadata document and key set it publishes, a client that discovers a PAP
 * Server, starts a Session there and signs each request, and what a test
 * reads from the client's conversations.
 */

import {
  buildPapReactor,
  ConversationClient,
  type ConversationEvent,
  type ConversationResponse,
  DelegatedSessionSigner,
  discoverCompany,
  fetchSkill,
  InMemoryDelegatedKeys,
  SessionClient,
  SessionFetchClient,
  SessionSigners,
  Signers,
  TasksClient,
} from "@datalayer/personal-agent-protocol";
import { JoseSigner } from "@datalayer/personal-agent-protocol/server";
import { Chunk, Effect, Stream } from "effect";
import { generateKeyPairSync } from "node:crypto";
import { vi } from "vitest";
import type { Send } from "../../skills/setup/references/proxy.js";

/** The origin the Client Agent publishes its documents at. */
const CLIENT_ORIGIN = "https://agent.example";

/** The Client Agent's `client_id`, which its Session JWTs name as `iss`. */
export const CLIENT_ID = `${CLIENT_ORIGIN}/agent.json`;

/** The pairwise user ID of the Client Agent's Session, which its Session JWTs name as `sub`. */
export const CLIENT_USER = "usr_test_000000";

/**
 * A Client Agent with a signing key of its own. `network` is a fetch that
 * answers for the Client Agent's origin with the documents it publishes and
 * sends every other request to `server`.
 *
 * `connect` resolves to a PAP client that discovered the server at `domain`
 * through `network` and holds a Session there, which names `agent.agentId`
 * when given. `chat` sends an agent's messages in conversations at
 * `chat.endpoint`, the conversations endpoint the server published, and
 * reads their events: a page with `read`, the first `count` of a stream,
 * which is then closed, with `stream`. `skills` reads the tasks endpoint
 * that the discovery document named and returns each skill listed there,
 * with the text read from the skill's URL.
 */
export function clientAgent(server: Send) {
  const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...keys.publicKey.export({ format: "jwk" }), kid: "key-1" };
  const metadata = {
    client_id: CLIENT_ID,
    client_name: "Test agent",
    jwks_uri: `${CLIENT_ORIGIN}/jwks.json`,
    redirect_uris: [`${CLIENT_ORIGIN}/callback`],
    token_endpoint_auth_method: "private_key_jwt",
  };
  const network: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== CLIENT_ORIGIN) {
      return server(request);
    }
    const published =
      url.pathname === "/jwks.json" ? { keys: [jwk] } : metadata;
    return Promise.resolve(Response.json(published));
  };
  const signer = new JoseSigner({
    privateKey: keys.privateKey,
    algorithm: "ES256",
    keyId: "key-1",
  });
  const connect = Effect.fn("connect")(function* (
    domain: string,
    agent: { readonly agentId?: string } = {},
  ) {
    const custody = new InMemoryDelegatedKeys();
    const sessionSigner = new DelegatedSessionSigner({ custody, signer });
    /* eslint-disable @typescript-eslint/no-unsafe-assignment -- The installed @datalayer/reactor exports none of the types the PAP SDK declarations name, so the reactor and its contribution points are untyped. */
    const contributes = [
      { point: Signers, value: signer, options: { id: "agent-key" } },
      {
        point: SessionSigners,
        value: sessionSigner,
        options: { id: "delegated" },
      },
    ];
    const options = { fetch: network, assertSafeUrl: () => {} };
    const host = { name: "host", version: "1", contributes };
    const reactor = buildPapReactor(options, [host]);
    const company = yield* Effect.tryPromise(() =>
      discoverCompany(domain, { reactor, ...options }),
    );
    const sessions = new SessionClient({ reactor, fetch: network });
    const session = yield* Effect.tryPromise(() =>
      sessions.start({
        clientId: CLIENT_ID,
        pairwiseUserId: CLIENT_USER,
        issuer: `https://${domain}`,
        tenantId: "tenant",
        company,
        ...agent,
      }),
    );
    const transport = new SessionFetchClient({ reactor, fetch: network });
    const conversations = new ConversationClient({ reactor, transport });
    const skills = Effect.gen(function* () {
      const tasks = new TasksClient({ transport });
      const listed = yield* Effect.tryPromise(() =>
        tasks.get(company, { session, fresh: true }),
      );
      const read = [];
      for (const skill of listed.skills) {
        const bytes = yield* Effect.tryPromise(() =>
          fetchSkill(skill, { reactor, ...options }),
        );
        read.push({ name: skill.name, text: new TextDecoder().decode(bytes) });
      }
      return read;
    }).pipe(Effect.withSpan("clientAgent.skills"));
    /* eslint-enable @typescript-eslint/no-unsafe-assignment -- The code below uses typed values only. */
    const endpoint = company.document.agent?.protocols[0]?.endpoint ?? "";
    const agentMessage = (content: Content) => ({
      author: { type: "agent" as const },
      ...content,
    });
    const chat = {
      endpoint,
      start: (content: Content, options: SendOptions = {}) =>
        Effect.tryPromise(() =>
          conversations.start(endpoint, agentMessage(content), {
            session,
            ...options,
          }),
        ),
      send: (id: string, content: Content, options: SendOptions = {}) =>
        Effect.tryPromise(() =>
          conversations.send(endpoint, id, agentMessage(content), {
            session,
            ...options,
          }),
        ),
      close: (id: string) =>
        Effect.tryPromise(() => conversations.close(endpoint, id, { session })),
      read: (id: string) =>
        Effect.tryPromise(() =>
          conversations.readEvents(endpoint, id, { session }),
        ),
      readUntilDone: (id: string) =>
        Effect.tryPromise(() =>
          conversations.readUntilDone(endpoint, id, { session }),
        ),
      stream: (id: string, count: number) =>
        Stream.fromAsyncIterable(
          conversations.stream(endpoint, id, { session }),
          (error) => error,
        ).pipe(
          Stream.filter((item): item is ConversationEvent => "type" in item),
          Stream.take(count),
          Stream.runCollect,
          Effect.map(Chunk.toReadonlyArray),
          Effect.orDie,
        ),
    };
    return { chat, skills };
  });
  return { network, connect };
}

/** What an agent's message says. */
interface Content {
  readonly text?: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

/** The request ID of a message, and how long its `POST` waits for the reply, in seconds. */
interface SendOptions {
  readonly requestId?: string;
  readonly wait?: number;
}

/** The events of the page a `POST` returned. */
export function eventsOf(response: ConversationResponse) {
  return "events" in response ? response.events : [];
}

/** The text of each message among `events`, in their order. */
export function texts(events: readonly ConversationEvent[]) {
  return events.flatMap(({ message }) =>
    message?.text === undefined ? [] : [message.text],
  );
}

/** Waits until `assertion` passes. */
export function eventually(assertion: () => void) {
  return Effect.tryPromise(() => vi.waitFor(assertion));
}
