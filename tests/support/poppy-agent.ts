/**
 * @file A personal agent on this machine, as the Poppy endpoint sees one: a
 * client metadata document and key set it serves, and the Session JWTs and
 * delegations it signs. A test can sign them wrongly to see them refused.
 */

import { HttpServerRequest, HttpServerResponse } from "@effect/platform";
import { NodeHttpServer } from "@effect/platform-node";
import { Effect, Ref } from "effect";
import {
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  type JWK,
  type JWTPayload,
  SignJWT,
} from "jose";
import { createHash, randomBytes } from "node:crypto";
// eslint-disable-next-line agent-code-guard/prefer-effect-platform -- NodeHttpServer owns the agent listener's lifetime.
import { createServer } from "node:http";

/** What a test changes about one Session JWT and its delegation. Each field replaces what the agent would sign. */
export interface Signing {
  readonly sessionHeader?: Readonly<Record<string, unknown>>;
  readonly sessionClaims?: Readonly<Record<string, unknown>>;
  readonly delegationHeader?: Readonly<Record<string, unknown>>;
  readonly delegationClaims?: Readonly<Record<string, unknown>>;
  /** Signs the delegation with a key that is not in the agent's key set. */
  readonly unpublishedKey?: true;
  /** The access token the request carries; `ath` covers it unless the claims say otherwise. */
  readonly accessToken?: string;
}

/** An ES256 key pair, its public JWK and its thumbprint as `kid`. */
const namedKey = Effect.fn("namedKey")(function* () {
  const pair = yield* Effect.tryPromise(() => generateKeyPair("ES256"));
  const jwk = yield* Effect.tryPromise(() => exportJWK(pair.publicKey));
  const kid = yield* Effect.tryPromise(() => calculateJwkThumbprint(jwk));
  return { privateKey: pair.privateKey, jwk: { ...jwk, kid, alg: "ES256" } };
}, Effect.orDie);

type NamedKey = Effect.Effect.Success<ReturnType<typeof namedKey>>;

/**
 * Signs a Session JWT as Poppy 5.2 describes: with a fresh delegated key,
 * whose delegation `root` signs and the JWT carries in `poppy_dlg`.
 */
const sessionJwt = Effect.fn("sessionJwt")(function* (
  root: NamedKey,
  signing: Signing,
  claims: JWTPayload,
) {
  const delegated = yield* Effect.tryPromise(() => generateKeyPair("ES256"));
  const delegatedJwk: JWK = yield* Effect.tryPromise(() =>
    exportJWK(delegated.publicKey),
  );
  const signer =
    signing.unpublishedKey === true
      ? (yield* namedKey()).privateKey
      : root.privateKey;
  const now = Math.floor(Date.now() / 1000);
  const delegation = yield* Effect.tryPromise(() =>
    new SignJWT({
      iss: claims.iss,
      cnf: { jwk: delegatedJwk },
      iat: now,
      exp: now + 3600,
      jti: randomBytes(16).toString("base64url"),
      ...signing.delegationClaims,
    })
      .setProtectedHeader({
        alg: "ES256",
        typ: "poppy-delegation+jwt",
        kid: root.jwk.kid,
        ...signing.delegationHeader,
      })
      .sign(signer),
  );
  const kid = yield* Effect.tryPromise(() =>
    calculateJwkThumbprint(delegatedJwk),
  );
  return yield* Effect.tryPromise(() =>
    new SignJWT({
      ...claims,
      iat: now,
      jti: randomBytes(16).toString("base64url"),
      ...signing.sessionClaims,
    })
      .setProtectedHeader({
        alg: "ES256",
        typ: "poppy-session+jwt",
        kid,
        poppy_dlg: delegation,
        ...signing.sessionHeader,
      })
      .sign(delegated.privateKey),
  );
}, Effect.orDie);

/**
 * A personal agent whose metadata and key set are on a free port of
 * `127.0.0.1`, so its `client_id` is an HTTP loopback URL. `metadataFetches`
 * counts the fetches of its key set. `publishKey` adds a key to the set and
 * makes it the one delegations are signed with.
 *
 * `request` builds a request to `url` as the agent sends it, with a fresh
 * Session JWT for `userId` and the company `audience`, and `Poppy-Version`
 * 1.0, changed by `signing`.
 */
export const poppyAgent = Effect.fn("poppyAgent")(function* (options: {
  readonly audience: string;
  readonly clientIdMismatch?: true;
}) {
  const signingKey = yield* Ref.make(yield* namedKey());
  const published = yield* Ref.make([(yield* Ref.get(signingKey)).jwk]);
  const keySetFetches = yield* Ref.make(0);
  const server = yield* NodeHttpServer.make(createServer, {
    host: "127.0.0.1",
    port: 0,
  });
  if (server.address._tag !== "TcpAddress") {
    return yield* Effect.dieMessage("Expected agent TCP listener");
  }
  const origin = `http://127.0.0.1:${server.address.port}`;
  const clientId = `${origin}/agent.json`;
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.url === "/agent.json") {
        return yield* HttpServerResponse.json({
          client_id:
            options.clientIdMismatch === true
              ? `${origin}/other.json`
              : clientId,
          client_name: "Test agent",
          jwks_uri: `${origin}/jwks.json`,
          token_endpoint_auth_method: "private_key_jwt",
        });
      }
      yield* Ref.update(keySetFetches, (count) => count + 1);
      return yield* HttpServerResponse.json({
        keys: yield* Ref.get(published),
      });
    }).pipe(Effect.orDie),
  );

  const request = (
    method: string,
    url: string,
    {
      userId,
      body,
      signing = {},
    }: {
      readonly userId: string;
      readonly body?: object;
      readonly signing?: Signing;
    },
  ) =>
    Effect.gen(function* () {
      const session = yield* sessionJwt(yield* Ref.get(signingKey), signing, {
        iss: clientId,
        aud: options.audience,
        sid: randomBytes(16).toString("base64url"),
        sub: userId,
        agent_id: "test-agent",
        htm: method,
        htu: url.split("?")[0],
        ...(signing.accessToken === undefined
          ? {}
          : {
              ath: createHash("sha256")
                .update(signing.accessToken)
                .digest("base64url"),
            }),
      });
      return new Request(url, {
        method,
        headers: {
          "content-type": "application/json",
          "poppy-session": session,
          "poppy-version": "1.0",
          ...(signing.accessToken === undefined
            ? {}
            : { authorization: `Bearer ${signing.accessToken}` }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    });

  return {
    clientId,
    keySetFetches: Ref.get(keySetFetches),
    publishKey: Effect.gen(function* () {
      const key = yield* namedKey();
      yield* Ref.update(published, (keys) => [...keys, key.jwk]);
      yield* Ref.set(signingKey, key);
    }),
    request,
  };
});
