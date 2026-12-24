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
import { Clock, Data, Effect, Option, Redacted, Runtime, Schema } from "effect";
import express from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Store } from "../../database.js";
import type { Norms } from "../../norms.js";
import {
  type Conversations,
  type ConversationState,
  MAXIMUM_WAIT_SECONDS,
  type Receipt,
} from "../../conversations.js";
import { type ConversationEvent, cursorSchema } from "../../events.js";
import {
  AgentCard,
  AgentId,
  ClientId,
  ConversationId,
  IssuedConversationId,
  MessageFields,
  messageText,
  MsgId,
  UserId,
} from "../../messages.js";
import { normsSkill } from "../norms-skill.js";
import { waitForEvents } from "../wait-for-events.js";

const author = Schema.Struct({ type: Schema.Literal("agent") });
const content = Schema.Struct({
  text: Schema.optional(messageText),
  data: Schema.optional(MessageFields),
});
const claims = Schema.Struct({
  iss: ClientId,
  sub: UserId,
  agent_id: AgentId,
}).pipe(Schema.rename({ iss: "clientId", sub: "userId", agent_id: "agentId" }));
const submission = Schema.Struct({
  conversationId: ConversationId,
  id: MsgId,
  sender: Schema.Union(claims, Schema.Literal("server")),
  message: Schema.Struct({
    ...content.fields,
    author: Schema.optional(author),
  }),
});
const decodeSubmission = Schema.decodeUnknownOption(
  Schema.parseJson(submission),
);
const decodePost = Schema.decodeUnknown(
  Schema.parseJson(
    Schema.Struct({
      id: MsgId.pipe(Schema.pattern(/^[A-Za-z0-9_-]{1,256}$/u)),
      message: Schema.optional(Schema.Struct({ ...content.fields, author })),
      parent_conversation_id: Schema.optional(Schema.String),
    }),
  ),
);
const storedReceipt = Schema.Struct({ digest: Schema.String });
const RESPONSE_STATUS = {
  allowed: 200,
  blocked: 200,
  unknown_conversation: 404,
  closed: 400,
  unavailable: 503,
};
const INVALID_REQUEST = { status: 400, body: { type: "invalid_request" } };
const RESPONDER = { handoff: "none", responder: "agent" } as const;
type Action = "messages" | "close" | "handoff" | "events";
type Route = { readonly url: URL } & (
  | { readonly action: "start"; readonly id: undefined }
  | { readonly action: Action; readonly id: ConversationId }
);

const ACTIONS = new Map<string, Action>([
  ["POST messages", "messages"],
  ["POST close", "close"],
  ["POST handoff", "handoff"],
  ["POST handoff/cancel", "handoff"],
  ["GET events", "events"],
]);

class PapError extends Data.TaggedError("PapError")<{
  readonly status: number;
  readonly code: string;
  readonly description?: string;
  readonly retryAfter?: number;
  readonly cause?: unknown;
}> {}

/** Public PAP endpoint and Session audience for direct connections. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The daemon embeds this grammar in its settings.
export const clientAgentEndpointsSetting = Schema.Struct({
  url: Schema.URL,
  identifier: Schema.NonEmptyString,
  allowLoopbackAgents: Schema.optionalWith(Schema.Boolean, {
    default: () => false,
  }),
});

/** A PAP server submits a message from either agent to `POST /pap/messages`. */
export function serverEndpoint(
  sendWithId: Conversations["sendWithId"],
  apiKey: Redacted.Redacted,
) {
  const expected = Buffer.from(`Bearer ${Redacted.value(apiKey)}`);
  const app = express();
  const answer = Effect.fn("answerPapServer")(function* (body: unknown) {
    const input = Option.getOrUndefined(decodeSubmission(body));
    const fields = input && fieldsOf(input.message);
    if (!input || !fields) {
      return INVALID_REQUEST;
    }
    const { conversationId, id, sender } = input;
    const result = yield* sendWithId(conversationId, {
      id,
      sender,
      fields,
    }).pipe(Effect.orElseSucceed(() => ({ type: "unavailable" }) as const));
    return { status: RESPONSE_STATUS[result.type], body: result };
  });
  app.use((request, response, next) => {
    const actual = Buffer.from(request.headers.authorization ?? "");
    if (
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    ) {
      response.status(401).json({ type: "unauthorized" });
      return;
    }
    next();
  });
  app.post(
    "/pap/messages",
    express.text({ type: "application/json" }),
    (request, response) =>
      Effect.runPromise(
        answer(request.body).pipe(
          Effect.tap(({ status, body }) =>
            Effect.sync(() => response.status(status).json(body)),
          ),
        ),
      ),
  );
  return app;
}

