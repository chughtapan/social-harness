/** @file Authentication of MCP callers, by a local token or an OAuth issuer. */
import { discoverAuthorizationServerMetadata } from "@modelcontextprotocol/client";
import {
  type BearerAuthMiddlewareOptions,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthMetadataRouter,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/express";
import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import { Clock, Config, Effect, Either, Redacted, Schema } from "effect";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

const serverAgentEnvironment = Config.all({
  /** The subject of the Server Agent's access token. Every other subject is a Client Agent's user. */
  SHARNESS_MCP_SERVER_AGENT_SUBJECT: Config.nonEmptyString(
    "SHARNESS_MCP_SERVER_AGENT_SUBJECT",
  ),
});

/**
 * What the `mcp` adapter reads, with the variables of one way to
 * authenticate.
 *
 * @category MCP variables
 */
type McpVariables = Config.Config.Success<typeof serverAgentEnvironment>;

const localEnvironment = Config.all({
  /**
   * Each subject and its bearer token, as `subject=token` pairs separated by
   * commas. It includes the Server Agent's subject. Each token is nonempty
   * and distinct.
   */
  SHARNESS_MCP_LOCAL_TOKENS: Config.redacted(
    Config.nonEmptyString("SHARNESS_MCP_LOCAL_TOKENS"),
  ),
});

/**
 * Tokens from the environment, for a local experiment. The host is
 * `127.0.0.1` or `::1`, and the tokens expire one hour after startup. When
 * it is set, the OAuth variables are not read.
 *
 * @category MCP variables
 */
type McpLocalVariables = Config.Config.Success<typeof localEnvironment>;

const localConfig = Config.map(
  localEnvironment,
  (local: McpLocalVariables) => ({
    mode: "local" as const,
    tokens: local.SHARNESS_MCP_LOCAL_TOKENS,
  }),
);

const oauthEnvironment = Config.all({
  /** The OAuth issuer's URL. */
  SHARNESS_MCP_OAUTH_ISSUER: Config.nonEmptyString("SHARNESS_MCP_OAUTH_ISSUER"),
  /** The URL of the server's `/mcp` endpoint. */
  SHARNESS_MCP_OAUTH_RESOURCE: Config.url("SHARNESS_MCP_OAUTH_RESOURCE"),
  /** The scope an access token must carry. */
  SHARNESS_MCP_OAUTH_SCOPE: Config.nonEmptyString("SHARNESS_MCP_OAUTH_SCOPE"),
});

/**
 * Access tokens the issuer signed with RS256 for the resource, with the
 * claims `sub`, `client_id` and `agent_id`.
 *
 * @category MCP variables
 */
type McpOAuthVariables = Config.Config.Success<typeof oauthEnvironment>;

const oauthConfig = Config.map(
  oauthEnvironment,
  (oauth: McpOAuthVariables) => ({
    mode: "oauth" as const,
    issuer: oauth.SHARNESS_MCP_OAUTH_ISSUER,
    resource: oauth.SHARNESS_MCP_OAUTH_RESOURCE,
    scope: oauth.SHARNESS_MCP_OAUTH_SCOPE,
  }),
);

const authenticationConfig = Config.orElse(localConfig, () => oauthConfig);

/** How MCP callers prove who they are. Its `mode` names the way. */
type AuthenticationConfig = Config.Config.Success<typeof authenticationConfig>;

/** What the `mcp` adapter reads from the environment: the Server Agent's subject and how MCP callers prove who they are. */
export const mcpConfig = Config.zipWith(
  serverAgentEnvironment,
  authenticationConfig,
  (agent: McpVariables, authentication) => ({
    serverSubject: agent.SHARNESS_MCP_SERVER_AGENT_SUBJECT,
    authentication,
  }),
);

const LOCAL_ISSUER = "urn:social-harness:local";

/** The addresses local tokens are served on, each as it is written in a URL. */
const LOOPBACK_URL_HOSTS: Readonly<Record<string, string>> = {
  "127.0.0.1": "127.0.0.1",
  "::1": "[::1]",
};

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
  authentication: AuthenticationConfig,
  host: string,
  port: number,
  serverSubject: string,
) {
  if (authentication.mode === "local") {
    return yield* localAuthentication(
      authentication,
      host,
      port,
      serverSubject,
    );
  }
  return yield* oauthAuthentication(authentication);
});

