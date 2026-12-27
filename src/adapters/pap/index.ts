/** @file PAP endpoints for Client Agents and for servers that already speak PAP. */
import {
  AgentIdentityClient,
  chooseProtocolVersion,
  type ConversationEventPage,
  normalizedHtu,
  type ConversationEvent as PapEvent,
  SESSION_HEADER,
  SessionError,
  SKILL_INDEX_SCHEMA,
  VERSION_HEADER,
} from "@datalayer/personal-agent-protocol";
import {
  createResolvingFetch,
  IdentityClientResolver,
  MemoryReplayCache,
  type ResolveClient,
  type ResolvingFetchOptions,
  verifySessionJwt,
} from "@datalayer/personal-agent-protocol/server";
import { SqlClient, type SqlError } from "@effect/sql";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  type Cause,
  Clock,
  Config,
  Data,
  Effect,
  Either,
  Option,
  Predicate,
  RcMap,
  Redacted,
  Runtime,
  Schema,
} from "effect";
import express, {
  type ErrorRequestHandler,
  type Express,
  type Request as ExpressRequest,
  type Response as ExpressResponse,
  type RequestHandler,
} from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type ConversationEvent,
  type Conversations,
  cursorSchema,
  MAXIMUM_WAIT_SECONDS,
  type WithCursor,
} from "../../conversations.js";
import { AgentCard } from "../../identity.js";
import {
  ConversationId,
  IssuedConversationId,
  type Message,
  MessageFields,
  MsgId,
  newConversationId,
} from "../../messages.js";
import { isSay, type NormsSkill, say } from "../../norms/index.js";

const papClientAgentsEnvironment = Config.all({
  /** The public HTTPS URL the endpoints are served under. Conversations are at `{url}/conversations`. */
  SHARNESS_PAP_CLIENT_AGENTS_URL: Config.url("SHARNESS_PAP_CLIENT_AGENTS_URL"),
  /** The company's identifier, which Session JWTs name as their audience: its OAuth issuer, or `https://` and its domain. */
  SHARNESS_PAP_CLIENT_AGENTS_IDENTIFIER: Config.nonEmptyString(
    "SHARNESS_PAP_CLIENT_AGENTS_IDENTIFIER",
  ),
  /** Default false. For local runs, resolves `.test` agent hostnames to `127.0.0.1` over HTTPS. */
  SHARNESS_PAP_CLIENT_AGENTS_ALLOW_LOCAL_AGENTS: Config.boolean(
    "SHARNESS_PAP_CLIENT_AGENTS_ALLOW_LOCAL_AGENTS",
  ).pipe(Config.withDefault(false)),
});

/**
 * What the `pap-client-agents` adapter reads. It serves the PAP endpoints to Client
 * Agents itself, while the Server Agent uses MCP.
 *
 * @category PAP variables
 */
type PapClientAgentsVariables = Config.Config.Success<
  typeof papClientAgentsEnvironment
>;

const papEnvironment = Config.all({
  /** The key the PAP server presents as a bearer token. */
  SHARNESS_PAP_API_KEY: Config.redacted(
    Config.nonEmptyString("SHARNESS_PAP_API_KEY"),
  ),
});

/**
 * What the `pap` adapter reads. It serves `POST /pap/messages` and the norms
 * skill to an existing PAP server.
 *
 * @category PAP variables
 */
type PapVariables = Config.Config.Success<typeof papEnvironment>;

const ACTIONS = new Map<string, Action>([
  ["POST messages", "messages"],
  ["POST close", "close"],
  ["POST handoff", "handoff"],
  ["POST handoff/cancel", "handoff"],
  ["GET events", "events"],
]);

const decodeAgentCard = Schema.decodeUnknown(AgentCard);

const isIssuedConversationId = Schema.is(IssuedConversationId);

const isCursor = Schema.is(cursorSchema);

const RESPONDER = { handoff: "none", responder: "agent" } as const;

const agentAuthor = Schema.Struct({ type: Schema.Literal("agent") });

/** A string with no unpaired surrogates, which UTF-8 cannot encode. */
const wellFormedString = Schema.String.pipe(
  Schema.filter((value) => !/\p{Surrogate}/u.test(value), {
    identifier: "WellFormedUnicodeString",
  }),
);

/** The largest size of a message's text, measured in bytes of its JSON encoding. */
const MAXIMUM_TEXT_BYTES = 32_768;

