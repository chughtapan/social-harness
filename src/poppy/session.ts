/**
 * @file The Poppy Session header: the JWT a personal agent signs for each
 * request with a delegated key, which a key from its client metadata vouches
 * for in a delegation the JWT carries. Verifying it identifies the personal
 * agent and its user; nothing else a request carries does.
 */

import { Clock, Data, Effect, Schema } from "effect";
import {
  calculateJwkThumbprint,
  decodeJwt,
  decodeProtectedHeader,
  importJWK,
  type JWTPayload,
  jwtVerify,
} from "jose";
import { createHash } from "node:crypto";
import { agentKeyring } from "./agents.js";

/**
 * A verified Session: the personal agent's `client_id` and the user's User ID.
 * @public
 */
export interface Session {
  readonly clientId: string;
  readonly userId: string;
}

/**
 * A Session header that does not verify. `description` says why, for the
 * personal agent's developer; it carries no secret.
 * @public
 */
export class SessionRefused extends Data.TaggedError("SessionRefused")<{
  readonly description: string;
}> {}

/** The header of a Session JWT, which names its delegated key by thumbprint and carries the delegation. */
const SessionHeader = Schema.Struct({
  typ: Schema.Literal("poppy-session+jwt"),
  alg: Schema.Literal("ES256"),
  kid: Schema.String,
  poppy_dlg: Schema.String,
});

/**
 * An id Poppy lets either party choose, such as a Session ID or a request id:
 * 1 to 256 URL-safe base64 characters.
 */
export const PoppyId = Schema.String.pipe(
  Schema.pattern(/^[A-Za-z0-9_-]{1,256}$/u),
);

/** The claims of a Session JWT that jose does not check. */
const SessionClaims = Schema.Struct({
  iss: Schema.String,
  aud: Schema.String,
  jti: Schema.String,
  sid: PoppyId,
  sub: Schema.NonEmptyString,
  htm: Schema.String,
  htu: Schema.String,
  ath: Schema.optional(Schema.String),
});

/** The key a delegation vouches for, in its `cnf`: a public EC P-256 key. */
const Confirmation = Schema.Struct({
  jwk: Schema.Struct({
    kty: Schema.Literal("EC"),
    crv: Schema.Literal("P-256"),
    x: Schema.String,
    y: Schema.String,
  }).pipe(Schema.filter((key) => !Object.hasOwn(key, "d"))),
});

/** The longest a delegation may last, from its `iat` to its `exp`. */
const DELEGATION_SECONDS = 24 * 60 * 60;

/** How old a Session JWT may be, by its `iat`, and how far the clocks may differ either way. */
const SESSION_AGE_SECONDS = 60;
const CLOCK_SKEW_SECONDS = 30;

/**
 * Makes the verifier of Session headers for the company whose identifier is
 * `identifier`: its issuer, or `https://` and its domain. `allowLoopbackAgents`
 * is the keyring's.
 *
 * The verifier takes a request and the URL the personal agent addressed it
 * to, which may differ from the request's own URL behind a proxy. It checks
 * the delegation with the agent's keys, the JWT with the delegated key, and
 * the claims against the company and the request, and returns the Session.
 * A Session JWT is accepted once: its `jti` is remembered for as long as its
 * `iat` keeps it within the acceptance window, in this process, which is the
 * daemon's only one.
 */
