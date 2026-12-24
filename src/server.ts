/** @file Shared operations on conversations between a Client Agent and the Server Agent. */
import type { SqlError } from "@effect/sql";
import {
  Cache,
  Clock,
  Data,
  Duration,
  Effect,
  Option,
  type ParseResult,
} from "effect";
import { isDeepStrictEqual } from "node:util";
import type { ConversationChanged, Store } from "./database.js";
import {
  type BaseEvent,
  checkedMessages,
  type ConversationEvent,
  type ConversationMessageEvent,
  type FirewallEvent,
  isClosure,
  type Page,
  PAGE_SIZE,
  type ReadEventsParams,
  visibleTo,
} from "./events.js";
import { firewall, type FirewallRule } from "./firewall.js";
import {
  type AgentCard,
  type ConversationId,
  type Message,
  newConversationId,
  type Participant,
} from "./messages.js";
import { applyAllowed, type Instance, type Norm } from "./norms.js";

/**
 * The longest a read may wait for something new. Clients and proxies commonly
 * give up on a request after about a minute, so this stays below that.
 */
export const MAXIMUM_WAIT_SECONDS = 50;

/**
 * Some adapters record a receipt in the same transaction as the accepted operation.
 *
 * @category Conversation operations
 */
export type Receipt = (
  id: ConversationId,
) => Effect.Effect<readonly BaseEvent[], OperationError>;

/** @category Conversation operations */
type OperationError =
  | ConversationError
  | SqlError.SqlError
  | ParseResult.ParseError;

/** @category Conversation operations */
interface SendAllowedResult {
  readonly type: "allowed";
  readonly conversationId: ConversationId;
}

/** @category Conversation operations */
interface SendBlockedResult {
  readonly type: "blocked";
  readonly conversationId: ConversationId;
  readonly feedback: readonly string[];
}

/** @category Conversation operations */
interface SendUnavailableResult {
  readonly type: "unavailable";
}

/** @category Conversation operations */
type SendResult = SendAllowedResult | SendBlockedResult | SendUnavailableResult;

/** @category Conversation operations */
interface ConversationState {
  /** The Client Agent that started the conversation. */
  readonly client?: AgentCard;
  /** Whether the last allowed message is the Client Agent’s. */
  readonly awaitingReply: boolean;
  readonly closed: boolean;
}

interface Conversation extends ConversationState {
  readonly active: ReadonlyMap<string, Instance>;
  readonly cursor?: string;
}

/**
 * Reject an operation on an unavailable or closed conversation.
 *
 * @category Conversation operations
 */
export class ConversationError extends Data.TaggedError("ConversationError")<{
  readonly type: "unknown_conversation" | "closed";
}> {}

const noReceipt: Receipt = () => Effect.succeed([]);

const emptyConversation: Conversation = {
  awaitingReply: false,
  closed: false,
  active: new Map(),
};

/**
 * The shared conversation operations used by both adapters.
 *
 * @category Conversation operations
 */
export interface Conversations {
  /**
   * A Client Agent omits `conversationId` to start a conversation.
   * A blocked opening message still returns the conversation ID.
   * If the check is unavailable, the sender can retry.
   */
  readonly send: (
    message: Message,
    conversationId?: ConversationId,
    receipt?: Receipt,
  ) => Effect.Effect<SendResult, OperationError>;
  /**
   * The adapter supplies the reader’s verified identity.
   * Returns only events visible to that reader.
   */
  readonly readEvents: (
    reader: Participant,
    params?: ReadEventsParams,
    limit?: number,
  ) => Effect.Effect<
    Page<ConversationEvent & { readonly cursor: string }>,
    SqlError.SqlError | ParseResult.ParseError
  >;
  readonly close: (
    conversationId: ConversationId,
    reader: Participant,
    receipt?: Receipt,
  ) => Effect.Effect<void, OperationError>;
  /** An existing server supplies the conversation ID for every message. */
  readonly submit: (
    id: ConversationId,
    message: Message,
  ) => Effect.Effect<
    SendResult | { readonly type: ConversationError["type"] },
    SqlError.SqlError | ParseResult.ParseError
  >;
  /** The cursor of the last event in the store. */
  readonly latest: Effect.Effect<string, SqlError.SqlError>;
  readonly state: (
    id: ConversationId,
  ) => Effect.Effect<
    ConversationState,
    SqlError.SqlError | ParseResult.ParseError
  >;
}