/** Text must fit its JSON representation before the adapter maps it to a message. */
const messageText = wellFormedString.pipe(
  Schema.filter(
    (text) => Buffer.byteLength(JSON.stringify(text)) <= MAXIMUM_TEXT_BYTES,
  ),
);

const messageContent = Schema.Struct({
  text: Schema.optional(messageText),
  data: Schema.optional(MessageFields),
});

type MessageContent = typeof messageContent.Type;

const clientPost = Schema.Struct({
  id: MsgId.pipe(Schema.pattern(/^[A-Za-z0-9_-]{1,256}$/u)),
  message: Schema.optional(
    Schema.Struct({ ...messageContent.fields, author: agentAuthor }),
  ),
  parent_conversation_id: Schema.optional(Schema.String),
});

type ClientPost = typeof clientPost.Type;

const decodeClientPost = Schema.decodeUnknown(Schema.parseJson(clientPost));

const SKILL_CACHING = { "cache-control": "max-age=300" };

const clientClaims = Schema.Struct({
  iss: AgentCard.fields.clientId,
  sub: AgentCard.fields.userId,
  agent_id: AgentCard.fields.agentId,
}).pipe(Schema.rename({ iss: "clientId", sub: "userId", agent_id: "agentId" }));

const serverSubmission = Schema.Struct({
  conversationId: ConversationId,
  id: MsgId,
  sender: Schema.Union(clientClaims, Schema.Literal("server")),
  message: Schema.Struct({
    ...messageContent.fields,
    author: Schema.optional(agentAuthor),
  }),
});

const decodeSubmission = Schema.decodeUnknownOption(
  Schema.parseJson(serverSubmission),
);

const decodeAlias = Schema.decodeUnknownOption(
  Schema.parseJson(
    Schema.Struct({ conversationId: ConversationId, alias: ConversationId }),
  ),
);

const INVALID_REQUEST = { status: 400, body: { type: "invalid_request" } };

const RESPONSE_STATUS = {
  allowed: 200,
  blocked: 200,
  unknown_conversation: 404,
  closed: 400,
  unavailable: 503,
};

/** Serves the endpoints for Client Agents that the `SHARNESS_PAP_CLIENT_AGENTS_*` variables describe. */
export const mountClientAgents = Effect.fn("mountClientAgents")(function* (
  app: Express,
  conversations: Conversations,
  skill: NormsSkill,
) {
  const variables: PapClientAgentsVariables = yield* papClientAgentsEnvironment;
  const endpoints = yield* clientAgentEndpoints({
    conversations,
    skill,
    url: variables.SHARNESS_PAP_CLIENT_AGENTS_URL,
    identifier: variables.SHARNESS_PAP_CLIENT_AGENTS_IDENTIFIER,
    allowLocalAgents: variables.SHARNESS_PAP_CLIENT_AGENTS_ALLOW_LOCAL_AGENTS,
  });
  mountClientAgentEndpoints(app, endpoints);
});

/** Paths and fetch handler mounted on the server's listener. */
interface ClientAgentEndpoints {
  readonly paths: readonly string[];
  readonly fetch: (request: Request) => ReturnType<typeof fetch>;
}

/** A Client Agent connects directly to discover norms and use the shared conversations. */
export const clientAgentEndpoints = Effect.fn("clientAgentEndpoints")(
  function* (options: EndpointsOptions) {
    const { conversations, skill, url, identifier } = options;
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.mapError(
      createMissingRequestTable(sql),
      () => "Could not create the pap_requests table in PostgreSQL.",
    );
    const requestLocks: RequestLocks = yield* RcMap.make({
      lookup: () => Effect.makeSemaphore(1),
    });
    const publicUrl = yield* Effect.try({
      try: () => normalizedHtu(url.href),
      catch: () =>
        "Set SHARNESS_PAP_CLIENT_AGENTS_URL to the public HTTPS URL of the PAP endpoints.",
    });
    const runtime = yield* Effect.runtime();
    const run = Runtime.runPromise(runtime);
    const rootUrl = publicUrl.replace(/\/$/u, "");
    const conversationsPath = new URL(`${rootUrl}/conversations`).pathname;
    const publishedSkill = publishSkill(skill, rootUrl);
    const context: EndpointContext = {
      conversations,
      sql,
      requestLocks,
      identifier,
      resolveClient: clientResolver(options),
      replayCache: new MemoryReplayCache(),
      publishedSkill,
      publicOrigin: url.origin,
      conversationsPath,
    };
    const skillPaths = [publishedSkill.tasksUrl, publishedSkill.skillsUrl].map(
      (skillUrl) => new URL(skillUrl).pathname,
    );
    const endpoints: ClientAgentEndpoints = {
      paths: [conversationsPath, ...skillPaths],
      fetch: (request) => {
        const answering = respondToClient(context, request);
        return run(answering, { signal: request.signal });
      },
    };
    return endpoints;
  },
);