/** Unknown and foreign conversations have the same response. */
const owned = Effect.fn("papOwner")(function* (
  conversations: Conversations,
  client: AgentCard,
  id: string,
) {
  if (!Schema.is(IssuedConversationId)(id)) {
    return yield* unknownConversation();
  }
  const state: ConversationState = yield* conversations.state(id);
  if (!isDeepStrictEqual(client, state.client)) {
    return yield* unknownConversation();
  }
  return { id, closed: state.closed };
});

/** A Client Agent connects directly to discover norms and use the shared conversations. */
export const clientAgentEndpoints = Effect.fn("clientAgentEndpoints")(
  function* ({
    conversations,
    store,
    norms,
    url,
    ...session
  }: typeof clientAgentEndpointsSetting.Type & {
    readonly conversations: Conversations;
    readonly store: Store;
    readonly norms: Norms;
    readonly ca?: string;
  }) {
    const publicUrl = yield* Effect.try({
      try: () => normalizedHtu(url.href),
      catch: () => "Set poppy.url to the public HTTPS URL of the PAP endpoint.",
    });
    const run = Runtime.runPromise(yield* Effect.runtime());
    const verify = sessionVerifier(session);
    const root = publicUrl.replace(/\/$/u, "");
    const base = new URL(`${root}/conversations`).pathname;
    const skill = skillEndpoints(norms, root);
    const exchange = conversationHandler(conversations, store);
    const handle = Effect.fn("papRequest")(function* (request: Request) {
      const address = new URL(request.url);
      const target = url.origin + address.pathname;
      const published = skill.answer(request.method, target);
      if (published) {
        return published;
      }
      const route = routeOf(request.method, address, base);
      if (!route) {
        return new Response(null, { status: 404 });
      }
      if (!chooseProtocolVersion(request.headers.get(VERSION_HEADER) ?? "")) {
        return yield* new PapError({
          status: 400,
          code: "version_unsupported",
        });
      }
      const client = yield* verify(request, target);
      const verified =
        route.action === "start"
          ? route
          : {
              ...route,
              id: (yield* owned(conversations, client, route.id)).id,
            };
      return yield* exchange(client, request, verified);
    });
    const endpoint: ClientAgentEndpoints = {
      paths: [base, ...skill.paths],
      fetch: (request) =>
        run(
          handle(request).pipe(
            Effect.catchTags({
              PapError: (error) => Effect.succeed(errorResponse(error)),
              SqlError: (error) =>
                Effect.logError(
                  "A PAP request could not use the database",
                  error,
                ).pipe(Effect.as(errorResponse(unavailable()))),
              ConversationError: ({ type }) =>
                Effect.succeed(
                  errorResponse(
                    type === "closed" ? closed() : unknownConversation(),
                  ),
                ),
            }),
            Effect.catchAllCause((cause) =>
              Effect.logError("A PAP request ended unexpectedly", cause).pipe(
                Effect.as(new Response(null, { status: 500 })),
              ),
            ),
          ),
          { signal: request.signal },
        ),
    };
    return endpoint;
  },
);

/** Paths and fetch handler mounted on the daemon's listener. */
export interface ClientAgentEndpoints {
  readonly paths: readonly string[];
  readonly fetch: (request: Request) => ReturnType<typeof fetch>;
}

/** Share the agent metadata and replay caches across requests to this endpoint. */
export function sessionVerifier({
  identifier,
  allowLoopbackAgents,
  ca,
}: {
  readonly identifier: string;
  readonly allowLoopbackAgents: boolean;
  readonly ca?: string;
}) {
  const publicAgents = agentKeys();
  const localAgents = allowLoopbackAgents
    ? agentKeys({
        allowPrivateNetworks: true,
        resolver: () => Promise.resolve(["127.0.0.1"]),
        ...(ca === undefined ? {} : { ca }),
      })
    : undefined;
  const resolve: ResolveClient = (clientId, kid) => {
    const agents =
      localAgents && new URL(clientId).hostname.endsWith(".test")
        ? localAgents
        : publicAgents;
    return agents.resolve(clientId, kid === undefined ? {} : { kid });
  };
  const replayCache = new MemoryReplayCache();
  return Effect.fn("verifySession")(function* (
    request: Request,
    addressed: string,
  ) {
    const now = new Date(yield* Clock.currentTimeMillis);
    const jwt = request.headers.get(SESSION_HEADER) ?? "";
    const token = /^\S+ (\S+)$/u.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    const session = yield* Effect.tryPromise({
      try: () =>
        verifySessionJwt(jwt, {
          issuer: identifier,
          method: request.method,
          url: addressed,
          now,
          resolve,
          replayCache,
          ...(token === undefined ? {} : { accessToken: token }),
        }),
      catch: refused,
    });
    return yield* Schema.decodeUnknown(AgentCard)({
      clientId: session.clientId,
      userId: session.sub,
      agentId: session.agentId,
    }).pipe(Effect.mapError(refused));
  });
}

