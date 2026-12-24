/** @file Personal Agent Protocol 1.0 conversation requests and event responses. */
import { Effect, ParseResult, Runtime, Schema } from "effect";
import type { Store } from "../../database.js";
import type { Norms } from "../../norms.js";
import {
  type ConversationEvent,
  cursorSchema,
  PAGE_SIZE,
} from "../../events.js";
import {
  type AgentCard,
  ConversationId,
  externalMsgId,
} from "../../messages.js";
import { type Conversations, MAXIMUM_WAIT_SECONDS } from "../../server.js";
import { content, fieldsOf, waitForEvents } from "./message.js";
import {
  conversationClosed,
  papRequests,
  PoppyError,
  unknownConversation,
  withoutAccounts,
} from "./requests.js";
import { PoppyId, sessionVerifier } from "./session.js";
import {
  type Account,
  type AccountSignIn,
  accountSignIn,
  signInSetting,
} from "./sign-in.js";
import { normsSkill } from "./tasks.js";

const postBody = Schema.Struct({
  id: PoppyId,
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
 * the company's `identifier`, `signIn` when personal agents can sign their
 * users in to an account, and `allowLoopbackAgents`, which lets personal
 * agents on this machine be verified, for tests and local runs.
 */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The daemon embeds this grammar in its settings.
export const poppySetting = Schema.Struct({
  url: Schema.URL,
  identifier: Schema.NonEmptyString,
  signIn: Schema.optional(signInSetting),
  allowLoopbackAgents: Schema.optional(Schema.Boolean),
});

/** Serve the configured PAP paths with the same conversations as the MCP adapter. */
export const poppyEndpoint = Effect.fn("poppyEndpoint")(function* ({
  server,
  store,
  norms,
  url,
  identifier,
  signIn,
  allowLoopbackAgents,
}: {
  readonly server: Conversations;
  readonly store: Store;
  readonly norms: Norms;
  readonly url: URL;
  readonly identifier: string;
  readonly signIn?: typeof signInSetting.Type;
  readonly allowLoopbackAgents: boolean;
}) {
  const verify = yield* sessionVerifier({ identifier, allowLoopbackAgents });
  const run = Runtime.runPromise(yield* Effect.runtime());
  const prefix = url.pathname.replace(/\/$/u, "");
  const base = `${prefix}/conversations`;
  const skill = normsSkill(
    norms,
    `${url.origin}${prefix}`,
    signIn !== undefined,
  );
  const accounts =
    signIn === undefined
      ? undefined
      : yield* accountSignIn({
          issuer: identifier,
          resource: new URL(base, url.origin),
          scopes: signIn.scopes,
        });
  const requests = papRequests(server, store, signIn?.scopes ?? [], accounts);
  const answer = (request: Request) =>
    Effect.gen(function* () {
      const addressed = new URL(new URL(request.url).pathname, url.origin);
      const published = skill.answer(request.method, addressed.href);
      if (published !== undefined) {
        return published;
      }
      if (addressed.pathname === accounts?.metadataPath) {
        return accounts.metadata(request.method);
      }
      const route = routeOf(request.method, addressed.pathname, base);
      if (route === undefined) {
        return new Response(null, { status: 404 });
      }
      if (!/^1\.\d+$/u.test(request.headers.get("poppy-version") ?? "")) {
        return yield* new PoppyError({
          status: 400,
          code: "version_unsupported",
        });
      }
      const session = yield* verify(request, addressed);
      const signIn = yield* signInOf(request, session.clientId, accounts);
      const conversations = conversationsOf(server, requests, session, signIn);
      const query = yield* queryOf(new URL(request.url).searchParams);
      if (route.kind === "events") {
        return json(
          200,
          yield* conversations.read(
            yield* conversationIdOf(route.conversationId),
            query,
          ),
        );
      }
      const body = yield* Effect.tryPromise({
        try: () => request.text(),
        catch: () => invalidRequest("The body could not be read."),
      });
      return yield* conversations.post(route, addressed.pathname, body, query);
    }).pipe(
      Effect.catchTags({
        SessionRefused: ({ description }) =>
          Effect.succeed(
            errorResponse(
              new PoppyError({
                status: 400,
                code: "invalid_session",
                description,
              }),
            ),
          ),
        PoppyError: (error) => Effect.succeed(errorResponse(error)),
        ConversationError: ({ type }) =>
          Effect.succeed(
            errorResponse(
              type === "closed" ? conversationClosed() : unknownConversation(),
            ),
          ),
      }),
      Effect.catchAllCause((cause) =>
        Effect.logError("A PAP request ended unexpectedly", cause).pipe(
          Effect.as(new Response(null, { status: 500 })),
        ),
      ),
    );
  const endpoint: PoppyEndpoint = {
    paths: [
      base,
      new URL(skill.tasksUrl).pathname,
      `${prefix}/skills`,
      ...(accounts === undefined ? [] : [accounts.metadataPath]),
    ],
    fetch: (request) => run(answer(request), { signal: request.signal }),
    account: requests.account,
    requestSignIn: requests.requestSignIn,
    forHosts: accounts
      ? withoutAccounts(server, store, requests.unsigned)
      : server,
  };
  return endpoint;
});

/** The endpoint: the paths of its requests, each with the paths under it, and the fetch handler that answers them. */
export interface PoppyEndpoint
  extends Pick<Requests, "account" | "requestSignIn"> {
  readonly forHosts: Conversations;
  readonly paths: readonly string[];
  // eslint-disable-next-line agent-code-guard/promise-type -- The HTTP adapter takes a fetch handler, which answers with a promise.
  readonly fetch: (request: Request) => Promise<Response>;
}

/**
 * The sign-in of a request. Where personal agents can sign in, it is the
 * account the request's access token is for, if it has one, and a refused
 * token is answered with a challenge. Elsewhere there is none, and an access
 * token is not read: with no protected resource metadata to say otherwise,
 * Poppy has a signed-in personal agent send the company's default token to
 * every endpoint, and the Session's `ath` already covers it.
 */
function signInOf(
  request: Request,
  clientId: string,
  accounts?: AccountSignIn,
) {
  if (accounts === undefined) {
    return Effect.succeed(undefined);
  }
  return accounts.account(request, clientId).pipe(
    Effect.catchTag("TokenRefused", () =>
      Effect.fail(
        new PoppyError({
          status: 401,
          code: "invalid_token",
          challenge: accounts.challenge("invalid_token"),
        }),
      ),
    ),
  );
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

function conversationsOf(
  server: Conversations,
  requests: Requests,
  client: AgentCard,
  signedIn?: Account,
) {
  const caller = { client, signedIn };
  const access = (id: ConversationId) => requests.access(id, caller);
  const validateCursor = cursorValidator(server, requests, client);
  const read = Effect.fn("readPapEvents")(function* (
    id: ConversationId,
    query: Query,
  ) {
    const state = yield* access(id);
    yield* validateCursor(id, query.cursor ?? "0");
    if (state.changed) {
      yield* requests.bind(id, caller);
    }
    const page = yield* waitForEvents(
      pagesOf(server, requests, client, id),
      query,
    );
    const { closed, awaitingReply } = yield* access(id);
    return {
      conversation_id: id,
      events: page.entries,
      cursor: page.entries.at(-1)?.id ?? query.cursor ?? "0",
      has_more: page.hasMore,
      working: yield* requests.working(id, awaitingReply, signedIn),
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
    const conversationId = yield* requests.accept(
      caller,
      { requestId: input.id, path, body },
      (receipt) =>
        Effect.gen(function* () {
          if (id && route.kind === "close") {
            yield* server.close(id, client, receipt);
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
          const result = yield* server.send(
            { sender: client, id: externalMsgId.make(input.id), fields },
            id,
            receipt,
          );
          if (result.type === "unavailable") {
            return yield* new PoppyError({
              status: 503,
              code: "org.social-harness/unavailable",
              retryAfter: 5,
            });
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
    yield* waitForEvents(pagesOf(server, requests, client, conversationId), {
      cursor: first.cursor,
      wait: query.wait,
    });
    return json(status, yield* read(conversationId, { cursor: query.cursor }));
  });
  return { read, post };
}

function cursorValidator(
  server: Conversations,
  requests: Requests,
  client: AgentCard,
) {
  return Effect.fn("validateCursor")(function* (
    conversationId: ConversationId,
    cursor: string,
  ) {
    if (!cursor || cursor === "0") {
      return;
    }
    const before = String(BigInt(cursor) - 1n);
    const page = yield* server.readEvents(
      client,
      { conversationId, cursor: before },
      1,
    );
    if (
      page.entries[0]?.cursor !== cursor &&
      (yield* requests.authorizations(conversationId, before))[0]?.id !== cursor
    ) {
      return yield* invalidCursor();
    }
  });
}

/** Merge PAP authorization requests with visible conversation events in commit order. */
function pagesOf(
  server: Conversations,
  requests: Requests,
  client: AgentCard,
  conversationId: ConversationId,
) {
  return Effect.fnUntraced(function* (cursor: string) {
    const page = yield* server.readEvents(client, { conversationId, cursor });
    const authorizations =
      page.cursor === cursor
        ? []
        : yield* requests.authorizations(conversationId, cursor);
    const events = [
      ...page.entries.map(wireEvent),
      ...authorizations.filter(
        (event) => BigInt(event.id) <= BigInt(page.cursor),
      ),
    ].sort((a, b) => Number(BigInt(a.id) - BigInt(b.id)));
    return {
      entries: events.slice(0, PAGE_SIZE),
      cursor: page.cursor,
      hasMore: page.hasMore || events.length > PAGE_SIZE,
    };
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
  return new PoppyError({ status: 400, code: "invalid_cursor" });
}

/** The conversation an id in a path names. An id that is not a conversation id names none. */
function conversationIdOf(conversationId: string) {
  return Schema.decodeUnknown(ConversationId)(conversationId).pipe(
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
  return new PoppyError({ status: 400, code: "invalid_request", description });
}

function json(status: number, body: object) {
  return Response.json(body, { status });
}

/**
 * The response for a Poppy error, with `Retry-After` when it has a wait and
 * `WWW-Authenticate` when it has a challenge. An error without a code has no
 * body.
 */
function errorResponse({
  status,
  code,
  description,
  retryAfter,
  challenge,
}: PoppyError) {
  const headers = {
    ...(retryAfter === undefined ? {} : { "retry-after": String(retryAfter) }),
    ...(challenge === undefined ? {} : { "www-authenticate": challenge }),
  };
  return code === undefined
    ? new Response(null, { status, headers })
    : Response.json(
        {
          error: code,
          ...(description === undefined
            ? {}
            : { error_description: description }),
        },
        { status, headers },
      );
}
