/** @file PAP request receipts share the conversation's append-only stream. */
import { Clock, Data, Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Store } from "../../database.js";
import type {
  Conversations,
  ConversationState,
  Receipt,
} from "../../server.js";
import {
  type AgentCard,
  type ConversationId,
  IssuedConversationId,
} from "../../messages.js";

/** A PAP failure with the HTTP response fields required by the protocol. */
export class PoppyError extends Data.TaggedError("PoppyError")<{
  readonly status: number;
  readonly code: string;
  readonly description?: string;
  readonly retryAfter?: number;
}> {}

/** Unknown conversations and conversations owned by another agent look alike. */
export const unknownConversation = () =>
  new PoppyError({ status: 404, code: "conversation_not_found" });

/** Only reads and repeated closes are allowed after closure. */
export const conversationClosed = () =>
  new PoppyError({ status: 409, code: "conversation_closed" });

const request = Schema.Struct({ digest: Schema.String });

/** Limit a caller to its own conversations and replay accepted requests by ID. */
export function papRequests(server: Conversations, store: Store) {
  const access = Effect.fn("papAccess")(function* (
    id: ConversationId,
    client: AgentCard,
  ) {
    const state: ConversationState = yield* server.state(id);
    if (!isDeepStrictEqual(client, state.client)) {
      return yield* unknownConversation();
    }
    return state;
  });
  const record = Effect.fn("recordPapRequest")(
    function* (id: ConversationId, receipt: Receipt) {
      if ((yield* server.state(id)).closed) {
        return yield* conversationClosed();
      }
      yield* store.append(receipt(id));
    },
    (operation, id) => store.withConversation(id, operation),
  );
  return { access, record, accept: acceptance(store, access) };
}

/**
 * Save each accepted request with its effects and resolve concurrent retries by their receipt.
 * An id used again with another path or body is a conflict.
 */
function acceptance<E>(
  store: Store,
  access: (id: ConversationId, client: AgentCard) => Effect.Effect<unknown, E>,
) {
  return Effect.fn("acceptPapRequest")(function* <F>(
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
    const receipt = (conversationId: ConversationId) => [
      {
        type: "pap.request",
        conversationId,
        timestamp,
        deduplicationKey: key,
        digest,
      },
    ];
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
