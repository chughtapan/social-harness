/**
 * @file The Personal Agent Protocol 1.0 endpoints that personal agents call
 * directly. The `poppy` setting turns them on. A server that has its own PAP
 * endpoints uses `server-endpoint.ts` instead.
 */
import { Effect, ParseResult, Runtime, Schema } from "effect";
import { createHash } from "node:crypto";
import type { Store } from "../../database.js";
import type { Norms } from "../../norms.js";
import {
  type Conversations,
  MAXIMUM_WAIT_SECONDS,
} from "../../conversations.js";
import { type ConversationEvent, cursorSchema } from "../../events.js";
import {
  type AgentCard,
  type ConversationId,
  IssuedConversationId,
  MsgId,
} from "../../messages.js";
import { normsSkill } from "../norms-skill.js";
import { waitForEvents } from "../wait-for-events.js";
import { content, fieldsOf } from "./message.js";
import {
  conversationClosed,
  PapError,
  papRequests,
  unavailable,
  unknownConversation,
} from "./requests.js";
import { PapId, sessionVerifier } from "./session.js";

const postBody = Schema.Struct({
  id: PapId,
  message: Schema.optional(
    Schema.Struct({
      author: Schema.Struct({ type: Schema.String }),
      ...content,
    }),
  ),
  parent_conversation_id: Schema.optional(Schema.String),
});
type Requests = ReturnType<typeof papRequests>;
interface Query {
  readonly cursor?: string;
  readonly wait?: number;
}
/** A request that changes a conversation: a message, a request for a person or its cancel, or a close. */
type Action = "messages" | "handoff" | "cancel" | "close";

/** What a request asks, and of which conversation. */
type Route =
  | { readonly kind: "start" }
  | { readonly kind: "events"; readonly conversationId: string }
  | { readonly kind: Action; readonly conversationId: string };

/**
 * The `poppy` setting: the public `url` under which the endpoint is served,
 * the company's `identifier`, and `allowLoopbackAgents`, which lets personal
 * agents on this machine be verified, for tests and local runs.
 */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The daemon embeds this grammar in its settings.
export const clientAgentEndpointsSetting = Schema.Struct({
  url: Schema.URL,
  identifier: Schema.NonEmptyString,
  allowLoopbackAgents: Schema.optionalWith(Schema.Boolean, {
    default: () => false,
  }),
});

/** Serve the configured PAP paths with the same conversations as the MCP adapter. */
export const clientAgentEndpoints = Effect.fn("clientAgentEndpoints")(
  function* ({
    conversations,
    store,
    norms,
    url,
    identifier,
    allowLoopbackAgents,
  }: {
    readonly conversations: Conversations;
    readonly store: Store;
    readonly norms: Norms;
    readonly url: URL;
    readonly identifier: string;
    readonly allowLoopbackAgents: boolean;
  }) {
    const verify = yield* sessionVerifier({ identifier, allowLoopbackAgents });
    const run = Runtime.runPromise(yield* Effect.runtime());
    const prefix = url.pathname.replace(/\/$/u, "");
    const base = `${prefix}/conversations`;
    const skill = skillEndpoints(norms, `${url.origin}${prefix}`);
    const requests = papRequests(conversations, store);
    const answer = (request: Request) =>
      Effect.gen(function* () {
        const { pathname, searchParams } = new URL(request.url);
        const addressed = new URL(pathname, url.origin);
        const published = skill.answer(request.method, addressed.href);
        if (published !== undefined) {
          return published;
        }
        const route = routeOf(request.method, addressed.pathname, base);
        if (route === undefined) {
          return new Response(null, { status: 404 });
        }
        if (!/^1\.\d+$/u.test(request.headers.get("poppy-version") ?? "")) {
          return yield* new PapError({
            status: 400,
            code: "version_unsupported",
          });
        }
        const client = yield* verify(request, addressed);
        const { read, post } = requestHandlers(conversations, requests, client);
        const query = yield* queryOf(searchParams);
        if (route.kind === "events") {
          return json(
            200,
            yield* read(yield* conversationIdOf(route.conversationId), query),
          );
        }
        const body = yield* Effect.tryPromise({
          try: () => request.text(),
          catch: () => invalidRequest("The body could not be read."),
        });
        return yield* post(route, addressed.pathname, body, query);
      }).pipe(
        Effect.catchTags({
          SessionRefused: ({ description }) =>
            Effect.succeed(
              errorResponse(
                new PapError({
                  status: 400,
                  code: "invalid_session",
                  description,
                }),
              ),
            ),
          PapError: (error) => Effect.succeed(errorResponse(error)),
          SqlError: (error) =>
            Effect.logError(
              "A PAP request could not use the database",
              error,
            ).pipe(Effect.as(errorResponse(unavailable()))),
          ConversationError: ({ type }) =>
            Effect.succeed(
              errorResponse(
                type === "closed"
                  ? conversationClosed()
                  : unknownConversation(),
              ),
            ),
        }),
        Effect.catchAllCause((cause) =>
          Effect.logError("A PAP request ended unexpectedly", cause).pipe(
            Effect.as(new Response(null, { status: 500 })),
          ),
        ),
      );
    const endpoint: ClientAgentEndpoints = {
      paths: [base, ...skill.paths],
      fetch: (request) => run(answer(request), { signal: request.signal }),
    };
    return endpoint;
  },
);

