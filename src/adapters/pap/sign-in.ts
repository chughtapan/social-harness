/**
 * @file Signing in at the Poppy endpoint. A personal agent signs its user in
 * to an account at the company's OAuth issuer, then sends the access token
 * with its requests. The endpoint verifies the token as RFC 9068 has it, and
 * publishes the protected resource metadata, RFC 9728, that tells personal
 * agents which issuer to ask for a token for it.
 */

import { Data, Effect, Schema } from "effect";
import { jwtVerify } from "jose";
import { issuerKeys } from "../authentication.js";

/** The account that the PAP server verified for this request. */
export interface Account {
  readonly subject: string;
  readonly scopes: readonly string[];
}

/** The `poppy.signIn` setting: the `scopes` the server agent can ask a personal agent's user to sign in with. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The daemon embeds this grammar in its settings.
export const signInSetting = Schema.Struct({
  scopes: Schema.NonEmptyArray(Schema.NonEmptyString),
});

/** An access token the endpoint does not accept. */
class TokenRefused extends Data.TaggedError("TokenRefused") {}

/**
 * The claims of an access token this endpoint reads: the account's subject,
 * the personal agent it was issued to, its scopes, and `cnf` when it is bound
 * to a key, as a DPoP token is.
 */
const AccessClaims = Schema.Struct({
  sub: Schema.NonEmptyString,
  client_id: Schema.String,
  scope: Schema.optional(Schema.String),
  cnf: Schema.optional(Schema.Unknown),
});

/**
 * Makes the endpoint's sign-in. `issuer` is the company's OAuth issuer,
 * which is its identifier, and `resource` the endpoint's URL, which every
 * access token it accepts names as its audience. `scopes` are those it
 * offers.
 *
 * The issuer's metadata is loaded once, and fails the endpoint when the
 * issuer does not answer. A token bound to a key, as a DPoP token is, is
 * refused, because the endpoint takes only bearer tokens. An account's
 * scopes are sorted, without repeats, so that the same grant compares equal
 * whatever order a token lists it in.
 */
export const accountSignIn = Effect.fn("accountSignIn")(function* ({
  issuer,
  resource,
  scopes,
}: {
  readonly issuer: string;
  readonly resource: URL;
  readonly scopes: readonly string[];
}) {
  const { keys } = yield* issuerKeys(issuer, "poppy.identifier");
  const metadataUrl = new URL(
    `/.well-known/oauth-protected-resource${resource.pathname}`,
    resource.origin,
  );
  const metadata = {
    resource: resource.href,
    authorization_servers: [issuer],
    scopes_supported: scopes,
    bearer_methods_supported: ["header"],
  };
  const signIn: AccountSignIn = {
    metadataPath: metadataUrl.pathname,
    metadata: (method) =>
      method === "GET" || method === "HEAD"
        ? Response.json(metadata)
        : new Response(null, { status: 405, headers: { allow: "GET, HEAD" } }),
    challenge: (needed) => {
      if (needed === "invalid_token") {
        return `Bearer error="invalid_token", resource_metadata="${metadataUrl.href}"`;
      }
      return needed.length === 0
        ? `Bearer resource_metadata="${metadataUrl.href}"`
        : `Bearer resource_metadata="${metadataUrl.href}", scope="${needed.join(" ")}"`;
    },
    account: (request, clientId) =>
      Effect.gen(function* () {
        const authorization = request.headers.get("authorization");
        if (authorization === null) {
          return undefined;
        }
        const token = /^Bearer ([\w\-.~+/]+=*)$/iu.exec(authorization)?.[1];
        if (token === undefined) {
          return yield* new TokenRefused();
        }
        const { payload } = yield* Effect.tryPromise({
          try: () =>
            jwtVerify(token, keys, {
              issuer,
              audience: resource.href,
              algorithms: ["RS256", "ES256"],
              typ: "at+jwt",
              requiredClaims: ["exp", "iat", "jti"],
            }),
          catch: () => new TokenRefused(),
        });
        const claims = yield* Schema.decodeUnknown(AccessClaims)(payload).pipe(
          Effect.catchTag("ParseError", () => Effect.fail(new TokenRefused())),
        );
        if (claims.client_id !== clientId || claims.cnf !== undefined) {
          return yield* new TokenRefused();
        }
        const account: Account = {
          subject: claims.sub,
          scopes: [
            ...new Set(
              claims.scope?.split(" ").filter((scope) => scope !== ""),
            ),
          ].sort((one, other) => one.localeCompare(other)),
        };
        return account;
      }),
  };
  return signIn;
});

/**
 * The endpoint's sign-in: the path of its protected resource metadata and
 * the answer to a request for it; the `WWW-Authenticate` challenge to a
 * request that needs an account with some scopes, or whose token is
 * refused; and the account a request's access token is for, issued to the
 * personal agent `clientId`, or none for a request without a token.
 */
export interface AccountSignIn {
  readonly metadataPath: string;
  readonly metadata: (method: string) => Response;
  readonly challenge: (needed: "invalid_token" | readonly string[]) => string;
  readonly account: (
    request: Request,
    clientId: string,
  ) => Effect.Effect<Account | undefined, TokenRefused>;
}
