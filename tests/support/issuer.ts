/** @file An OAuth issuer on this machine, whose tokens sign a test's owners in to a server. */

import { HttpServerRequest, HttpServerResponse } from "@effect/platform";
import { NodeHttpServer } from "@effect/platform-node";
import { Effect } from "effect";
import {
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  SignJWT,
} from "jose";
import { randomBytes } from "node:crypto";
// eslint-disable-next-line agent-code-guard/prefer-effect-platform -- NodeHttpServer owns the issuer listener's lifetime.
import { createServer } from "node:http";

/** The scope a token carries unless told otherwise, for the server to require. */
export const requiredScope = "use:mcp";

/** What a test changes about an access token for a personal agent: claims and header parameters that replace or add to those it would carry. */
export interface AccessTokenChanges {
  readonly claims?: Readonly<Record<string, unknown>>;
  readonly header?: Readonly<Record<string, unknown>>;
}

/**
 * An OpenID issuer on a free port of `127.0.0.1`, with a key of its
 * own, and a signer of access tokens for its subjects. A token selects its
 * subject's agent on a server whose resource is `audience`, for an hour and
 * with `requiredScope` unless `claims` say otherwise. The scope closes the
 * listener.
 *
 * `accessToken` signs, with an ES256 key, an RFC 9068 access token for a
 * personal agent `clientId`, its user's account `subject`, the resource
 * `audience` and `scope`, changed as `changes` says.
 */
export const issuerFixture = Effect.fn("issuerFixture")(function* () {
  const keys = yield* Effect.tryPromise(() => generateKeyPair("RS256"));
  const publicKey = yield* Effect.tryPromise(() => exportJWK(keys.publicKey));
  const kid = yield* Effect.tryPromise(() => calculateJwkThumbprint(publicKey));
  const ecKeys = yield* Effect.tryPromise(() => generateKeyPair("ES256"));
  const ecPublicKey = yield* Effect.tryPromise(() =>
    exportJWK(ecKeys.publicKey),
  );
  const ecKid = yield* Effect.tryPromise(() =>
    calculateJwkThumbprint(ecPublicKey),
  );
  const server = yield* NodeHttpServer.make(createServer, {
    host: "127.0.0.1",
    port: 0,
  });
  if (server.address._tag !== "TcpAddress") {
    return yield* Effect.dieMessage("Expected issuer TCP listener");
  }
  const issuer = `http://127.0.0.1:${server.address.port}/`;
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      return yield* HttpServerResponse.json(
        request.url.startsWith("/.well-known/")
          ? {
              issuer,
              jwks_uri: `${issuer}jwks`,
              authorization_endpoint: `${issuer}authorize`,
              token_endpoint: `${issuer}token`,
              response_types_supported: ["code"],
            }
          : {
              keys: [
                { ...publicKey, kid, alg: "RS256" },
                { ...ecPublicKey, kid: ecKid, alg: "ES256" },
              ],
            },
      ).pipe(Effect.orDie);
    }),
  );
  const token = (
    subject: string,
    audience: string,
    claims: { readonly scope?: string; readonly secondsLeft?: number } = {},
  ) =>
    Effect.tryPromise(() =>
      new SignJWT({
        client_id: "test-client",
        agent_id: subject,
        scope: claims.scope ?? requiredScope,
      })
        .setProtectedHeader({ alg: "RS256", kid })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject(subject)
        .setExpirationTime(
          Math.floor(Date.now() / 1000) + (claims.secondsLeft ?? 3600),
        )
        .sign(keys.privateKey),
    );
  const accessToken = (
    {
      clientId,
      subject,
      audience,
      scope,
    }: {
      readonly clientId: string;
      readonly subject: string;
      readonly audience: string;
      readonly scope: string;
    },
    changes: AccessTokenChanges = {},
  ) => {
    const now = Math.floor(Date.now() / 1000);
    return Effect.tryPromise(() =>
      new SignJWT({
        iss: issuer,
        aud: audience,
        sub: subject,
        client_id: clientId,
        scope,
        iat: now,
        exp: now + 300,
        jti: randomBytes(16).toString("base64url"),
        ...changes.claims,
      })
        .setProtectedHeader({
          alg: "ES256",
          typ: "at+jwt",
          kid: ecKid,
          ...changes.header,
        })
        .sign(ecKeys.privateKey),
    ).pipe(Effect.orDie);
  };
  return { issuer, token, accessToken };
});