/** The second IDs of conversations: for each alias, the conversation it names. */
export interface ConversationAliases {
  /** Makes `alias` name the conversation. An alias that names one already keeps it. */
  readonly add: (
    alias: ConversationId,
    conversationId: ConversationId,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /** The conversation `id` names: the one it is an alias of, or else `id`. */
  readonly resolve: (
    id: ConversationId,
  ) => Effect.Effect<ConversationId, SqlError.SqlError>;
}

/** The aliases kept in PostgreSQL, in a table created if the database lacks it. */
export const storedAliases = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.mapError(
    sql`CREATE TABLE IF NOT EXISTS pap_aliases (
      alias text PRIMARY KEY,
      conversation_id text NOT NULL
    )`,
    () => "Could not create the pap_aliases table in PostgreSQL.",
  );
  const aliases: ConversationAliases = {
    add: (alias, conversationId) =>
      sql`INSERT INTO pap_aliases (alias, conversation_id)
        VALUES (${alias}, ${conversationId}) ON CONFLICT DO NOTHING`.pipe(
        Effect.asVoid,
      ),
    resolve: (id) =>
      sql<{
        conversationId: ConversationId;
      }>`SELECT conversation_id AS "conversationId" FROM pap_aliases WHERE alias = ${id}`.pipe(
        Effect.map(([named]) => named?.conversationId ?? id),
      ),
  };
  return aliases;
}).pipe(Effect.withSpan("storedAliases"));

/**
 * Serves a PAP server that holds the key: `POST /pap/messages`, where it
 * submits a message from either agent, `POST /pap/conversations`, where it
 * gives a conversation an alias, and `GET /pap/tasks`, the tasks response
 * that lists the norms skill. Serves the skill's text to anyone at
 * `/pap/skills/norms/SKILL.md`, the `url` the tasks response gives it.
 */
export const mountServerEndpoint = Effect.fn("mountServerEndpoint")(function* (
  app: Express,
  { send }: Pick<Conversations, "send">,
  skill: NormsSkill,
  aliases: ConversationAliases,
) {
  const pap: PapVariables = yield* papEnvironment;
  const runtime = yield* Effect.runtime();
  const run = Runtime.runPromise(runtime);
  const requireKey = requireApiKey(pap.SHARNESS_PAP_API_KEY);
  const readBody = express.text({ type: "application/json" });
  app.post("/pap/messages", requireKey, readBody, (request, response) =>
    run(respondToServer(send, aliases, request, response)),
  );
  app.post("/pap/conversations", requireKey, readBody, (request, response) =>
    run(respondToAlias(aliases, request, response)),
  );
  const publishedSkill = publishSkill(skill, "/pap");
  const answer = toNodeHandler({
    fetch: ({ method, url }) => {
      const { pathname } = new URL(url);
      const found = answerSkillRequest(publishedSkill, method, pathname);
      return Promise.resolve(found ?? new Response(null, { status: 404 }));
    },
  });
  const answerSkill: RequestHandler = (request, response) =>
    answer(request, response);
  app.get(publishedSkill.tasksUrl, requireKey, answerSkill);
  app.get(publishedSkill.skillUrl, answerSkill);
});

/**
 * Serves the endpoints at their paths on the server's listener. A request
 * under them whose body the JSON parser refused gets PAP's `invalid_request`,
 * instead of the framework's HTML page.
 */