/** The shared conversation operations used by both adapters. */
export const openConversations = Effect.fn("openConversations")(function* (
  store: Store,
  published: readonly Norm[],
  rules: readonly FirewallRule[],
) {
  const norms = new Map<string, Norm>(
    published.map((norm) => [norm.name, norm]),
  );
  const policy = firewall(rules);
  const cache = yield* Cache.make<ConversationId, Conversation>({
    capacity: 1000,
    timeToLive: Duration.infinity,
    lookup: () => Effect.succeed(emptyConversation),
  });
  const load = conversationReader(store, norms, cache);
  const externalChecks = rules.length > 0;
  const locks = new Map<ConversationId, ConversationLock>();
  const accept = Effect.fn("accept")(
    function* (
      conversationId: ConversationId,
      message: Message,
      canStart: boolean,
      receipt: Receipt = noReceipt,
    ) {
      const state = yield* load(conversationId);
      const client = state.client ?? (canStart ? message.sender : undefined);
      if (
        !client ||
        client === "server" ||
        !participant(message.sender, client)
      ) {
        return yield* new ConversationError({ type: "unknown_conversation" });
      }
      if (state.closed) {
        return yield* new ConversationError({ type: "closed" });
      }
      const instance = instanceOf(norms, state.active, message);
      const sent: ConversationMessageEvent = {
        type: "message",
        conversationId,
        timestamp: yield* Clock.currentTimeMillis,
        message,
      };
      const result =
        instance === undefined
          ? ({ type: "blocked", feedback: ["Use a published norm."] } as const)
          : yield* policy
              .check(
                message,
                {
                  conversationId,
                  client,
                  instance,
                  activeInstances: [...state.active.values()],
                },
                sent.timestamp,
              )
              .pipe(
                Effect.catchAll(() =>
                  Effect.succeed({ type: "unavailable" } as const),
                ),
              );
      if (result.type === "unavailable") {
        return result;
      }
      const decision: FirewallEvent = {
        ...result,
        conversationId,
        timestamp: yield* Clock.currentTimeMillis,
        msgId: message.id,
      };
      const append = commit(store, conversationId, [sent, decision], receipt);
      yield* externalChecks
        ? store.withConversation(
            conversationId,
            Effect.zipRight(
              store.unchangedSince(conversationId, state.cursor),
              append,
            ),
          )
        : append;
      return { ...result, conversationId } satisfies SendResult;
    },
    (operation, id) => {
      const attempt = retryOnChange(operation);
      // The provider runs outside a transaction, so this server serializes its own sends.
      return externalChecks
        ? withConversationLock(locks, id, attempt)
        : store.withConversation(id, attempt);
    },
  );
  const send = Effect.fn("send")(function* (
    message: Message,
    conversationId?: ConversationId,
    receipt: Receipt = noReceipt,
  ) {
    return yield* accept(
      conversationId ?? (yield* newConversationId),
      message,
      conversationId === undefined,
      receipt,
    );
  });
  return {
    send,
    submit: (id: ConversationId, message: Message) =>
      accept(id, message, true).pipe(
        Effect.catchTag("ConversationError", ({ type }) =>
          Effect.succeed({ type }),
        ),
      ),
    close: conversationCloser(store, load),
    readEvents: eventReader(store),
    latest: Effect.map(store.latest, String),
    state: load,
  } satisfies Conversations;
});

/** Exclude conversations requiring credentials this adapter does not accept. */
export function eventReader(store: Store, excludeWith?: string) {
  const readEvents: Conversations["readEvents"] = Effect.fn("readEvents")(
    function* (
      reader: Participant,
      { conversationId, cursor = "0" }: ReadEventsParams = {},
      limit: number = PAGE_SIZE,
    ) {
      const entries: Array<ConversationEvent & { readonly cursor: string }> =
        [];
      const through = yield* store.latest;
      if (cursor === String(through)) {
        return { entries, cursor, hasMore: false };
      }
      if (
        conversationId !== undefined &&
        reader !== "server" &&
        !isDeepStrictEqual(reader, yield* store.owner(conversationId))
      ) {
        return { entries, cursor, hasMore: false };
      }
      const client =
        reader === "server" || conversationId !== undefined
          ? undefined
          : reader;
      const visible = visibleTo(reader);
      let after = cursor;
      // A client may resume between its blocked submission and the feedback.
      for (;;) {
        const page = yield* store.scan(
          { conversationId, cursor: after },
          {
            through,
            client,
            includeCursor: after === cursor,
            excludeWith: reader === "server" ? undefined : excludeWith,
            limit: Math.min(PAGE_SIZE, limit * 2 + 2),
          },
        );
        for (const row of page.entries) {
          const events = yield* visible(row.event, row.cursor);
          entries.push(...events.filter((event) => event.cursor !== cursor));
          if (entries.length > limit) {
            return fullPage(entries, limit, cursor);
          }
        }
        if (!page.hasMore) {
          return { entries, cursor: String(through), hasMore: false };
        }
        after = page.cursor;
      }
    },
  );
  return readEvents;
}

/** Retry once if a different server wrote while the provider ran. */
function retryOnChange<A, E extends { readonly _tag: string }>(
  operation: Effect.Effect<A, E | ConversationChanged>,
) {
  return operation.pipe(
    Effect.retry({
      times: 1,
      while: (error) => error._tag === "ConversationChanged",
    }),
    Effect.catchTag("ConversationChanged", () =>
      Effect.succeed({ type: "unavailable" } as const),
    ),
  );
}

