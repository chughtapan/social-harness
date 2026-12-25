/**
 * @file An OAuth issuer on this machine, whose tokens sign a test's owners in to a server.
 *
 * Start at {@link issuerFixture}.
 */

import { HttpServerRequest, HttpServerResponse } from "@effect/platform";
import { NodeHttpServer } from "@effect/platform-node";
import { Effect } from "effect";
import { SignJWT } from "jose";
// eslint-disable-next-line agent-code-guard/prefer-effect-platform -- NodeHttpServer owns the issuer listener's lifetime.
import { createServer } from "node:http";
import { namedKey } from "./poppy-agent.js";

/**
 * An OpenID issuer on a free port of `127.0.0.1`, with a key of its
 * own, and a signer of access tokens for its subjects. A token selects its
 * subject's agent on a server whose resource is `audience`, for an hour and
 * with `requiredScope` unless `claims` say otherwise. The scope closes the
 * listener.
 */
export const issuerFixture = Effect.fn("issuerFixture")(function* () {
  const key = yield* namedKey("RS256");
  const { kid } = key.jwk;
  const server = yield* NodeHttpServer.make(createServer, {
    host: "127.0.0.1",
    port: 0,
  });
  if (server.address._tag !== "TcpAddress") {
    return yield* Effect.dieMessage("Expected issuer TCP listener");
  }
  const issuer = `http://127.0.0.1:${server.address.port}/`;
  const discovery = {
    issuer,
    jwks_uri: `${issuer}jwks`,
    authorization_endpoint: `${issuer}authorize`,
    token_endpoint: `${issuer}token`,
    response_types_supported: ["code"],
  };
  const keySet = { keys: [key.jwk] };
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const asksForDiscovery = request.url.startsWith("/.well-known/");
      const document = asksForDiscovery ? discovery : keySet;
      return yield* Effect.orDie(HttpServerResponse.json(document));
    }),
  );
  const token = (subject: string, audience: string, claims: TokenClaims = {}) =>
    Effect.tryPromise(() => {
      const now = Math.floor(Date.now() / 1000);
      const expiresAt = now + (claims.secondsLeft ?? 3600);
      const scope = claims.scope ?? requiredScope;
      return new SignJWT({ client_id: "test-client", agent_id: subject, scope })
        .setProtectedHeader({ alg: "RS256", kid })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject(subject)
        .setExpirationTime(expiresAt)
        .sign(key.privateKey);
    });
  return { issuer, token };
});

/** What a token carries in place of `requiredScope` and an hour of validity. */
export interface TokenClaims {
  readonly scope?: string;
  readonly secondsLeft?: number;
}

/** The scope a token carries unless told otherwise, for the server to require. */
export const requiredScope = "use:mcp";