function mountClientAgentEndpoints(
  app: Express,
  { paths, fetch }: ClientAgentEndpoints,
) {
  const answer = toNodeHandler({ fetch });
  const readJson = express.json({ inflate: false });
  for (const path of paths) {
    app.all(`${path}{/*rest}`, readJson, (request, response) =>
      answer(request, response, request.body),
    );
  }
  // Express takes a handler of four parameters for an error handler.
  const refuseUnreadableBody: ErrorRequestHandler = (
    error: unknown,
    request,
    response,
    next,
  ) => {
    const isUnderPath = paths.some((path) => request.path.startsWith(path));
    const isParseFailure =
      Predicate.hasProperty(error, "type") &&
      error.type === "entity.parse.failed";
    if (!isUnderPath || !isParseFailure) {
      next(error);
      return;
    }
    response.status(400).json({
      error: "invalid_request",
      error_description: "The body is not JSON.",
    });
  };
  app.use(refuseUnreadableBody);
}

/**
 * Creates the table of accepted requests if the database lacks it. A row
 * holds a request's key, the digest of its path and body, and its conversation.
 */
function createMissingRequestTable(sql: SqlClient.SqlClient) {
  return sql`CREATE TABLE IF NOT EXISTS pap_requests (
    key text PRIMARY KEY,
    digest text NOT NULL,
    conversation_id text NOT NULL
  )`;
}

/** One lock for each request key, kept only while a post holds it or waits for it. */
type RequestLocks = RcMap.RcMap<string, Effect.Semaphore>;

/** What the endpoints for Client Agents take: their configuration and the shared conversations. */
interface EndpointsOptions {
  /** The public HTTPS URL the endpoints are served under. */
  readonly url: URL;
  /** The company's identifier, which Session JWTs name as their audience. */
  readonly identifier: string;
  /** Whether `.test` agent hostnames resolve to `127.0.0.1`. */
  readonly allowLocalAgents: boolean;
  readonly conversations: Conversations;
  readonly skill: NormsSkill;
  readonly ca?: string;
}

/** What requests to one PAP endpoint share. */
interface EndpointContext {
  readonly conversations: Conversations;
  /** The database that holds the accepted requests. */
  readonly sql: SqlClient.SqlClient;
  /** The locks of the posts in progress. */
  readonly requestLocks: RequestLocks;
  /** The audience its Session JWTs name. */
  readonly identifier: string;
  readonly resolveClient: ResolveClient;
  readonly replayCache: MemoryReplayCache;
  readonly publishedSkill: PublishedSkill;
  /** The origin that clients address, whatever host the request reached. */
  readonly publicOrigin: string;
  readonly conversationsPath: string;
}

/** Answers every request, with an error response when it fails. */
function respondToClient(context: EndpointContext, request: Request) {
  return answerClient(context, request).pipe(
    Effect.catchTags({
      PapError: (error) => Effect.succeed(errorResponse(error)),
      SqlError: databaseErrorResponse,
      ConversationError: ({ type }) =>
        Effect.succeed(errorResponse(CONVERSATION_ERRORS[type]())),
    }),
    Effect.catchAllCause(unexpectedErrorResponse),
  );
}

const answerClient = Effect.fn("papRequest")(function* (
  context: EndpointContext,
  request: Request,
) {
  const { conversations, publishedSkill } = context;
  const requestUrl = new URL(request.url);
  const publicTarget = context.publicOrigin + requestUrl.pathname;
  const skillResponse = answerSkillRequest(
    publishedSkill,
    request.method,
    publicTarget,
  );
  if (skillResponse !== undefined) {
    return skillResponse;
  }

  const route = routeOf(request.method, requestUrl, context.conversationsPath);
  if (route === undefined) {
    return new Response(null, { status: 404 });
  }
  const requestedVersion = request.headers.get(VERSION_HEADER) ?? "";
  if (!chooseProtocolVersion(requestedVersion)) {
    return yield* new PapError({ status: 400, code: "version_unsupported" });
  }

  const client = yield* verifySession(context, request, publicTarget);
  if (route.action === "start") {
    return yield* answerConversationRequest(context, client, request, route);
  }
  const { id } = yield* ownedConversation(conversations, client, route.id);
  const ownedRoute = { ...route, id };
  return yield* answerConversationRequest(context, client, request, ownedRoute);
});

/** The route a request names. Its conversation ID is not yet checked. */
function routeOf(method: string, url: URL, conversationsPath: string) {
  if (method === "POST" && url.pathname === conversationsPath) {
    return { action: "start", id: undefined, url } as const;
  }
  const conversationPrefix = `${conversationsPath}/`;
  if (!url.pathname.startsWith(conversationPrefix)) {
    return undefined;
  }
  const conversationPath = url.pathname.slice(conversationPrefix.length);
  const [id = "", ...actionParts] = conversationPath.split("/");
  const action = ACTIONS.get(`${method} ${actionParts.join("/")}`);
  if (action === undefined) {
    return undefined;
  }
  return { action, id, url };
}

