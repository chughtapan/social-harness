/**
 * @file A Client Agent in a test's own process, built with the PAP SDK: the
 * metadata document and key set it publishes, and a client that discovers a
 * PAP Server, starts a Session there and signs each request.
 */

import {
  buildPapReactor,
  ConversationClient,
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
import { Effect } from "effect";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import type { Send } from "../../skills/setup/references/proxy.js";

/** The origin the Client Agent publishes its documents at. */
const CLIENT_ORIGIN = "https://agent.example";

/** The Client Agent's `client_id`, which its Session JWTs name as `iss`. */
export const CLIENT_ID = `${CLIENT_ORIGIN}/agent.json`;

/** The pairwise user ID of the Client Agent's Session, which its Session JWTs name as `sub`. */
export const CLIENT_USER = "usr_test_000000";

/** A Client Agent's signing key and the metadata documents it publishes. */
export function clientIdentity() {
  const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...keys.publicKey.export({ format: "jwk" }), kid: "key-1" };
  const metadata = {
    client_id: CLIENT_ID,
    client_name: "Test agent",
    jwks_uri: `${CLIENT_ORIGIN}/jwks.json`,
    redirect_uris: [`${CLIENT_ORIGIN}/callback`],
    token_endpoint_auth_method: "private_key_jwt",
  };
  const published = (url: URL) =>
    Response.json(url.pathname === "/jwks.json" ? { keys: [jwk] } : metadata);
  return { privateKey: keys.privateKey, published };
}

/** A fetch that answers for the Client Agent's own origin and sends every other request to `server`. */
export function clientNetwork(
  identity: ReturnType<typeof clientIdentity>,
  server: Send,
): typeof fetch {
  return (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    return url.origin === CLIENT_ORIGIN
      ? Promise.resolve(identity.published(url))
      : server(request);
  };
}

/**
 * A PAP client that discovered the server at `domain` through `network` and
 * holds a Session there, which names `agent.agentId` when given. `endpoint`
 * is the conversations endpoint the server published. `skills` follows the
 * server's discovery document to its tasks endpoint and returns each skill
 * listed there, with the text read from the skill's URL.
 */
export const signedClient = Effect.fn("signedClient")(function* (
  network: typeof fetch,
  privateKey: KeyObject,
  domain: string,
  agent: { readonly agentId?: string } = {},
) {
  const signer = new JoseSigner({
    privateKey,
    algorithm: "ES256",
    keyId: "key-1",
  });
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
    const discovered = yield* Effect.tryPromise(() =>
      discoverCompany(domain, { reactor, ...options, fresh: true }),
    );
    const tasks = new TasksClient({ transport });
    const listed = yield* Effect.tryPromise(() =>
      tasks.get(discovered, { session, fresh: true }),
    );
    const read = [];
    for (const skill of listed.skills) {
      const bytes = yield* Effect.tryPromise(() =>
        fetchSkill(skill, { reactor, ...options }),
      );
      read.push({ name: skill.name, text: new TextDecoder().decode(bytes) });
    }
    return read;
  });
  /* eslint-enable @typescript-eslint/no-unsafe-assignment -- The code below uses typed values only. */
  const endpoint = company.document.agent?.protocols[0]?.endpoint ?? "";
  return { conversations, session, endpoint, skills };
});
