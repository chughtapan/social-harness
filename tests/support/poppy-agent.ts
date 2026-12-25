/**
 * @file A personal agent on this machine, as the Poppy endpoint sees one: a
 * client metadata document and key set it serves, and the Session JWTs and
 * delegations it signs. A test can sign them wrongly to see them refused.
 *
 * Start at {@link poppyAgent}.
 */

import {
  Command,
  FileSystem,
  HttpServerRequest,
  HttpServerResponse,
} from "@effect/platform";
import { NodeContext, NodeHttpServer } from "@effect/platform-node";
import { Effect } from "effect";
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
import { createServer } from "node:https";
import { join } from "node:path";

/** A personal agent that serves its metadata and signs each request for the given audience. */
export const poppyAgent = Effect.fn("poppyAgent")(function* (audience: string) {
  const signingKey = yield* namedKey();
  const { key, cert, file } = yield* certificate;
  const server = yield* NodeHttpServer.make(() => createServer({ key, cert }), {
    host: "127.0.0.1",
    port: 0,
  });
  if (server.address._tag !== "TcpAddress") {
    return yield* Effect.dieMessage("Expected agent TCP listener");
  }
  const origin = `https://agent.test:${server.address.port}`;
  const clientId = `${origin}/agent.json`;
  const keySet = { keys: [signingKey.jwk] };
  const metadata = {
    client_id: clientId,
    client_name: "Test agent",
    jwks_uri: `${origin}/jwks.json`,
    token_endpoint_auth_method: "private_key_jwt",
  };
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const document = request.url === "/jwks.json" ? keySet : metadata;
      return yield* HttpServerResponse.json(document);
    }).pipe(Effect.orDie),
  );

  const request = (
    method: string,
    url: string,
    { userId, body, signing = {} }: RequestOptions,
  ) =>
    Effect.gen(function* () {
      const { accessToken } = signing;
      const claims: JWTPayload = {
        iss: clientId,
        aud: audience,
        sid: randomBytes(16).toString("base64url"),
        sub: userId,
        agent_id: "test-agent",
        htm: method,
        htu: url.split("?")[0],
      };
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "poppy-version": "1.0",
      };
      if (accessToken !== undefined) {
        claims.ath = createHash("sha256")
          .update(accessToken)
          .digest("base64url");
        headers.authorization = `Bearer ${accessToken}`;
      }
      headers["poppy-session"] = yield* sessionJwt(signingKey, signing, claims);
      const content = body === undefined ? undefined : JSON.stringify(body);
      return new Request(url, { method, headers, body: content });
    });

  return { origin, request, cert, file };
});

/** Whose request it is, what it carries and how it is signed. */
export interface RequestOptions {
  readonly userId: string;
  readonly body?: object;
  readonly signing?: Signing;
}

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

/** A key pair for `algorithm`, its public JWK and its thumbprint as `kid`. */
export const namedKey = Effect.fn("namedKey")(function* (
  algorithm: "ES256" | "RS256" = "ES256",
) {
  const pair = yield* Effect.tryPromise(() => generateKeyPair(algorithm));
  const jwk = yield* Effect.tryPromise(() => exportJWK(pair.publicKey));
  const kid = yield* Effect.tryPromise(() => calculateJwkThumbprint(jwk));
  return { privateKey: pair.privateKey, jwk: { ...jwk, kid, alg: algorithm } };
}, Effect.orDie);

/** A throwaway certificate for the agent's HTTPS metadata and key set. */
const certificate = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped();
  const key = join(directory, "key.pem");
  const file = join(directory, "cert.pem");
  const result = yield* Command.exitCode(
    Command.make(
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=agent.test",
      "-addext",
      "subjectAltName=DNS:agent.test",
      "-keyout",
      key,
      "-out",
      file,
    ),
  );
  if (result !== 0) {
    return yield* Effect.dieMessage(
      "Could not create the test agent's TLS certificate.",
    );
  }
  return {
    file,
    key: yield* fs.readFileString(key),
    cert: yield* fs.readFileString(file),
  };
}).pipe(Effect.provide(NodeContext.layer));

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

type NamedKey = Effect.Effect.Success<ReturnType<typeof namedKey>>;