type Action = "messages" | "close" | "handoff" | "events";

const verifySession = Effect.fn("verifySession")(function* (
  { identifier, resolveClient, replayCache }: EndpointContext,
  request: Request,
  addressed: string,
) {
  const currentTime = yield* Clock.currentTimeMillis;
  const sessionJwt = request.headers.get(SESSION_HEADER) ?? "";
  const authorization = request.headers.get("authorization") ?? "";
  const accessToken = /^\S+ (\S+)$/u.exec(authorization)?.[1];
  const presentedToken = accessToken === undefined ? {} : { accessToken };
  const session = yield* Effect.tryPromise({
    try: () =>
      verifySessionJwt(sessionJwt, {
        issuer: identifier,
        method: request.method,
        url: addressed,
        now: new Date(currentTime),
        resolve: resolveClient,
        replayCache,
        ...presentedToken,
      }),
    catch: invalidSession,
  });
  const decoding = decodeAgentCard({
    clientId: session.clientId,
    userId: session.sub,
    agentId: session.agentId,
  });
  return yield* Effect.mapError(decoding, invalidSession);
});

function invalidSession(cause: unknown) {
  const description =
    cause instanceof SessionError
      ? cause.message
      : "The Session JWT has an empty agent_id.";
  return new PapError({
    status: 400,
    code: "invalid_session",
    cause,
    description,
  });
}

/** Unknown and foreign conversations have the same response. */
const ownedConversation = Effect.fn("papOwner")(function* (
  conversations: Conversations,
  client: AgentCard,
  id: string,
) {
  if (!isIssuedConversationId(id)) {
    return yield* unknownConversation();
  }
  const state = yield* conversations.state(id);
  if (!isDeepStrictEqual(client, state.client)) {
    return yield* unknownConversation();
  }
  return { id, closed: state.closed };
});

/** Validate the cursor before accepting a send that can wait for events. */
const answerConversationRequest = Effect.fn("papConversation")(function* (
  context: EndpointContext,
  client: AgentCard,
  request: Request,
  route: Route,
) {
  const { conversations } = context;
  const { id, action, url } = route;
  const { cursor, wait } = yield* readQuery(url.searchParams);
  const returnsEvents = action === "events" || wait > 0;
  if (returnsEvents && cursor !== "0") {
    if (id === undefined) {
      return yield* invalidCursor();
    }
    yield* requireVisibleCursor(conversations, client, id, cursor);
  }
  if (action === "events") {
    const page = yield* readEventPage(conversations, client, id, cursor, wait);
    return Response.json(page);
  }

  const conversationId = yield* acceptPost(context, client, request, route);
  const status = id === undefined ? 201 : 202;
  if (wait === 0) {
    return Response.json({ conversation_id: conversationId }, { status });
  }

  // A waited send includes the submission as well as the reply.
  const readingPage = readEventPage(
    conversations,
    client,
    conversationId,
    cursor,
    0,
  );
  const submissionPage = yield* readingPage;
  if (!submissionPage.working || submissionPage.has_more) {
    return Response.json(submissionPage, { status });
  }
  yield* conversations.readEvents(client, {
    conversationId,
    cursor: submissionPage.cursor,
    wait,
  });
  const replyPage = yield* readingPage;
  return Response.json(replyPage, { status });
});

type Route = StartRoute | ConversationRoute;

/** Starts a conversation. */
interface StartRoute {
  readonly url: URL;
  readonly action: "start";
  readonly id: undefined;
}

/** Acts on a conversation the client owns. */
interface ConversationRoute {
  readonly url: URL;
  readonly action: Action;
  readonly id: ConversationId;
}

function readQuery(searchParams: URLSearchParams) {
  return Effect.gen(function* () {
    const cursor = searchParams.get("cursor") ?? "0";
    const seconds = searchParams.get("wait") ?? "0";
    if (!isCursor(cursor)) {
      return yield* invalidCursor();
    }
    if (!/^\d+$/u.test(seconds)) {
      return yield* invalidRequest("wait is a whole number of seconds.");
    }
    const wait = Math.min(Number(seconds), MAXIMUM_WAIT_SECONDS);
    return { cursor, wait };
  });
}