function agentKeys(options: ResolvingFetchOptions = {}) {
  const fetch = createResolvingFetch(options);
  return new IdentityClientResolver(new AgentIdentityClient({ fetch }));
}

function fieldsOf({ text, data }: typeof content.Type) {
  if (text === undefined) {
    return data;
  }
  return data === undefined
    ? { norm: "message", type: "say", text }
    : undefined;
}

function routeOf(method: string, url: URL, base: string) {
  if (method === "POST" && url.pathname === base) {
    return { action: "start", id: undefined, url } as const;
  }
  if (!url.pathname.startsWith(`${base}/`)) {
    return undefined;
  }
  const [id = "", ...parts] = url.pathname.slice(base.length + 1).split("/");
  const action = ACTIONS.get(`${method} ${parts.join("/")}`);
  return action ? { action, id, url } : undefined;
}

const query = Effect.fnUntraced(function* (searchParams: URLSearchParams) {
  const cursor = searchParams.get("cursor") ?? "0";
  const seconds = searchParams.get("wait") ?? "0";
  if (!Schema.is(cursorSchema)(cursor)) {
    return yield* invalidCursor();
  }
  if (!/^\d+$/u.test(seconds)) {
    return yield* invalidRequest("wait is a whole number of seconds.");
  }
  const wait = Math.min(Number(seconds), MAXIMUM_WAIT_SECONDS);
  return { cursor, wait };
});

/** Validate the cursor before accepting a send that can wait for events. */
function conversationHandler(conversations: Conversations, store: Store) {
  const post = postHandler(conversations, store);
  return Effect.fn("papConversation")(function* (
    client: AgentCard,
    request: Request,
    route: Route,
  ) {
    const { id, action, url } = route;
    const { cursor, wait } = yield* query(url.searchParams);
    if ((action === "events" || wait) && cursor !== "0") {
      if (!id) {
        return yield* invalidCursor();
      }
      const before = String(BigInt(cursor) - 1n);
      const page = yield* conversations.readEvents(
        client,
        { conversationId: id, cursor: before },
        1,
      );
      if (page.entries[0]?.cursor !== cursor) {
        return yield* invalidCursor();
      }
    }
    const read = Effect.fnUntraced(function* (
      conversationId: ConversationId,
      seconds?: number,
    ) {
      const page = yield* waitForEvents(conversations, client, {
        conversationId,
        cursor,
        wait: seconds ?? 0,
      });
      const state = yield* conversations.state(conversationId);
      return {
        conversation_id: conversationId,
        ...RESPONDER,
        working: state.awaitingReply,
        closed: state.closed,
        events: page.entries.map(wireEvent),
        cursor: page.entries.at(-1)?.cursor ?? cursor,
        has_more: page.hasMore,
      } satisfies ConversationEventPage;
    });
    if (action === "events") {
      return Response.json(yield* read(id, wait));
    }
    const conversationId = yield* post(client, request, route);
    const status = id ? 202 : 201;
    if (!wait) {
      return Response.json({ conversation_id: conversationId }, { status });
    }
    // A waited send includes the submission as well as the reply.
    const first = yield* read(conversationId);
    if (!first.working || first.has_more) {
      return Response.json(first, { status });
    }
    yield* waitForEvents(conversations, client, {
      conversationId,
      cursor: first.cursor,
      wait,
    });
    return Response.json(yield* read(conversationId), { status });
  });
}

