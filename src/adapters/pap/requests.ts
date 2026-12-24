/** @file PAP request receipts and account grants share the conversation's append-only stream. */
import { Clock, Data, Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Store } from "../../database.js";
import type { Account, AccountSignIn } from "./sign-in.js";
import { type AgentCard, ConversationId } from "../../messages.js";
import {
  ConversationError,
  type Conversations,
  eventReader,
  type Receipt,
} from "../../server.js";

/** A PAP failure with the HTTP response fields required by the protocol. */
export class PoppyError extends Data.TaggedError("PoppyError")<{
  readonly status: number;
  readonly code?: string;
  readonly description?: string;
  readonly retryAfter?: number;
  readonly challenge?: string;
}> {}

/** Unknown conversations and conversations owned by another agent look alike. */
export const unknownConversation = () =>
  new PoppyError({ status: 404, code: "conversation_not_found" });

/** Only reads and repeated closes are allowed after closure. */
export const conversationClosed = () =>
  new PoppyError({ status: 409, code: "conversation_closed" });

interface Caller {
  readonly client: AgentCard;
  readonly signedIn?: Account;
}
const grant = Schema.Struct({
  account: Schema.Struct({
    subject: Schema.String,
    scopes: Schema.Array(Schema.String),
  }),
});
const request = Schema.Struct({ digest: Schema.String });
const authorization = Schema.Struct({
  msgId: Schema.String,
  scopes: Schema.Array(Schema.String),
});
const decodeAuthorization = Schema.decodeUnknown(authorization);

/**
 * Bind verified credentials to the conversation and replay accepted requests by ID.
 *
 * A conversation belongs to the account it used. A request signed in to an
 * account makes a conversation that used none use it. A request signed in to
 * another account does not find the conversation, and a signed-out request is
 * challenged to sign in with the scopes the account was last granted. A
 * retried request is checked the same way before its response is given again.
 */
export function papRequests(
  server: Conversations,
  store: Store,
  scopes: readonly string[],
  accounts?: AccountSignIn,
) {
  const account = Effect.fn("papAccount")(function* (id: ConversationId) {
    const last = yield* store.latestOf(id, "pap.account");
    if (!last) {
      return undefined;
    }
    return (yield* Schema.decodeUnknown(grant)(last.payload)).account;
  });
  const grants = Effect.fn("papGrants")(function* (
    id: ConversationId,
    { signedIn }: Pick<Caller, "signedIn">,
  ) {
    if (!accounts) {
      return [];
    }
    const current = yield* account(id);
    if (current && !signedIn) {
      return yield* new PoppyError({
        status: 401,
        challenge: accounts.challenge(current.scopes),
      });
    }
    if (current && current.subject !== signedIn?.subject) {
      return yield* unknownConversation();
    }
    if (!signedIn || isDeepStrictEqual(current, signedIn)) {
      return [];
    }
    return [
      {
        type: "pap.account",
        conversationId: id,
        timestamp: yield* Clock.currentTimeMillis,
        account: signedIn,
      },
    ];
  });
  const access = Effect.fn("papAccess")(function* (
    id: ConversationId,
    caller: Caller,
  ) {
    const state = yield* server.state(id);
    if (!isDeepStrictEqual(caller.client, state.client)) {
      return yield* unknownConversation();
    }
    const changes = yield* grants(id, caller);
    return { ...state, changed: changes.length > 0 };
  });
  const bind = (id: ConversationId, caller: Caller) =>
    store.withConversation(
      id,
      Effect.flatMap(grants(id, caller), (changes) => store.append(changes)),
    );
  const authorize =
    (caller: Pick<Caller, "signedIn">): Receipt =>
    (id) =>
      grants(id, caller).pipe(
        Effect.catchTag("PoppyError", () =>
          Effect.fail(new ConversationError({ type: "unknown_conversation" })),
        ),
      );
  const record = Effect.fn("recordPapRequest")(
    function* (id: ConversationId, receipt: Receipt) {
      if ((yield* server.state(id)).closed) {
        return yield* conversationClosed();
      }
      yield* store.append(yield* receipt(id));
    },
    (operation, id) => store.withConversation(id, operation),
  );
  return {
    account,
    access,
    requestSignIn: signInRequests(server, store, accounts ? scopes : []),
    bind,
    record,
    accept: acceptance(store, access, authorize),
    unsigned: authorize({}),
    ...authorizationReads(store, accounts !== undefined),
  };
}