/** Fails unless the cursor is that of an event the client can see in the conversation. */
function requireVisibleCursor(
  conversations: Conversations,
  client: AgentCard,
  conversationId: ConversationId,
  cursor: string,
) {
  return Effect.gen(function* () {
    const precedingCursor = String(BigInt(cursor) - 1n);
    const page = yield* conversations.readEvents(client, {
      conversationId,
      cursor: precedingCursor,
    });
    const [event] = page.entries;
    if (event?.cursor !== cursor) {
      return yield* invalidCursor();
    }
  });
}

function readEventPage(
  conversations: Conversations,
  client: AgentCard,
  conversationId: ConversationId,
  cursor: string,
  wait: number,
) {
  return Effect.gen(function* () {
    const page = yield* conversations.readEvents(client, {
      conversationId,
      cursor,
      wait,
    });
    const state = yield* conversations.state(conversationId);
    const lastEvent = page.entries.at(-1);
    return {
      conversation_id: conversationId,
      ...RESPONDER,
      working: state.awaitingReply,
      closed: state.closed,
      events: page.entries.map(wireEvent),
      cursor: lastEvent?.cursor ?? cursor,
      has_more: page.hasMore,
    } satisfies ConversationEventPage;
  });
}

function wireEvent(event: WithCursor<ConversationEvent>): PapEvent {
  const common = {
    id: event.cursor,
    created_at: new Date(event.timestamp).toISOString(),
  };
  if (event.type === "closed") {
    return { ...common, ...RESPONDER, type: "state", closed: true };
  }
  const { id, sender, fields } = event.message;
  const role = sender === "server" ? "company" : "user";
  return {
    ...common,
    type: event.type,
    message: { id, role, author: { type: "agent" }, ...contentOf(fields) },
  };
}

/** The content that carries a message's fields: text for a `say` with nothing else in it, or else data. */
function contentOf(fields: Message["fields"]) {
  if (isSay(fields)) {
    return { text: fields.text };
  }
  return { data: fields };
}

/**
 * Does a request once, and returns the ID of its conversation. A repeated
 * request gets the conversation of the first. Copies of one request run one at
 * a time, so each later copy finds the first.
 */
const acceptPost = Effect.fn("postPapRequest")(function* (
  context: EndpointContext,
  client: AgentCard,
  request: Request,
  route: Route,
) {
  const { conversations, sql, requestLocks } = context;
  const body = yield* Effect.tryPromise({
    try: () => request.text(),
    catch: () => invalidRequest("The body could not be read."),
  });
  const post = yield* Effect.mapError(decodeClientPost(body), () =>
    invalidRequest("Send a valid PAP request ID and agent message."),
  );
  const parentId = post.parent_conversation_id;
  if (route.action === "start" && parentId !== undefined) {
    const parent = yield* ownedConversation(conversations, client, parentId);
    if (parent.closed) {
      return yield* conversationClosed();
    }
    return yield* invalidRequest("Direct Conversations are not offered.");
  }

  const { clientId, userId, agentId } = client;
  const requestIdentity = JSON.stringify([clientId, userId, agentId, post.id]);
  const deduplicationKey = `pap:${hash(requestIdentity)}`;
  const digest = hash(`${route.url.pathname}\n${body}`);
  const acceptOnce = Effect.gen(function* () {
    const original = yield* originalConversation(
      context,
      client,
      deduplicationKey,
      digest,
      route.id,
    );
    if (original !== undefined) {
      return original;
    }
    const conversationId = yield* performPost(
      conversations,
      client,
      route,
      post,
    );
    yield* sql`INSERT INTO pap_requests (key, digest, conversation_id)
      VALUES (${deduplicationKey}, ${digest}, ${conversationId})`;
    return conversationId;
  });
  const waitThenAccept = Effect.gen(function* () {
    const lock = yield* RcMap.get(requestLocks, deduplicationKey);
    return yield* lock.withPermits(1)(acceptOnce);
  });
  return yield* Effect.scoped(waitThenAccept);
});

/**
 * The conversation of the request that first used the key, or nothing if none
 * has. Fails if that request was a different one.
 */
