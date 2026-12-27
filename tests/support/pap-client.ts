/** @file A Client Agent built with the PAP SDK signs requests to a PAP Server for tests. */

import type {
  ConversationEvent,
  ConversationResponse,
} from "@datalayer/personal-agent-protocol";
import { JoseSigner } from "@datalayer/personal-agent-protocol/server";
import { Chunk, Effect, Stream } from "effect";
import { generateKeyPairSync } from "node:crypto";
import { vi } from "vitest";
import type { Send } from "../../skills/setup/references/proxy.js";
import { connectToConversations } from "../../skills/setup/references/test-client.js";

/** The origin the Client Agent publishes its documents at. */
const CLIENT_ORIGIN = "https://agent.example";

/** The Client Agent's `client_id`, which its Session JWTs name as `iss`. */
export const CLIENT_ID = `${CLIENT_ORIGIN}/agent.json`;

/** The pairwise user ID of the Client Agent's Session, which its Session JWTs name as `sub`. */
export const CLIENT_USER = "usr_test_000000";

/** The optional agent_id claim used by the signed client. */
export const AGENT_ID = "agt_1";
/** The sender recorded when the Session includes the agent ID. */
export const SENDER = {
  clientId: CLIENT_ID,
  userId: CLIENT_USER,
  agentId: AGENT_ID,
};

/** Publish the test agent's documents in memory and route other requests to the server. */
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
    const connected = yield* Effect.tryPromise(() =>
      connectToConversations({
        domain,
        fetch: network,
        agent: {
          clientId: CLIENT_ID,
          userIds: { [`https://${domain}`]: CLIENT_USER },
          signer,
          tenantId: "tenant",
          ...agent,
        },
      }),
    );
    if (typeof connected === "string") {
      return yield* Effect.fail(connected);
    }
    const { conversations, endpoint, session, readSkills } = connected;
    const skills = Effect.tryPromise(readSkills).pipe(
      Effect.withSpan("clientAgent.skills"),
    );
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