/** Limit clients without PAP credentials to conversations that do not require them. */
export function withoutAccounts(
  server: Conversations,
  store: Store,
  unsigned: Receipt,
): Conversations {
  return {
    ...server,
    send: (message, id) =>
      server.send(
        message,
        id,
        message.sender === "server" || !id ? undefined : unsigned,
      ),
    close: (id, reader) =>
      server.close(id, reader, reader === "server" ? undefined : unsigned),
    readEvents: eventReader(store, "pap.account"),
  };
}

function signInRequests(
  server: Conversations,
  store: Store,
  scopes: readonly string[],
) {
  return Effect.fn("requestSignIn")(
    function* (id: ConversationId, requested: readonly string[]) {
      const state = yield* server.state(id);
      const supported =
        requested.length > 0 &&
        requested.every((scope) => scopes.includes(scope));
      if (
        !supported ||
        !state.awaitingReply ||
        !(yield* store.latestOf(id, "pap.request"))
      ) {
        return yield* new PoppyError({
          status: 400,
          code: "sign_in_unavailable",
        });
      }
      const key = `pap:authorization:${id}:${state.awaitingReply}`;
      if (yield* store.lookup(key)) {
        return yield* new PoppyError({
          status: 409,
          code: "sign_in_requested",
        });
      }
      const event = {
        type: "pap.authorization",
        deduplicationKey: key,
        conversationId: id,
        timestamp: yield* Clock.currentTimeMillis,
        msgId: state.awaitingReply,
        scopes: requested,
      };
      yield* store.append([event]);
      return { conversationId: id };
    },
    (operation, id) => store.withConversation(id, operation),
  );
}

function authorizationReads(store: Store, enabled: boolean) {
  return {
    authorizations: Effect.fn("papAuthorizations")(function* (
      id: ConversationId,
      cursor: string,
    ) {
      if (!enabled) {
        return [];
      }
      const rows = yield* store.matching(id, "pap.authorization", cursor);
      return yield* Effect.forEach(
        rows,
        ({ position, timestamp, payload }) =>
          Effect.map(decodeAuthorization(payload), ({ scopes }) => ({
            id: String(position),
            type: "authorization",
            created_at: new Date(timestamp).toISOString(),
            error: "insufficient_scope",
            scope: scopes.join(" "),
          })),
        { concurrency: 1 },
      );
    }),
    working: Effect.fn("papWorking")(function* (
      id: ConversationId,
      pending?: string,
      signedIn?: Account,
    ) {
      if (!pending || !enabled) {
        return pending !== undefined;
      }
      const last = yield* store.latestOf(id, "pap.authorization");
      if (!last) {
        return true;
      }
      const { msgId, scopes } = yield* decodeAuthorization(last.payload);
      return (
        msgId !== pending ||
        scopes.every((scope) => signedIn?.scopes.includes(scope))
      );
    }),
  };
}

/**
 * Save each accepted request with its effects and resolve concurrent retries by their receipt.
 * An id used again with another path or body is a conflict.
 */
function acceptance<A, E>(
  store: Store,
  access: (id: ConversationId, caller: Caller) => Effect.Effect<A, E>,
  authorize: (caller: Caller) => Receipt,
) {
  return Effect.fn("acceptPapRequest")(function* <F>(
    caller: Caller,
    {
      requestId,
      path,
      body,
    }: { requestId: string; path: string; body: string },
    perform: (receipt: Receipt) => Effect.Effect<ConversationId, F>,
  ) {
    const { clientId, userId, agentId } = caller.client;
    const key =
      "pap:" + hash(JSON.stringify([clientId, userId, agentId, requestId]));
    const digest = hash(`${path}\n${body}`);
    const replay = Effect.gen(function* () {
      const row = yield* store.lookup(key);
      if (!row) {
        return undefined;
      }
      const id = yield* Schema.decodeUnknown(ConversationId)(
        row.conversationId,
      );
      yield* access(id, caller);
      const earlier = yield* Schema.decodeUnknown(request)(row.payload);
      if (earlier.digest !== digest) {
        return yield* new PoppyError({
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
    const grants = authorize(caller);
    const receipt: Receipt = (conversationId) =>
      Effect.map(grants(conversationId), (changes) => [
        {
          type: "pap.request",
          conversationId,
          timestamp,
          deduplicationKey: key,
          digest,
        },
        ...changes,
      ]);
    // A simultaneous retry may have committed first while we were checking.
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