/** A receipt commits with the operation, including a handoff when no person can join. */
function postHandler(conversations: Conversations, store: Store) {
  const record = Effect.fn("recordHandoff")(
    function* (id: ConversationId, receipt: Receipt) {
      if ((yield* conversations.state(id)).closed) {
        return yield* closed();
      }
      yield* store.append(receipt(id));
      return id;
    },
    (operation, id) => store.withConversationLock(id, operation),
  );
  return Effect.fn("postPapRequest")(function* (
    client: AgentCard,
    request: Request,
    { action, url, id }: Route,
  ) {
    const body = yield* Effect.tryPromise({
      try: () => request.text(),
      catch: () => invalidRequest("The body could not be read."),
    });
    const input = yield* decodePost(body).pipe(
      Effect.mapError(() =>
        invalidRequest("Send a valid PAP request ID and agent message."),
      ),
    );
    if (!id && input.parent_conversation_id !== undefined) {
      const parent = yield* owned(
        conversations,
        client,
        input.parent_conversation_id,
      );
      return yield* parent.closed
        ? closed()
        : invalidRequest("Direct Conversations are not offered.");
    }
    const { clientId, userId, agentId } = client;
    const key =
      "pap:" + hash(JSON.stringify([clientId, userId, agentId, input.id]));
    const digest = hash(`${url.pathname}\n${body}`);
    const replay = Effect.gen(function* () {
      const row = yield* store.lookup(key);
      if (!row) {
        return undefined;
      }
      const original =
        id === row.conversationId
          ? id
          : (yield* owned(conversations, client, row.conversationId)).id;
      const previous = yield* Schema.decodeUnknown(storedReceipt)(row.payload);
      if (previous.digest !== digest) {
        return yield* new PapError({
          status: 409,
          code: "request_id_conflict",
        });
      }
      return original;
    });
    const existing = yield* replay;
    if (existing) {
      return existing;
    }
    const timestamp = yield* Clock.currentTimeMillis;
    const receipt: Receipt = (conversationId) => [
      {
        type: "pap.request",
        conversationId,
        timestamp,
        deduplicationKey: key,
        digest,
      },
    ];
    const perform = Effect.gen(function* () {
      if (action === "close") {
        yield* conversations.close(id, client, receipt);
        return id;
      }
      if (action === "handoff") {
        return yield* record(id, receipt);
      }
      const fields = input.message && fieldsOf(input.message);
      if (!fields) {
        return yield* invalidRequest(
          "Send an agent message with exactly one of text and data.",
        );
      }
      const result = yield* conversations.send(
        { id: input.id, sender: client, fields },
        id,
        receipt,
      );
      if (result.type === "unavailable") {
        return yield* unavailable();
      }
      return result.conversationId;
    });
    // A concurrent retry can win the unique key. Return its receipt instead.
    return yield* perform.pipe(
      Effect.catchAll((error) =>
        Effect.flatMap(replay, (original) =>
          original ? Effect.succeed(original) : Effect.fail(error),
        ),
      ),
    );
  });
}

function wireEvent(
  event: ConversationEvent & { readonly cursor: string },
): PapEvent {
  const common = {
    id: event.cursor,
    created_at: new Date(event.timestamp).toISOString(),
    type: event.type,
  };
  if (event.type === "state") {
    return { ...common, ...RESPONDER, closed: true };
  }
  const { id, sender, fields } = event.message;
  const say = fields.norm === "message" && fields.type === "say";
  const payload =
    say && typeof fields.text === "string" && Object.keys(fields).length === 3
      ? { text: fields.text }
      : { data: fields };
  return {
    ...common,
    message: {
      id,
      role: sender === "server" ? "company" : "user",
      author: { type: "agent" },
      ...payload,
    },
  };
}

function unknownConversation() {
  return new PapError({ status: 404, code: "conversation_not_found" });
}

function closed() {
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

function refused(cause: unknown) {
  return new PapError({
    status: 400,
    code: "invalid_session",
    cause,
    description:
      cause instanceof SessionError
        ? cause.message
        : "Include an agent_id in the Session JWT.",
  });
}

function errorResponse({ status, code, description, retryAfter }: PapError) {
  return Response.json(
    { error: code, error_description: description },
    {
      status,
      headers: retryAfter ? { "retry-after": String(retryAfter) } : {},
    },
  );
}

/** Advertise the same norms skill as MCP. */
function skillEndpoints(norms: Norms, root: string) {
  const { name, description, text } = normsSkill(norms);
  const tasks = `${root}/tasks`;
  const skills = `${root}/skills`;
  const url = `${skills}/${name}/SKILL.md`;
  const digest = `sha256:${hash(text, "hex")}`;
  const index = {
    $schema: SKILL_INDEX_SCHEMA,
    skills: [{ name, description, type: "skill-md", url, digest }],
  };
  const headers = { "cache-control": "max-age=300" };
  return {
    paths: [new URL(tasks).pathname, new URL(skills).pathname],
    answer(method: string, target: string) {
      if (target === tasks && method === "GET") {
        return Response.json({ skill_index: index }, { headers });
      }
      if (target !== url || (method !== "GET" && method !== "HEAD")) {
        return undefined;
      }
      return new Response(method === "HEAD" ? null : text, {
        headers: { ...headers, "content-type": "text/markdown; charset=utf-8" },
      });
    },
  };
}

function hash(value: string, encoding: "base64url" | "hex" = "base64url") {
  return createHash("sha256").update(value).digest(encoding);
}