function originalConversation(
  { conversations, sql }: EndpointContext,
  client: AgentCard,
  deduplicationKey: string,
  digest: string,
  routeId?: ConversationId,
) {
  return Effect.gen(function* () {
    const [stored] = yield* sql<{
      digest: string;
      conversationId: string;
    }>`SELECT digest, conversation_id AS "conversationId" FROM pap_requests WHERE key = ${deduplicationKey}`;
    if (stored === undefined) {
      return undefined;
    }
    // The route's own conversation has already passed the owner check.
    const original =
      routeId !== undefined && stored.conversationId === routeId
        ? routeId
        : (yield* ownedConversation(
            conversations,
            client,
            stored.conversationId,
          )).id;
    if (stored.digest !== digest) {
      return yield* new PapError({ status: 409, code: "request_id_conflict" });
    }
    return original;
  });
}

/** Does what the request asks, and returns the ID of its conversation. */
function performPost(
  conversations: Conversations,
  client: AgentCard,
  { action, id }: Route,
  post: ClientPost,
) {
  return Effect.gen(function* () {
    if (action === "close") {
      yield* conversations.close(id, client);
      return id;
    }
    if (action === "handoff") {
      // No person can join, so a handoff changes nothing in an open conversation.
      const { closed } = yield* conversations.state(id);
      if (closed) {
        return yield* conversationClosed();
      }
      return id;
    }
    const fields = post.message && fieldsOf(post.message);
    if (fields === undefined) {
      return yield* invalidRequest(
        "Send an agent message with exactly one of text and data.",
      );
    }
    const message = { id: post.id, sender: client, fields };
    // An owned conversation has its ID. A start gets a new one.
    const conversationId = id ?? (yield* newConversationId);
    yield* conversations.send(conversationId, message);
    return conversationId;
  });
}

/** The message fields that PAP content carries, or nothing if it has both text and data or neither. */
function fieldsOf({ text, data }: MessageContent) {
  if (text === undefined) {
    return data;
  }
  if (data !== undefined) {
    return undefined;
  }
  return say(text);
}

/**
 * Advertise the same norms skill as MCP. `rootUrl` is a URL, or a path for a
 * skill whose `url` is relative to the tasks endpoint that lists it.
 */
function publishSkill(
  { name, description, text }: NormsSkill,
  rootUrl: string,
): PublishedSkill {
  const tasksUrl = `${rootUrl}/tasks`;
  const skillsUrl = `${rootUrl}/skills`;
  const skillUrl = `${skillsUrl}/${name}/SKILL.md`;
  const digest = `sha256:${hash(text, "hex")}`;
  const skill = { name, description, type: "skill-md", url: skillUrl, digest };
  const index = { $schema: SKILL_INDEX_SCHEMA, skills: [skill] };
  return { text, index, tasksUrl, skillsUrl, skillUrl };
}

/** The norms skill, its index and the URLs that serve them. */
interface PublishedSkill {
  readonly text: string;
  readonly index: object;
  readonly tasksUrl: string;
  /** The URL that every skill is served under. */
  readonly skillsUrl: string;
  readonly skillUrl: string;
}

/** Answers a request for the skill or its index, and returns nothing for any other. */
function answerSkillRequest(
  { text, index, tasksUrl, skillUrl }: PublishedSkill,
  method: string,
  target: string,
) {
  if (target === tasksUrl && method === "GET") {
    return Response.json({ skill_index: index }, { headers: SKILL_CACHING });
  }
  const readsSkill = method === "GET" || method === "HEAD";
  if (target !== skillUrl || !readsSkill) {
    return undefined;
  }
  const headers = {
    ...SKILL_CACHING,
    "content-type": "text/markdown; charset=utf-8",
  };
  const body = method === "HEAD" ? null : text;
  return new Response(body, { headers });
}

/** Finds an agent's keys. An agent under `.test` is on this machine when local agents are allowed. */
function clientResolver(options: EndpointsOptions): ResolveClient {
  const { allowLocalAgents, ca } = options;
  const publicAgents = agentKeys({});
  const testAgents = allowLocalAgents ? loopbackAgentKeys(ca) : publicAgents;
  return (clientId, kid) => {
    const { hostname } = new URL(clientId);
    const agents = hostname.endsWith(".test") ? testAgents : publicAgents;
    const key = kid === undefined ? {} : { kid };
    return agents.resolve(clientId, key);
  };
}

function loopbackAgentKeys(ca?: string) {
  const certificateAuthority = ca === undefined ? {} : { ca };
  return agentKeys({
    allowPrivateNetworks: true,
    resolver: () => Promise.resolve(["127.0.0.1"]),
    ...certificateAuthority,
  });
}