/** The endpoint: the paths of its requests, each with the paths under it, and the fetch handler that answers them. */
export interface ClientAgentEndpoints {
  readonly paths: readonly string[];
  // eslint-disable-next-line agent-code-guard/promise-type -- The HTTP adapter takes a fetch handler, which answers with a promise.
  readonly fetch: (request: Request) => Promise<Response>;
}

/** What a request to `pathname` with `method` asks, or undefined for a path or method the endpoint does not serve. */
function routeOf(
  method: string,
  pathname: string,
  base: string,
): Route | undefined {
  if (pathname === base) {
    return method === "POST" ? { kind: "start" } : undefined;
  }
  const [, conversationId, ...rest] = pathname.slice(base.length).split("/");
  const action = rest.join("/");
  const kinds = {
    "POST messages": "messages",
    "GET events": "events",
    "POST handoff": "handoff",
    "POST handoff/cancel": "cancel",
    "POST close": "close",
  } as const;
  const kind = Object.entries(kinds).find(
    ([request]) => request === `${method} ${action}`,
  )?.[1];
  return pathname.startsWith(`${base}/`) &&
    conversationId !== undefined &&
    kind !== undefined
    ? { kind, conversationId }
    : undefined;
}

/**
 * Reads `cursor` and `wait`. A cursor is an event id; `wait` is a whole
 * number of seconds, held at most `MAXIMUM_WAIT_SECONDS`.
 */
function queryOf(parameters: URLSearchParams) {
  const cursor = parameters.get("cursor");
  const wait = parameters.get("wait");
  if (cursor !== null && !Schema.is(cursorSchema)(cursor)) {
    return Effect.fail(invalidCursor());
  }
  if (wait !== null && !/^\d+$/u.test(wait)) {
    return Effect.fail(invalidRequest("wait is a whole number of seconds."));
  }
  return Effect.succeed({
    cursor: cursor ?? undefined,
    wait:
      wait === null || Number(wait) === 0
        ? undefined
        : Math.min(Number(wait), MAXIMUM_WAIT_SECONDS),
  });
}

function requestHandlers(
  conversations: Conversations,
  requests: Requests,
  client: AgentCard,
) {
  const access = (id: ConversationId) => requests.access(id, client);
  const validateCursor = cursorValidator(conversations, client);
  const read = Effect.fn("readPapEvents")(function* (
    id: ConversationId,
    query: Query,
  ) {
    yield* access(id);
    yield* validateCursor(id, query.cursor ?? "0");
    const page = yield* waitForEvents(conversations, client, {
      conversationId: id,
      ...query,
    });
    const { closed, awaitingReply } = yield* access(id);
    return {
      conversation_id: id,
      events: page.entries.map(wireEvent),
      // A PAP cursor is the ID of an event, so an empty page repeats the last one.
      cursor: page.entries.at(-1)?.cursor ?? query.cursor ?? "0",
      has_more: page.hasMore,
      working: awaitingReply,
      handoff: "none",
      responder: "agent",
      closed,
    };
  });
  const post = Effect.fn("postPapRequest")(function* (
    route: Exclude<Route, { kind: "events" }>,
    path: string,
    body: string,
    query: Query,
  ) {
    const input = yield* decodeBody(postBody, body);
    const id =
      route.kind === "start"
        ? undefined
        : yield* conversationIdOf(route.conversationId);
    if (id) {
      yield* access(id);
      if (query.wait) {
        yield* validateCursor(id, query.cursor ?? "0");
      }
    } else if (input.parent_conversation_id !== undefined) {
      const parent = yield* access(
        yield* conversationIdOf(input.parent_conversation_id),
      );
      return yield* parent.closed
        ? conversationClosed()
        : invalidRequest("Direct Conversations are not offered.");
    } else if (query.wait && query.cursor && query.cursor !== "0") {
      return yield* invalidCursor();
    }
    const conversationId = yield* requests.once(
      client,
      { requestId: input.id, path, body },
      (receipt) =>
        Effect.gen(function* () {
          if (id && route.kind === "close") {
            yield* conversations.close(id, client, receipt);
            return id;
          }
          if (id && (route.kind === "handoff" || route.kind === "cancel")) {
            yield* requests.record(id, receipt);
            return id;
          }
          const fields = input.message && fieldsOf(input.message);
          if (!fields || input.message?.author.type !== "agent") {
            return yield* invalidRequest(
              "Send an agent message with exactly one of text and data.",
            );
          }
          const result = yield* conversations.send(
            { sender: client, id: MsgId.make(input.id), fields },
            id,
            receipt,
          );
          if (result.type === "unavailable") {
            return yield* unavailable();
          }
          return result.conversationId;
        }),
    );
    const status = id ? 202 : 201;
    if (query.wait === undefined) {
      return json(status, { conversation_id: conversationId });
    }
    const first = yield* read(conversationId, { cursor: query.cursor });
    if (!first.working || first.has_more) {
      return json(status, first);
    }
    yield* waitForEvents(conversations, client, {
      conversationId,
      cursor: first.cursor,
      wait: query.wait,
    });
    return json(status, yield* read(conversationId, { cursor: query.cursor }));
  });
  return { read, post };
}