export const sessionVerifier = Effect.fn("sessionVerifier")(function* ({
  identifier,
  allowLoopbackAgents,
}: {
  readonly identifier: string;
  readonly allowLoopbackAgents: boolean;
}) {
  const keyring = yield* agentKeyring(allowLoopbackAgents);
  /** When each Session JWT seen within the acceptance window stops being accepted, by its `iss` and `jti`. */
  const seen = new Map<string, number>();
  /** Refuses a Session JWT used before, and forgets the ones too old to be accepted again. */
  const firstUse = (key: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => {
      for (const [used, until] of seen) {
        if (until <= now) {
          seen.delete(used);
        }
      }
      if (seen.has(key)) {
        return Effect.fail(
          new SessionRefused({
            description:
              "The Session JWT was used before: sign a new one for each request.",
          }),
        );
      }
      seen.set(
        key,
        now + (SESSION_AGE_SECONDS + 2 * CLOCK_SKEW_SECONDS) * 1000,
      );
      return Effect.void;
    });
  return Effect.fn("verifySession")(
    function* (request: Request, addressed: URL) {
      const jwt = request.headers.get("poppy-session") ?? "";
      const header = yield* decoded(
        () => decodeProtectedHeader(jwt),
        SessionHeader,
        "The Session JWT needs typ poppy-session+jwt, alg ES256, a kid and a poppy_dlg delegation.",
      );
      const { iss } = yield* decoded(
        () => decodeJwt(jwt),
        Schema.Struct({ iss: Schema.String }),
        "The Session JWT names no iss.",
      );
      const delegation = yield* keyring.verify(header.poppy_dlg, iss, {
        algorithms: ["ES256", "PS384"],
        typ: "poppy-delegation+jwt",
        issuer: iss,
        maxTokenAge: DELEGATION_SECONDS,
        clockTolerance: CLOCK_SKEW_SECONDS,
        requiredClaims: ["iat", "exp", "jti", "cnf"],
      });
      const key = yield* delegatedKey(delegation, header.kid);
      const verified = yield* Effect.tryPromise({
        try: () =>
          jwtVerify(jwt, key, {
            algorithms: ["ES256"],
            typ: "poppy-session+jwt",
            issuer: iss,
            audience: identifier,
            maxTokenAge: SESSION_AGE_SECONDS,
            clockTolerance: CLOCK_SKEW_SECONDS,
            requiredClaims: ["jti"],
          }),
        catch: () =>
          new SessionRefused({
            description:
              "The Session JWT does not verify: check its signature, aud and iat.",
          }),
      });
      const claims = yield* decoded(
        () => verified.payload,
        SessionClaims,
        "The Session JWT needs one aud, a sid, sub, htm and htu.",
      );
      yield* firstUse(`${iss} ${claims.jti}`);
      return yield* checkedAgainst(claims, request, addressed);
    },
    Effect.catchTag(
      "AgentRefused",
      ({ description }) => new SessionRefused({ description }),
    ),
  );
});

/**
 * Decodes what `read` returns with `schema`. A value `read` cannot produce,
 * or that does not decode, refuses the Session with `description`.
 */
function decoded<A, I>(
  read: () => unknown,
  schema: Schema.Schema<A, I>,
  description: string,
) {
  return Effect.try({
    try: read,
    catch: () => new SessionRefused({ description }),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknown(schema)),
    Effect.catchTag("ParseError", () => new SessionRefused({ description })),
  );
}

/**
 * The key a verified delegation vouches for, which the Session JWT's `kid`
 * must name by its thumbprint. A delegation lasts at most a day.
 */
function delegatedKey(delegation: JWTPayload, kid: string) {
  return Effect.gen(function* () {
    const { jwk } = yield* decoded(
      () => delegation.cnf,
      Confirmation,
      "The delegation's cnf.jwk is not a public EC P-256 key.",
    );
    if ((delegation.exp ?? 0) - (delegation.iat ?? 0) > DELEGATION_SECONDS) {
      return yield* new SessionRefused({
        description: "The delegation lasts more than 24 hours.",
      });
    }
    const notAKey = () =>
      new SessionRefused({ description: "The delegated key is not a key." });
    const thumbprint = yield* Effect.tryPromise({
      try: () => calculateJwkThumbprint({ ...jwk }),
      catch: notAKey,
    });
    if (thumbprint !== kid) {
      return yield* new SessionRefused({
        description:
          "The Session JWT's kid is not the thumbprint of its delegated key.",
      });
    }
    return yield* Effect.tryPromise({
      try: () => importJWK({ ...jwk }, "ES256"),
      catch: notAKey,
    });
  });
}

/**
 * Checks the claims against the request: `htm` and `htu` name it, ignoring
 * the query, and `ath` is the hash of its access token, or absent without
 * one. Returns the Session the claims name.
 */
function checkedAgainst(
  claims: typeof SessionClaims.Type,
  request: Request,
  addressed: URL,
) {
  const named = URL.parse(claims.htu);
  if (
    claims.htm !== request.method ||
    named?.origin !== addressed.origin ||
    named.pathname !== addressed.pathname
  ) {
    return Effect.fail(
      new SessionRefused({
        description: "The Session JWT's htm and htu do not name this request.",
      }),
    );
  }
  if (claims.ath !== accessTokenHash(request)) {
    return Effect.fail(
      new SessionRefused({
        description:
          "The Session JWT's ath does not match the request's access token.",
      }),
    );
  }
  const session: Session = { clientId: claims.iss, userId: claims.sub };
  return Effect.succeed(session);
}

/** The `ath` a Session JWT carries for the request's access token: its SHA-256 in base64url, or undefined without one. */
function accessTokenHash(request: Request) {
  const token = /^\S+ (\S+)$/u.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  return token === undefined
    ? undefined
    : createHash("sha256").update(token).digest("base64url");
}