function agentKeys(options: ResolvingFetchOptions) {
  const fetch = createResolvingFetch(options);
  return new IdentityClientResolver(new AgentIdentityClient({ fetch }));
}

function hash(value: string, encoding: "base64url" | "hex" = "base64url") {
  return createHash("sha256").update(value).digest(encoding);
}

function requireApiKey(apiKey: Redacted.Redacted): RequestHandler {
  const expected = Buffer.from(`Bearer ${Redacted.value(apiKey)}`);
  return (request, response, next) => {
    const actual = Buffer.from(request.headers.authorization ?? "");
    const authorized =
      actual.length === expected.length && timingSafeEqual(actual, expected);
    if (!authorized) {
      response.status(401).json({ type: "unauthorized" });
      return;
    }
    next();
  };
}

const respondToServer = Effect.fnUntraced(function* (
  send: Conversations["send"],
  aliases: ConversationAliases,
  request: ExpressRequest,
  response: ExpressResponse,
) {
  const answer = yield* answerPapServer(send, aliases, request.body);
  response.status(answer.status).json(answer.body);
});

/** Keeps the alias a PAP server gives a conversation. */
const respondToAlias = Effect.fn("respondToAlias")(function* (
  aliases: ConversationAliases,
  request: ExpressRequest,
  response: ExpressResponse,
) {
  const named = Option.getOrUndefined(decodeAlias(request.body));
  if (named === undefined) {
    response.status(INVALID_REQUEST.status).json(INVALID_REQUEST.body);
    return;
  }
  const added = yield* Effect.either(
    aliases.add(named.alias, named.conversationId),
  );
  const status = Either.match(added, {
    onLeft: () => RESPONSE_STATUS.unavailable,
    onRight: () => 204,
  });
  response.status(status).end();
});

const answerPapServer = Effect.fn("answerPapServer")(function* (
  send: Conversations["send"],
  aliases: ConversationAliases,
  body: unknown,
) {
  const submission = Option.getOrUndefined(decodeSubmission(body));
  if (submission === undefined) {
    return INVALID_REQUEST;
  }
  const { conversationId, id, sender, message } = submission;
  const fields = fieldsOf(message);
  if (fields === undefined) {
    return INVALID_REQUEST;
  }
  const sending = Effect.gen(function* () {
    const named = yield* aliases.resolve(conversationId);
    return yield* send(named, { id, sender, fields });
  });
  const result = yield* sending.pipe(
    Effect.map((sent) => ({ ...sent, conversationId })),
    Effect.catchTag("ConversationError", ({ type }) =>
      Effect.succeed({ type }),
    ),
    Effect.orElseSucceed(() => ({ type: "unavailable" }) as const),
  );
  return { status: RESPONSE_STATUS[result.type], body: result };
});

const CONVERSATION_ERRORS = {
  closed: conversationClosed,
  unknown_conversation: unknownConversation,
  unavailable,
};

const databaseErrorResponse = Effect.fnUntraced(function* (
  error: SqlError.SqlError,
) {
  yield* Effect.logError("A PAP request could not use the database", error);
  return errorResponse(unavailable());
});

const unexpectedErrorResponse = Effect.fnUntraced(function* (
  cause: Cause.Cause<unknown>,
) {
  yield* Effect.logError("A PAP request ended unexpectedly", cause);
  return new Response(null, { status: 500 });
});

function errorResponse({ status, code, description, retryAfter }: PapError) {
  const body = { error: code, error_description: description };
  const headers = retryAfter ? { "retry-after": String(retryAfter) } : {};
  return Response.json(body, { status, headers });
}

class PapError extends Data.TaggedError("PapError")<{
  readonly status: number;
  readonly code: string;
  readonly description?: string;
  readonly retryAfter?: number;
  readonly cause?: unknown;
}> {}

function unknownConversation() {
  return new PapError({ status: 404, code: "conversation_not_found" });
}

function conversationClosed() {
  return new PapError({ status: 409, code: "conversation_closed" });
}

function invalidCursor() {
  return new PapError({ status: 400, code: "invalid_cursor" });
}

function invalidRequest(description: string) {
  return new PapError({ status: 400, code: "invalid_request", description });
}

function unavailable() {
  return new PapError({
    status: 503,
    code: "org.social-harness/unavailable",
    retryAfter: 5,
  });
}