function cursorValidator(conversations: Conversations, client: AgentCard) {
  return Effect.fn("validateCursor")(function* (
    conversationId: ConversationId,
    cursor: string,
  ) {
    if (!cursor || cursor === "0") {
      return;
    }
    const before = String(BigInt(cursor) - 1n);
    const page = yield* conversations.readEvents(
      client,
      { conversationId, cursor: before },
      1,
    );
    if (page.entries[0]?.cursor !== cursor) {
      return yield* invalidCursor();
    }
  });
}

function wireEvent(event: ConversationEvent & { readonly cursor: string }) {
  const common = {
    id: event.cursor,
    created_at: new Date(event.timestamp).toISOString(),
    type: event.type,
  };
  if (event.type === "state") {
    return { ...common, handoff: "none", responder: "agent", closed: true };
  }
  const { id, sender, fields } = event.message;
  const isText = fields.norm === "message" && fields.type === "say";
  const content =
    isText &&
    typeof fields.text === "string" &&
    Object.keys(fields).length === 3
      ? { text: fields.text }
      : { data: fields };
  return {
    ...common,
    message: {
      id,
      role: sender === "server" ? "company" : "user",
      author: { type: "agent" },
      ...content,
    },
  };
}

function invalidCursor() {
  return new PapError({ status: 400, code: "invalid_cursor" });
}

/** The conversation an id in a path names. An id that is not a conversation id names none. */
function conversationIdOf(conversationId: string) {
  return Schema.decodeUnknown(IssuedConversationId)(conversationId).pipe(
    Effect.catchTag("ParseError", () => Effect.fail(unknownConversation())),
  );
}

/** Decodes a request body, refusing a malformed one with `invalid_request`. */
function decodeBody<A, I>(schema: Schema.Schema<A, I>, body: string) {
  return Schema.decodeUnknown(Schema.parseJson(schema))(body).pipe(
    Effect.catchTag("ParseError", (error) =>
      Effect.fail(invalidRequest(problems(error))),
    ),
  );
}

/** What a decoding failure found, one problem a line: the path of the value and what was wrong with it. */
function problems(error: ParseResult.ParseError) {
  return ParseResult.ArrayFormatter.formatErrorSync(error)
    .map(({ path, message }) => `${path.join(".")}: ${message}`)
    .join("\n");
}

function invalidRequest(description: string) {
  return new PapError({ status: 400, code: "invalid_request", description });
}

function json(status: number, body: object) {
  return Response.json(body, { status });
}

/** The response for a PAP error, with `Retry-After` when it has a wait. */
function errorResponse({ status, code, description, retryAfter }: PapError) {
  return Response.json(
    {
      error: code,
      ...(description === undefined ? {} : { error_description: description }),
    },
    {
      status,
      headers:
        retryAfter === undefined ? {} : { "retry-after": String(retryAfter) },
    },
  );
}

const SKILL_INDEX_SCHEMA =
  "https://schemas.agentskills.io/discovery/0.2.0/schema.json";
const CACHE_CONTROL = "max-age=300";

/** Serve the tasks index and its skill from the public PAP endpoint. */
function skillEndpoints(norms: Norms, url: string) {
  const { name, description, text } = normsSkill(norms);
  const tasksUrl = `${url}/tasks`;
  const skillsUrl = `${url}/skills`;
  const skillUrl = `${skillsUrl}/${name}/SKILL.md`;
  const tasks = {
    skill_index: {
      $schema: SKILL_INDEX_SCHEMA,
      skills: [
        {
          name,
          description,
          type: "skill-md",
          url: skillUrl,
          digest: `sha256:${createHash("sha256").update(text).digest("hex")}`,
        },
      ],
    },
  };
  return {
    paths: [new URL(tasksUrl).pathname, new URL(skillsUrl).pathname],
    answer: (method: string, addressed: string): Response | undefined => {
      if (method === "GET" && addressed === tasksUrl) {
        return Response.json(tasks, {
          headers: { "cache-control": CACHE_CONTROL },
        });
      }
      if (addressed !== skillUrl || (method !== "GET" && method !== "HEAD")) {
        return undefined;
      }
      return new Response(method === "GET" ? text : null, {
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          "cache-control": CACHE_CONTROL,
        },
      });
    },
  };
}
