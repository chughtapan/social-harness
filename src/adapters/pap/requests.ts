/** @file Verify PAP Sessions and replay accepted requests from the conversation's event stream. */
import {
  AgentIdentityClient,
  SessionError,
} from "@datalayer/personal-agent-protocol";
import {
  createResolvingFetch,
  IdentityClientResolver,
  MemoryReplayCache,
  type ResolveClient,
  type ResolvingFetchOptions,
  verifySessionJwt,
} from "@datalayer/personal-agent-protocol/server";
import { Clock, Data, Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  Conversations,
  ConversationState,
  Receipt,
} from "../../conversations.js";
import type { Store } from "../../database.js";
import {
  AgentCard,
  type ConversationId,
  IssuedConversationId,
} from "../../messages.js";

/** A PAP failure with the HTTP response fields required by the protocol. */
export class PapError extends Data.TaggedError("PapError")<{
  readonly status: number;
  readonly code: string;
  readonly description?: string;
  readonly retryAfter?: number;
  readonly cause?: unknown;
}> {}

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
    addressed: URL,
  ) {
    const now = new Date(yield* Clock.currentTimeMillis);
    const jwt = request.headers.get("poppy-session") ?? "";
    const token = /^\S+ (\S+)$/u.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    const session = yield* Effect.tryPromise({
      try: () =>
        verifySessionJwt(jwt, {
          issuer: identifier,
          method: request.method,
          url: addressed.href,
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

/** Unknown conversations and conversations owned by another agent look alike. */
export function unknownConversation() {
  return new PapError({ status: 404, code: "conversation_not_found" });
}

/** Only reads and repeated closes are allowed after closure. */
export function conversationClosed() {
  return new PapError({ status: 409, code: "conversation_closed" });
}

const storedReceipt = Schema.Struct({ digest: Schema.String });

/** Limit a caller to its own conversations and replay accepted requests by ID. */
export function papRequests(conversations: Conversations, store: Store) {
  const access = Effect.fn("papAccess")(function* (
    id: ConversationId,
    client: AgentCard,
  ) {
    const state: ConversationState = yield* conversations.state(id);
    if (!isDeepStrictEqual(client, state.client)) {
      return yield* unknownConversation();
    }
    return state;
  });
  /** Stores only the receipt, for a request that changes nothing in the conversation. */
  const record = Effect.fn("recordPapRequest")(
    function* (id: ConversationId, receipt: Receipt) {
      if ((yield* conversations.state(id)).closed) {
        return yield* conversationClosed();
      }
      yield* store.append(receipt(id));
    },
    (operation, id) => store.withConversationLock(id, operation),
  );
  return { access, record, once: onceFor(store, access) };
}

function refused(cause: unknown) {
  return new PapError({
    status: 400,
    code: "invalid_session",
    description:
      cause instanceof SessionError
        ? cause.message
        : "Include an agent_id in the Session JWT.",
    cause,
  });
}

function agentKeys(options: ResolvingFetchOptions = {}) {
  const fetch = createResolvingFetch(options);
  return new IdentityClientResolver(new AgentIdentityClient({ fetch }));
}

/**
 * Perform each request once: save it with its effects, and resolve concurrent retries by their receipt.
 * An id used again with another path or body is a conflict.
 */
function onceFor<E>(
  store: Store,
  access: (id: ConversationId, client: AgentCard) => Effect.Effect<unknown, E>,
) {
  return Effect.fn("oncePerPapRequest")(function* <F>(
    client: AgentCard,
    {
      requestId,
      path,
      body,
    }: { requestId: string; path: string; body: string },
    perform: (receipt: Receipt) => Effect.Effect<ConversationId, F>,
  ) {
    const { clientId, userId, agentId } = client;
    const key =
      "pap:" + hash(JSON.stringify([clientId, userId, agentId, requestId]));
    const digest = hash(`${path}\n${body}`);
    const replay = Effect.gen(function* () {
      const row = yield* store.lookup(key);
      if (!row) {
        return undefined;
      }
      const id = yield* Schema.decodeUnknown(IssuedConversationId)(
        row.conversationId,
      );
      yield* access(id, client);
      const earlier = yield* Schema.decodeUnknown(storedReceipt)(row.payload);
      if (earlier.digest !== digest) {
        return yield* new PapError({
          status: 409,
          code: "request_id_conflict",
        });
      }
      return id;
    });
    const existing = yield* replay;
    if (existing) {
      return existing;
    }
    const timestamp = yield* Clock.currentTimeMillis;
    const receipt = (conversationId: ConversationId) => [
      {
        type: "pap.request",
        conversationId,
        timestamp,
        deduplicationKey: key,
        digest,
      },
    ];
    // If a simultaneous retry committed first, the store's unique index on
    // `deduplicationKey` refuses this batch, and the caller gets that result.
    return yield* perform(receipt).pipe(
      Effect.catchAll((error) =>
        Effect.flatMap(replay, (original) =>
          original ? Effect.succeed(original) : Effect.fail(error),
        ),
      ),
    );
  });
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("base64url");
}