/** Loads the credentials once, binding them to this listener and a single expiry. */
const localAuthentication = Effect.fn("localAuthentication")(function* (
  { tokens }: LocalAuthenticationConfig,
  host: string,
  port: number,
  serverSubject: string,
) {
  const urlHost = LOOPBACK_URL_HOSTS[host];
  if (urlHost === undefined) {
    return yield* Effect.fail(
      "Set SHARNESS_HOST to 127.0.0.1 or ::1: SHARNESS_MCP_LOCAL_TOKENS is served only on a loopback address.",
    );
  }
  const subjectByToken = yield* readLocalTokens(tokens);
  const subjects = [...subjectByToken.values()];
  if (!subjects.includes(serverSubject)) {
    return yield* Effect.fail(
      "Add the token of the subject in SHARNESS_MCP_SERVER_AGENT_SUBJECT to SHARNESS_MCP_LOCAL_TOKENS.",
    );
  }

  const resource = new URL(`http://${urlHost}:${port}/mcp`);
  const loadedAt = yield* Clock.currentTimeMillis;
  const expiresAt = Math.floor(loadedAt / 1000) + LOCAL_TOKEN_LIFETIME_SECONDS;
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

type LocalAuthenticationConfig = Extract<
  AuthenticationConfig,
  { mode: "local" }
>;

/** The subject of each token in `subject=token` pairs. Every token is nonempty and distinct. */
function readLocalTokens(tokens: Redacted.Redacted) {
  const subjectByToken = new Map<string, string>();
  for (const pair of Redacted.value(tokens).split(",")) {
    const separator = pair.indexOf("=");
    const subject = pair.slice(0, separator);
    const token = pair.slice(separator + 1);
    if (separator < 1 || token === "") {
      return Either.left(
        "Write SHARNESS_MCP_LOCAL_TOKENS as subject=token pairs separated by commas",
      );
    }
    if (subjectByToken.has(token)) {
      return Either.left(
        `Give ${subject} a distinct token in SHARNESS_MCP_LOCAL_TOKENS`,
      );
    }
    subjectByToken.set(token, subject);
  }
  return Either.right(subjectByToken);
}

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
      return Promise.resolve(
        verifiedToken(token, {
          issuer: LOCAL_ISSUER,
          subject,
          clientId: subject,
          agentId: subject,
          scopes: [],
          resource,
          expiresAt,
        }),
      );
    },
  };
}

/** Loads issuer metadata and verifies signed access tokens for its resource. */
const oauthAuthentication = Effect.fn("oauthAuthentication")(function* ({
  issuer,
  resource,
  scope,
}: OAuthAuthenticationConfig) {
  const discovery = Effect.tryPromise(() =>
    discoverAuthorizationServerMetadata(issuer),
  );
  const metadata = yield* Effect.orElseSucceed(discovery, () => undefined);
  if (typeof metadata?.jwks_uri !== "string") {
    return yield* Effect.fail(
      `The OAuth issuer ${issuer} did not answer with its configuration. Check SHARNESS_MCP_OAUTH_ISSUER and that the server can reach it.`,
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

type OAuthAuthenticationConfig = Extract<
  AuthenticationConfig,
  { mode: "oauth" }
>;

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
  return verifiedToken(token, {
    issuer,
    subject: claims.sub,
    clientId: claims.client_id,
    agentId: claims.agent_id,
    scopes,
    expiresAt: claims.exp,
  });
}

/** Who a token was verified to be, however it was verified. */
interface VerifiedCaller {
  readonly issuer: string;
  readonly subject: string;
  readonly clientId: string;
  readonly agentId: string;
  readonly scopes: string[];
  readonly resource?: URL;
  readonly expiresAt?: number;
}

/** What the MCP SDK keeps for a verified token. The adapter reads the caller's identity from `extra`. */
function verifiedToken(token: string, caller: VerifiedCaller) {
  const { issuer, subject, agentId, ...claims } = caller;
  return { token, ...claims, extra: { issuer, subject, agentId } };
}

function invalidToken() {
  return new OAuthError(OAuthErrorCode.InvalidToken, "Invalid token");
}
