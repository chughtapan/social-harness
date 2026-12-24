/**
 * @file The Poppy conversation endpoint: the conversations of the Personal
 * Agent Protocol 1.0, served to personal agents for the server agent. A
 * personal agent and its user are the owner of a client, and a Poppy
 * conversation is one of that client's conversations, with the same id. A
 * conversation that used the user's account belongs to that account too.
 */

import { Data, Effect, Either, ParseResult, Runtime, Schema } from "effect";
import { createHash } from "node:crypto";
import type { SignIn, SignInRequest, StoredMessage } from "../../database.js";
import { type AgentName, ConversationId } from "../../messages.js";
import { actObject, type Norms, readAct, writeAct } from "../../norms.js";
import {
  type Failure,
  MAXIMUM_WAIT_SECONDS,
  type Server,
} from "../../server.js";
import { clientAgentName } from "./message.js";
import { PoppyId, sessionVerifier } from "./session.js";
import { type AccountSignIn, accountSignIn, signInSetting } from "./sign-in.js";
import { normsSkill } from "./tasks.js";

/** The largest place a message can have: the largest value of the database's integer `sequence`. */
const LAST_PLACE = 2_147_483_647;

/** How many seconds a personal agent waits to send again a message whose check could not run. */
const RETRY_AFTER_SECONDS = 5;

/** A message a personal agent sends. Fields this endpoint does not read pass unread, as Poppy requires. */
const PoppyMessage = Schema.Struct({
  author: Schema.Struct({ type: Schema.String }),
  text: Schema.optional(Schema.String),
  data: Schema.optional(
    Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  ),
  context: Schema.optional(Schema.Unknown),
  extensions: Schema.optional(Schema.Unknown),
});

/** The body of a request that starts a conversation. A parent conversation would make it a Direct Conversation. */
const StartBody = Schema.Struct({
  id: PoppyId,
  message: PoppyMessage,
  parent_conversation_id: Schema.optional(Schema.Unknown),
});

/** The body of a request that sends a message. */
const MessageBody = Schema.Struct({ id: PoppyId, message: PoppyMessage });

/** The body of a handoff, cancel or close request. */
const ActionBody = Schema.Struct({ id: PoppyId });

/** A request that changes a conversation: a message, a request for a person or its cancel, or a close. */
type Action = "messages" | "handoff" | "cancel" | "close";

/** What a request asks, and of which conversation. */
type Route =
  | { readonly kind: "start" }
  | { readonly kind: "events"; readonly conversationId: string }
  | { readonly kind: Action; readonly conversationId: string };

/**
 * A request's `cursor` and `wait`. A cursor is the place of a message, and
 * what comes after that message it is `past`: the message alone, the sign-in
 * asked for after it, or the closing.
 */
interface Query {
  readonly cursor?: {
    readonly after: number;
    readonly past: "message" | "sign-in" | "closed";
  };
  readonly wait?: number;
}

/**
 * A Poppy error response: its status, its `error` code and an
 * `error_description` when there are, and its `WWW-Authenticate` challenge
 * when it is about an access token.
 */
class PoppyError extends Data.TaggedError("PoppyError")<{
  readonly status: number;
  readonly code?: string;
  readonly description?: string;
  readonly retryAfter?: number;
  readonly challenge?: string;
}> {}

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

/**
 * Makes the endpoint: a fetch handler for the requests under
 * `{url}/conversations`. `url` is the public URL the company's poppy.json
 * gives, which `htu` names, and `identifier` the company's identifier, which
 * Session JWTs name as their audience.
 *
 * With norms, a message is an act in `data`, as `actObject` decodes it, and
 * every stored act is shown as `data`; the endpoint also serves the tasks
 * response and the skill that teach a personal agent the norms, and names
 * the skill when it refuses a message. Without norms, a message is `text`.
 * Each message replies to the conversation's newest message, because Poppy
 * messages name none.
 *
 * With `signIn`, `identifier` is the company's OAuth issuer, a request can
 * carry an access token for the user's account, and the endpoint serves its
 * protected resource metadata. Without it, a request with an access token is
 * refused.
 */
