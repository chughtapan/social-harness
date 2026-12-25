/** @file Authentication of MCP callers, by a local token or an OAuth issuer. */
import { discoverAuthorizationServerMetadata } from "@modelcontextprotocol/client";
import {
  type BearerAuthMiddlewareOptions,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthMetadataRouter,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/express";
import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import { Clock, Config, Effect, Redacted, Schema } from "effect";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

const localSetting = Schema.Struct({
  mode: Schema.Literal("local"),
  /**
   * Maps each subject to the name of the environment variable that holds its
   * bearer token. It includes the Server Agent's subject. Each token is
   * nonempty and distinct.
   */
  tokenEnvBySubject: Schema.Record({
    key: Schema.NonEmptyString,
    value: Schema.NonEmptyString,
  }),
});

const oauthSetting = Schema.Struct({
  /** The OAuth issuer's URL. */
  issuer: Schema.NonEmptyString,
  /** The URL of the daemon's `/mcp` endpoint. */
  resource: Schema.URL,
  /** The scope an access token must carry. */
  scope: Schema.NonEmptyString,
});

/** Selects the verifier for MCP requests. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The daemon embeds the authentication grammar in its settings.
export const authenticationSetting = Schema.Union(localSetting, oauthSetting);

/**
 * Tokens from environment variables, for a local experiment. The host is
 * `127.0.0.1` or `::1`, and the tokens expire one hour after startup.
 *
 * @category MCP authentication setting
 */
type LocalSetting = typeof localSetting.Type;

/**
 * Access tokens the issuer signed with RS256 for the resource, with the
 * claims `sub`, `client_id` and `agent_id`.
 *
 * @category MCP authentication setting
 */
type OAuthSetting = typeof oauthSetting.Type;

/** How MCP callers prove who they are. */
export type AuthenticationSetting = typeof authenticationSetting.Type;

const LOCAL_ISSUER = "urn:social-harness:local";
const LOCAL_TOKEN_LIFETIME_SECONDS = 3600;

const isVerifiedClaims = Schema.is(
  Schema.Struct({
    sub: Schema.NonEmptyString,
    client_id: Schema.NonEmptyString,
    agent_id: Schema.NonEmptyString,
    exp: Schema.optional(Schema.Number),
    scope: Schema.optional(Schema.String),
  }),
);

/** Supplies the MCP bearer check and the issuer used to derive agent identities. */
export const mcpAuthentication = Effect.fn("mcpAuthentication")(function* (
  authentication: AuthenticationSetting,
  host: string,
  port: number,
  serverSubject: string,
) {
  if ("mode" in authentication) {
    const { tokenEnvBySubject } = authentication;
    return yield* localAuthentication(
      host,
      port,
      tokenEnvBySubject,
      serverSubject,
    );
  }
  return yield* oauthAuthentication(authentication);
});

/** Loads the credentials once, binding them to this listener and a single expiry. */
const localAuthentication = Effect.fn("localAuthentication")(function* (
  host: string,
  port: number,
  tokenEnvBySubject: LocalSetting["tokenEnvBySubject"],
  serverSubject: string,
) {
  if (host !== "127.0.0.1" && host !== "::1") {
    return yield* Effect.fail(
      "Local authentication requires a loopback host: 127.0.0.1 or ::1",
    );
  }
  if (!Object.hasOwn(tokenEnvBySubject, serverSubject)) {
    return yield* Effect.fail(
      "Add the server agent subject to authentication.tokenEnvBySubject",
    );
  }

  const urlHost = host === "::1" ? "[::1]" : host;
  const resource = new URL(`http://${urlHost}:${port}/mcp`);
  const loadedAt = yield* Clock.currentTimeMillis;
  const expiresAt = Math.floor(loadedAt / 1000) + LOCAL_TOKEN_LIFETIME_SECONDS;
  const subjectByToken = yield* loadLocalTokens(tokenEnvBySubject);
  const bearerAuth: BearerAuthMiddlewareOptions = {
    expectedResource: resource,
    verifier: localTokenVerifier(subjectByToken, resource, expiresAt),
  };
  return {
    issuer: LOCAL_ISSUER,
    resource,
    bearerAuth,
    metadataRouter: undefined,
  };
});

/** Reads each subject's token from its environment variable. Every token is distinct. */
const loadLocalTokens = Effect.fnUntraced(function* (
  tokenEnvBySubject: LocalSetting["tokenEnvBySubject"],
) {
  const subjectByToken = new Map<string, string>();
  for (const [subject, variable] of Object.entries(tokenEnvBySubject)) {
    const tokenConfig = Config.redacted(Config.nonEmptyString(variable));
    const secret = yield* Effect.mapError(
      tokenConfig,
      () => `Set ${variable} to the local bearer token for ${subject}`,
    );
    const token = Redacted.value(secret);
    if (subjectByToken.has(token)) {
      return yield* Effect.fail(
        `Give ${subject} a distinct local bearer token in ${variable}`,
      );
    }
    subjectByToken.set(token, subject);
  }
  return subjectByToken;
});

function localTokenVerifier(
  subjectByToken: ReadonlyMap<string, string>,
  resource: URL,
  expiresAt: number,
): OAuthTokenVerifier {
  return {
    verifyAccessToken: (token) => {
      const subject = subjectByToken.get(token);
      if (subject === undefined) {
        return Promise.reject(invalidToken());
      }
      return Promise.resolve({
        token,
        clientId: subject,
        scopes: [],
        resource,
        expiresAt,
        extra: { issuer: LOCAL_ISSUER, subject, agentId: subject },
      });
    },
  };
}

/** Loads issuer metadata and verifies signed access tokens for its resource. */
const oauthAuthentication = Effect.fn("oauthAuthentication")(function* (
  setting: OAuthSetting,
) {
  const { issuer, resource, scope } = setting;
  const discovery = Effect.tryPromise(() =>
    discoverAuthorizationServerMetadata(issuer),
  );
  const metadata = yield* Effect.orElseSucceed(discovery, () => undefined);
  if (typeof metadata?.jwks_uri !== "string") {
    return yield* Effect.fail(
      `The OAuth issuer ${issuer} did not answer with its configuration. Check authentication.issuer and that the server can reach it.`,
    );
  }

  const issuerKeys = createRemoteJWKSet(new URL(metadata.jwks_uri));
  const bearerAuth: BearerAuthMiddlewareOptions = {
    requiredScopes: [scope],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
    verifier: {
      verifyAccessToken: (token) =>
        verifyOAuthToken(token, issuer, resource, issuerKeys),
    },
  };
  const metadataRouter = mcpAuthMetadataRouter({
    oauthMetadata: metadata,
    resourceServerUrl: resource,
    scopesSupported: [scope],
  });
  return { issuer, resource, bearerAuth, metadataRouter };
});

// eslint-disable-next-line agent-code-guard/async-keyword -- The MCP SDK's authorization API is promise-based.
async function verifyOAuthToken(
  token: string,
  issuer: string,
  resource: URL,
  issuerKeys: JWTVerifyGetKey,
) {
  const verifying = jwtVerify(token, issuerKeys, {
    issuer,
    audience: resource.href,
    algorithms: ["RS256"],
  });
  const verified = await verifying.catch(() => undefined);
  if (verified === undefined || !isVerifiedClaims(verified.payload)) {
    throw invalidToken();
  }
  const claims = verified.payload;
  const scopes = claims.scope?.split(" ") ?? [];
  return {
    token,
    clientId: claims.client_id,
    scopes,
    expiresAt: claims.exp,
    extra: { issuer, subject: claims.sub, agentId: claims.agent_id },
  };
}

function invalidToken() {
  return new OAuthError(OAuthErrorCode.InvalidToken, "Invalid token");
}