/** Include the receipt under the same lock as the messages it authorizes. */
function commit(
  store: Store,
  id: ConversationId,
  events: readonly BaseEvent[],
  receipt: Receipt,
) {
  return Effect.flatMap(receipt(id), (extra) =>
    store.append([...events, ...extra]),
  );
}

function conversationCloser(
  store: Store,
  load: ReturnType<typeof conversationReader>,
) {
  return Effect.fn("close")(
    function* (
      conversationId: ConversationId,
      reader: Participant,
      receipt: Receipt = noReceipt,
    ) {
      const { client, closed } = yield* load(conversationId);
      if (!client || !participant(reader, client)) {
        return yield* new ConversationError({ type: "unknown_conversation" });
      }

      const events: ConversationEvent[] = [];
      if (!closed) {
        events.push({
          type: "state",
          closed: true,
          conversationId,
          timestamp: yield* Clock.currentTimeMillis,
        });
      }
      yield* commit(store, conversationId, events, receipt);
    },
    (operation, conversationId) =>
      store.withConversation(conversationId, operation),
  );
}

function participant(reader: Participant, client: AgentCard) {
  return reader === "server" || isDeepStrictEqual(client, reader);
}

/** Only committed events enter the cache. */
function conversationReader(
  store: Store,
  norms: ReadonlyMap<string, Norm>,
  cache: Cache.Cache<ConversationId, Conversation>,
) {
  return Effect.fn("loadConversation")(function* (
    conversationId: ConversationId,
  ) {
    const snapshot = Option.getOrElse(
      yield* cache.getOption(conversationId),
      () => emptyConversation,
    );
    const active = new Map(snapshot.active);
    let { cursor, client, closed, awaitingReply } = snapshot;
    const next = checkedMessages();
    let page;
    do {
      page = yield* store.read({ conversationId, cursor });
      for (const event of page.entries) {
        if (isClosure(event)) {
          closed = true;
          awaitingReply = false;
          active.clear();
        }
        const pair = yield* next(event);
        if (!pair) {
          continue;
        }
        const { message } = pair.sent;
        if (message.sender !== "server") {
          client ??= message.sender;
        }
        if (pair.check.type === "allowed") {
          awaitingReply = message.sender !== "server";
          restoreInstance(norms, active, message, pair.sent.timestamp);
        }
      }
      cursor = page.cursor;
    } while (page.hasMore);
    const state = { cursor, client, closed, active, awaitingReply };
    if (client !== undefined) {
      yield* cache.set(conversationId, state);
    }
    return state;
  });
}

function restoreInstance(
  norms: ReadonlyMap<string, Norm>,
  active: Map<string, Instance>,
  message: Message,
  timestamp: number,
) {
  const instance = instanceOf(norms, active, message);
  if (instance === undefined) {
    return;
  }
  const next = applyAllowed(instance, message, timestamp);
  if (next.state === "active") {
    active.set(next.norm.name, next);
  } else {
    active.delete(next.norm.name);
  }
}

function instanceOf(
  norms: ReadonlyMap<string, Norm>,
  active: Conversation["active"],
  { fields }: Message,
): Instance | undefined {
  const norm =
    typeof fields.norm === "string" ? norms.get(fields.norm) : undefined;
  return norm && (active.get(norm.name) ?? { state: "new", norm });
}

function fullPage<T extends { readonly cursor: string }>(
  entries: readonly T[],
  limit: number,
  cursor: string,
) {
  const page = entries.slice(0, limit);
  return {
    entries: page,
    cursor: page.at(-1)?.cursor ?? cursor,
    hasMore: true,
  };
}

/** A conversation's lock, and how many sends hold it or wait for it. */
interface ConversationLock {
  readonly semaphore: Effect.Semaphore;
  readonly users: number;
}

/**
 * Serializes concurrent sends for the same conversation. A lock is in `locks` only
 * while a send holds it or waits for it, so the map stays as small as the
 * sends in progress, whatever ids callers name.
 */
function withConversationLock<A, E, R>(
  locks: Map<ConversationId, ConversationLock>,
  conversationId: ConversationId,
  send: Effect.Effect<A, E, R>,
) {
  const enter = Effect.sync(() => {
    const lock = locks.get(conversationId) ?? {
      semaphore: Effect.unsafeMakeSemaphore(1),
      users: 0,
    };
    locks.set(conversationId, { ...lock, users: lock.users + 1 });
    return lock.semaphore;
  });
  const leave = Effect.sync(() => {
    const lock = locks.get(conversationId);
    if (lock !== undefined && lock.users > 1) {
      locks.set(conversationId, { ...lock, users: lock.users - 1 });
    } else {
      locks.delete(conversationId);
    }
  });
  return Effect.acquireRelease(enter, () => leave).pipe(
    Effect.flatMap((semaphore) => semaphore.withPermits(1)(send)),
    Effect.scoped,
  );
}