export const poppyEndpoint = Effect.fn("poppyEndpoint")(function* ({
  server,
  norms,
  url,
  identifier,
  signIn,
  allowLoopbackAgents,
}: {
  readonly server: Server;
  readonly norms?: Norms;
  readonly url: URL;
  readonly identifier: string;
  readonly signIn?: typeof signInSetting.Type;
  readonly allowLoopbackAgents: boolean;
}) {
  const verify = yield* sessionVerifier({ identifier, allowLoopbackAgents });
  const run = Runtime.runPromise(yield* Effect.runtime());
  const prefix = url.pathname.replace(/\/$/u, "");
  const base = `${prefix}/conversations`;
  const skill =
    norms === undefined
      ? undefined
      : normsSkill(
          norms.documents,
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
  const takes: Takes =
    skill === undefined
      ? { kind: "text" }
      : { kind: "acts", skillUrl: skill.skillUrl };
  const errorOf = errorsUnder(takes, accounts);
  const answer = (request: Request) =>
    Effect.gen(function* () {
      const addressed = new URL(new URL(request.url).pathname, url.origin);
      const published = skill?.answer(request.method, addressed.href);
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
      const conversations = conversationsOf(
        server,
        {
          client: clientAgentName(session),
          ...(signIn === undefined ? {} : { signIn }),
        },
        takes,
        errorOf,
      );
      const query = yield* queryOf(new URL(request.url).searchParams);
      if (route.kind === "events") {
        return json(
          200,
          yield* conversations.read(route.conversationId, query),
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
      }),
      Effect.catchAllDefect((defect) =>
        Effect.logError("A Poppy request ended unexpectedly", defect).pipe(
          Effect.as(new Response(null, { status: 500 })),
        ),
      ),
    );
  const endpoint: PoppyEndpoint = {
    paths: [
      base,
      ...(skill === undefined
        ? []
        : [new URL(skill.tasksUrl).pathname, `${prefix}/skills`]),
      ...(accounts === undefined ? [] : [accounts.metadataPath]),
    ],
    fetch: (request) => run(answer(request), { signal: request.signal }),
  };
  return endpoint;
});

/** The endpoint: the paths of its requests, each with the paths under it, and the fetch handler that answers them. */
export interface PoppyEndpoint {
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
    Effect.map((account): SignIn => (account === undefined ? {} : { account })),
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
  const place =
    cursor === null ? undefined : /^(\d+)(?:-(sign-in|closed))?$/u.exec(cursor);
  if (place === null || Number(place?.[1]) > LAST_PLACE) {
    return Effect.fail(new PoppyError({ status: 400, code: "invalid_cursor" }));
  }
  if (wait !== null && !/^\d+$/u.test(wait)) {
    return Effect.fail(invalidRequest("wait is a whole number of seconds."));
  }
  const query: Query = {
    ...(place === undefined
      ? {}
      : {
          cursor: {
            after: Number(place[1]),
            past:
              place[2] === "sign-in" || place[2] === "closed"
                ? place[2]
                : "message",
          },
        }),
    ...(wait === null || Number(wait) === 0
      ? {}
      : { wait: Math.min(Number(wait), MAXIMUM_WAIT_SECONDS) }),
  };
  return Effect.succeed(query);
}

/**
 * What a conversation's messages are: text, on a server without norms, or
 * acts of the server's norms, which the skill at `skillUrl` teaches.
 */
type Takes =
  | { readonly kind: "text" }
  | { readonly kind: "acts"; readonly skillUrl: string };

/**
 * The conversations of `client`, the personal agent's and user's client,
 * as the endpoint reads them and posts to them, with messages that are what
 * `takes` says. With `signIn`, the client can sign in to an account.
 * `errorOf` gives the Poppy error for a failed operation. A request that
 * asks for a read with `wait` has its cursor checked before it does
 * anything, so a bad cursor refuses the whole request.
 */
function conversationsOf(
  server: Server,
  { client, signIn }: { readonly client: AgentName; readonly signIn?: SignIn },
  takes: Takes,
  errorOf: (failure: Failure) => PoppyError,
) {
  const starter = {
    role: "client",
    client,
    ...(signIn === undefined ? {} : { signIn }),
  } as const;
  const member = (conversationId: ConversationId) =>
    ({ ...starter, conversationId }) as const;
  const accept = acceptance(server, client, member, errorOf);
  const read = (conversationId: string, { cursor, wait }: Query) =>
    Effect.gen(function* () {
      const id = yield* conversationIdOf(conversationId);
      const page = yield* server
        .follow(member(id), {
          after: cursor?.after ?? 0,
          pastSignIn: cursor !== undefined && cursor.past !== "message",
          wait,
        })
        .pipe(Effect.mapError(errorOf));
      return eventsOf(id, page, cursor, takes);
    });
  const acted = (
    kind: Action,
    conversationId: ConversationId,
    body: string,
    digest: string,
  ) =>
    Effect.gen(function* () {
      if (kind !== "messages") {
        const { id } = yield* decodeBody(ActionBody, body);
        return yield* accept(id, digest, (request) =>
          kind === "close"
            ? server.close(member(conversationId), request)
            : server.recordRequest(member(conversationId), request),
        );
      }
      const sent = yield* decodeBody(MessageBody, body);
      const text = yield* textOf(sent.message, takes);
      return yield* accept(sent.id, digest, (request) =>
        server.send(
          member(conversationId),
          { text, repliesToNewest: true },
          request,
        ),
      );
    });
  const post = (
    route: Exclude<Route, { readonly kind: "events" }>,
    path: string,
    body: string,
    query: Query,
  ) =>
    Effect.gen(function* () {
      const digest = createHash("sha256")
        .update(`${path}\n${body}`)
        .digest("base64url");
      if (route.kind === "start") {
        if (query.wait !== undefined && (query.cursor?.after ?? 0) !== 0) {
          return yield* new PoppyError({ status: 400, code: "invalid_cursor" });
        }
        const start = yield* decodeBody(StartBody, body);
        if (start.parent_conversation_id !== undefined) {
          return yield* directRefused(
            server,
            member,
            start.parent_conversation_id,
            errorOf,
          );
        }
        const text = yield* textOf(start.message, takes);
        const { conversationId } = yield* accept(start.id, digest, (request) =>
          server.send(starter, { text }, request),
        );
        return yield* posted(201, conversationId, query, read);
      }
      const id = yield* conversationIdOf(route.conversationId);
      if (query.wait !== undefined) {
        yield* read(id, { cursor: query.cursor });
      }
      const { conversationId } = yield* acted(route.kind, id, body, digest);
      return yield* posted(202, conversationId, query, read);
    });
  return { read, post };
}

/**
 * Refuses a request for a Direct Conversation, which the endpoint does not
 * offer, after the checks Poppy makes of its parent first: the parent is a
 * conversation of the user's, and open.
 */
function directRefused(
  server: Server,
  member: (conversationId: ConversationId) => Parameters<Server["state"]>[0],
  parent: unknown,
  errorOf: (failure: Failure) => PoppyError,
) {
  return Effect.gen(function* () {
    const id = yield* conversationIdOf(String(parent));
    const { closedAt } = yield* server
      .state(member(id))
      .pipe(Effect.mapError(errorOf));
    return yield* closedAt === undefined
      ? invalidRequest("Direct Conversations are not offered.")
      : new PoppyError({ status: 409, code: "conversation_closed" });
  });
}

/**
 * Makes the step that does a request once: a request whose id `client` used
 * before gets that request's response if its path and body are the same and
 * `member` may still act in its conversation, and `request_id_conflict` if
 * they are not the same. Otherwise `perform` does it and stores the request
 * with what it does.
 */
function acceptance(
  server: Server,
  client: AgentName,
  member: (conversationId: ConversationId) => Parameters<Server["state"]>[0],
  errorOf: (failure: Failure) => PoppyError,
) {
  const replayed = (requestId: string, digest: string) =>
    Effect.flatMap(server.request(client, requestId), (earlier) => {
      if (earlier === undefined) {
        return Effect.succeed(earlier);
      }
      return earlier.digest === digest
        ? Effect.as(
            server
              .state(member(earlier.conversationId))
              .pipe(Effect.mapError(errorOf)),
            earlier,
          )
        : Effect.fail(
            new PoppyError({ status: 409, code: "request_id_conflict" }),
          );
    });
  const repeated = (requestId: string, digest: string) =>
    Effect.flatMap(replayed(requestId, digest), (earlier) =>
      earlier === undefined
        ? Effect.dieMessage("A repeated request was not stored")
        : Effect.succeed(earlier),
    );
  return (
    requestId: string,
    digest: string,
    perform: (request: {
      readonly requestId: string;
      readonly digest: string;
    }) => Effect.Effect<{ readonly conversationId: ConversationId }, Failure>,
  ) =>
    Effect.gen(function* () {
      const earlier = yield* replayed(requestId, digest);
      if (earlier !== undefined) {
        return earlier;
      }
      return yield* perform({ requestId, digest }).pipe(
        Effect.catchAll((failure) =>
          failure.reason === "request-repeated"
            ? repeated(requestId, digest)
            : Effect.fail(errorOf(failure)),
        ),
      );
    });
}

/**
 * The response to an accepted request: its conversation's id, or with `wait`
 * a read of the conversation from `cursor`. Poppy offers the wait so that the
 * response carries the server agent's reply, so while the conversation is
 * working the read first waits, up to `wait` seconds, for what follows the
 * request, instead of answering with the request's own message.
 */
function posted(
  status: number,
  conversationId: ConversationId,
  query: Query,
  read: (
    conversationId: string,
    query: Query,
  ) => Effect.Effect<ReturnType<typeof eventsOf>, PoppyError>,
) {
  if (query.wait === undefined) {
    return Effect.succeed(json(status, { conversation_id: conversationId }));
  }
  const { wait } = query;
  return Effect.gen(function* () {
    const accepted = yield* read(conversationId, { cursor: query.cursor });
    if (accepted.working && !accepted.has_more) {
      const latest = yield* queryOf(
        new URLSearchParams({ cursor: accepted.cursor }),
      );
      yield* read(conversationId, { cursor: latest.cursor, wait });
    }
    return json(status, yield* read(conversationId, { cursor: query.cursor }));
  });
}

/**
 * The text a personal agent's message is sent as. With norms it is the act
 * in `data`, written as an act's text, and the message has no `text`.
 * Without norms it is `text`, and the message has no `data`.
 */
function textOf(message: typeof PoppyMessage.Type, takes: Takes) {
  if (message.author.type !== "agent") {
    return Effect.fail(invalidRequest("Only agents can send messages."));
  }
  if (
    [message.text, message.data, message.context, message.extensions].every(
      (part) => part === undefined,
    )
  ) {
    return Effect.fail(invalidRequest("The message has no content."));
  }
  if (takes.kind === "text") {
    return message.text === undefined || message.data !== undefined
      ? Effect.fail(
          invalidRequest("This conversation takes text, and no data."),
        )
      : Effect.succeed(message.text);
  }
  const actsOnly = `This conversation takes acts: send each act in data, as {"performative": ..., "norm": ..., "fields": {...}}, with no text. The norms and their acts are in the skill ${takes.skillUrl}.`;
  return message.text !== undefined || message.data === undefined
    ? Effect.fail(invalidRequest(actsOnly))
    : Schema.decodeUnknown(actObject, { onExcessProperty: "error" })(
        message.data,
      ).pipe(
        Effect.map(writeAct),
        Effect.catchTag("ParseError", (error) =>
          Effect.fail(invalidRequest(`${actsOnly}\n${problems(error)}`)),
        ),
      );
}

/** The events of a page of a conversation and its state, as a read returns them. */
function eventsOf(
  conversationId: ConversationId,
  page: Effect.Effect.Success<ReturnType<Server["follow"]>>,
  cursor: Query["cursor"],
  takes: Takes,
) {
  const closed = page.closedAt !== undefined;
  const askedAfter = (sequence: number) =>
    page.signInRequests
      .filter((request) => request.sequence === sequence)
      .map(authorizationEvent);
  const events = [
    ...askedAfter(cursor?.after ?? 0),
    ...page.messages.flatMap((stored) => [
      messageEvent(stored, page.requestIds, takes),
      ...askedAfter(stored.sequence),
    ]),
    ...(page.closedAt === undefined || page.more || cursor?.past === "closed"
      ? []
      : [
          {
            id: `${page.next}-closed`,
            type: "state",
            created_at: new Date(page.closedAt).toISOString(),
            handoff: "none",
            responder: "agent",
            closed: true,
          },
        ]),
  ];
  return {
    conversation_id: conversationId,
    events,
    cursor:
      events.at(-1)?.id ??
      (cursor === undefined || cursor.past === "message"
        ? String(cursor?.after ?? 0)
        : `${cursor.after}-${cursor.past}`),
    has_more: page.more,
    working:
      !closed && page.latest?.sender === "client" && !page.awaitingSignIn,
    handoff: "none",
    responder: "agent",
    closed,
  };
}

/**
 * A sign-in the server agent asked for as an `authorization` event, placed
 * after the message it followed. Its `error` is `insufficient_scope` whether
 * or not the user is signed in, as Poppy has it.
 */
function authorizationEvent({ sequence, scopes, requestedAt }: SignInRequest) {
  return {
    id: `${sequence}-sign-in`,
    type: "authorization",
    created_at: new Date(requestedAt).toISOString(),
    error: "insufficient_scope",
    scope: scopes.join(" "),
  };
}

/**
 * One stored message as a `message` event. A message the personal agent sent
 * has its request's id; the server agent's has its message id. Both say an
 * agent wrote them. An act is shown as `data` where messages are acts.
 */
function messageEvent(
  { sequence, storedAt, sender, message }: StoredMessage,
  requestIds: ReadonlyMap<string, string>,
  takes: Takes,
) {
  const content =
    takes.kind === "text"
      ? { text: message.text }
      : Either.match(readAct(message.text), {
          onLeft: () => ({ text: message.text }),
          onRight: (act) => ({ data: act }),
        });
  return {
    id: String(sequence),
    type: "message",
    created_at: new Date(storedAt).toISOString(),
    message: {
      id:
        sender === "client"
          ? (requestIds.get(message.msgId) ?? message.msgId)
          : message.msgId,
      role: sender === "client" ? "user" : "company",
      author: { type: "agent" },
      ...content,
    },
  };
}

/** The conversation an id in a path names. An id that is not a conversation id names none. */
function conversationIdOf(conversationId: string) {
  return Schema.decodeUnknown(ConversationId)(conversationId).pipe(
    Effect.catchTag("ParseError", () =>
      Effect.fail(
        new PoppyError({ status: 404, code: "conversation_not_found" }),
      ),
    ),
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

/**
 * Makes the mapping from a failed operation of the server to its Poppy
 * error. Under norms, a refusal also names the skill that teaches them. A
 * signed-out request in a conversation that used an account is challenged,
 * with no error code, to sign in with the scopes the account was granted.
 */
function errorsUnder(takes: Takes, accounts?: AccountSignIn) {
  return (failure: Failure) => {
    if (failure.reason === "refused" && takes.kind === "acts") {
      return new PoppyError({
        status: 400,
        code: "org.social-harness/refused",
        description: `${failure.message}\nThe norms and their acts are in the skill ${takes.skillUrl}.`,
      });
    }
    return failure.reason === "sign-in-required" && accounts !== undefined
      ? new PoppyError({
          status: 401,
          challenge: accounts.challenge(failure.scopes ?? []),
        })
      : errorOf(failure);
  };
}

/** The Poppy error for a failed operation of the server. */
function errorOf(failure: Failure) {
  switch (failure.reason) {
    case "unknown-conversation":
      return new PoppyError({ status: 404, code: "conversation_not_found" });
    case "conversation-closed":
      return new PoppyError({ status: 409, code: "conversation_closed" });
    case "unknown-cursor":
      return new PoppyError({ status: 400, code: "invalid_cursor" });
    case "refused":
      return new PoppyError({
        status: 400,
        code: "org.social-harness/refused",
        description: failure.message,
      });
    case "unavailable":
      return new PoppyError({
        status: 503,
        code: "org.social-harness/unavailable",
        description: failure.message,
        retryAfter: RETRY_AFTER_SECONDS,
      });
    default:
      return invalidRequest(failure.message);
  }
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
