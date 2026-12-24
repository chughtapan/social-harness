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
  Struct,
} from "effect";
import { isDeepStrictEqual } from "node:util";
import type { Store } from "./database.js";
import {
  type BaseEvent,
  type ConversationEvent,
  type ConversationMessageEvent,
  decisionPairer,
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
import { type Instance, type Norm, updateInstance } from "./norms.js";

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
export type Receipt = (id: ConversationId) => readonly BaseEvent[];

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

/**
 * The result of a message that was checked and stored.
 *
 * @category Conversation operations
 */
export type StoredResult = SendAllowedResult | SendBlockedResult;

/** @category Conversation operations */
type SendResult = StoredResult | SendUnavailableResult;

/** @category Conversation operations */
export interface ConversationState {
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

const stateFields = Struct.pick("client", "closed", "awaitingReply");
const noReceipt: Receipt = () => [];
const unavailable = () => Effect.succeed({ type: "unavailable" } as const);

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
  /**
   * Sends a message for a server that supplies the conversation ID itself. The
   * first message under an ID starts the conversation. An unknown or closed
   * conversation is a result. The events `receipt` returns are stored with the
   * message.
   */
  readonly sendWithId: (
    id: ConversationId,
    message: Message,
    receipt: (result: StoredResult) => readonly BaseEvent[],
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
  const cache = yield* Cache.make<ConversationId, Conversation>({
    capacity: 1000,
    timeToLive: Duration.infinity,
    // Unused: a load must not store an unknown conversation.
    lookup: () => Effect.succeed(emptyConversation),
  });
  const load = conversationReader(store, norms, cache);
  const decide = messageDecider(norms, firewall(rules), load);
  const locks = new Map<ConversationId, ConversationLock>();
  /**
   * Checks the message and stores it with its result, allowed or blocked. The
   * result holds for the conversation as it is when both are stored. The next
   * load applies the message to its norm instance.
   */
  const checkAndStore = (
    id: ConversationId,
    message: Message,
    canStart: boolean,
    receipt: (result: StoredResult) => readonly BaseEvent[],
  ) => {
    const deciding = decide(id, message, canStart);
    const save = (
      outcome: Effect.Effect.Success<typeof deciding>,
    ): Effect.Effect<SendResult, SqlError.SqlError> => {
      if (outcome === undefined) {
        return unavailable();
      }
      const { result, events } = outcome;
      const stored: StoredResult = { ...result, conversationId: id };
      return Effect.as(store.append([...events, ...receipt(stored)]), stored);
    };
    // Checking the norm alone is fast, so it happens under the database lock.
    if (rules.length === 0) {
      return store.withConversationLock(id, Effect.flatMap(deciding, save));
    }
    // A rule can take seconds, so the check runs before the database lock.
    // If another server changed the conversation in the meantime, check once
    // more, and after a second change ask the sender to retry.
    const attempt = Effect.gen(function* () {
      const outcome = yield* deciding;
      if (outcome === undefined) {
        return yield* unavailable();
      }
      return yield* store.withConversationLock(
        id,
        Effect.zipRight(
          store.unchangedSince(id, outcome.cursor),
          save(outcome),
        ),
      );
    }).pipe(
      Effect.retry({
        times: 1,
        while: (error) => error._tag === "ConversationChanged",
      }),
      Effect.catchTag("ConversationChanged", unavailable),
    );
    return inTurn(locks, id, attempt);
  };
  const send = Effect.fn("send")(function* (
    message: Message,
    conversationId?: ConversationId,
    receipt: Receipt = noReceipt,
  ) {
    return yield* checkAndStore(
      conversationId ?? (yield* newConversationId),
      message,
      conversationId === undefined,
      (result) => receipt(result.conversationId),
    );
  });
  return {
    send,
    sendWithId: (
      id: ConversationId,
      message: Message,
      receipt: (result: StoredResult) => readonly BaseEvent[],
    ) =>
      checkAndStore(id, message, true, receipt).pipe(
        Effect.catchTag("ConversationError", ({ type }) =>
          Effect.succeed({ type }),
        ),
      ),
    close: conversationCloser(store, load),
    readEvents: eventReader(store),
    latest: Effect.map(store.latest, String),
    state: (id) => Effect.map(load(id), stateFields),
  } satisfies Conversations;
});

/** Has the firewall decide on a message, given its conversation as stored. A message that names no published norm is blocked here, because the firewall checks a message against an instance. Returns the result and the events that record it, or nothing if the check could not be completed. */
function messageDecider(
  norms: ReadonlyMap<string, Norm>,
  serverFirewall: ReturnType<typeof firewall>,
  load: ReturnType<typeof conversationReader>,
) {
  return Effect.fn("decideMessage")(function* (
    conversationId: ConversationId,
    message: Message,
    canStart: boolean,
  ) {
    const { cursor, closed, active, ...state } = yield* load(conversationId);
    const client = state.client ?? (canStart ? message.sender : undefined);
    if (
      !client ||
      client === "server" ||
      !isParticipant(message.sender, client)
    ) {
      return yield* new ConversationError({ type: "unknown_conversation" });
    }
    if (closed) {
      return yield* new ConversationError({ type: "closed" });
    }
    const instance = instanceOf(norms, active, message);
    const sent: ConversationMessageEvent = {
      type: "message",
      conversationId,
      timestamp: yield* Clock.currentTimeMillis,
      message,
    };
    const result =
      instance === undefined
        ? ({ type: "blocked", feedback: ["Use a published norm."] } as const)
        : yield* serverFirewall
            .check(
              message,
              {
                conversationId,
                client,
                instance,
                activeInstances: [...active.values()],
              },
              sent.timestamp,
            )
            .pipe(Effect.catchAll(unavailable));
    if (result.type === "unavailable") {
      return undefined;
    }
    const decision: FirewallEvent = {
      ...result,
      conversationId,
      timestamp: yield* Clock.currentTimeMillis,
      msgId: message.id,
    };
    return { cursor, result, events: [sent, decision] } as const;
  });
}

function eventReader(store: Store): Conversations["readEvents"] {
  return Effect.fn("readEvents")(function* (
    reader: Participant,
    { conversationId, cursor = "0" }: ReadEventsParams = {},
    limit: number = PAGE_SIZE,
  ) {
    const entries: Array<ConversationEvent & { readonly cursor: string }> = [];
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
      reader === "server" || conversationId !== undefined ? undefined : reader;
    const visible = visibleTo(reader);
    let after = cursor;
    // Each message takes two stored events. A client reads its blocked message
    // from the first and the reply from the second, and a page can end between
    // them. So the scan starts at the cursor's own event to pair the two again,
    // and that event is not returned.
    for (;;) {
      const page = yield* store.scan(
        { conversationId, cursor: after },
        {
          through,
          client,
          includeCursor: after === cursor,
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
  });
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
      if (!client || !isParticipant(reader, client)) {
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
      yield* store.append([...events, ...receipt(conversationId)]);
    },
    (operation, conversationId) =>
      store.withConversationLock(conversationId, operation),
  );
}

function isParticipant(reader: Participant, client: AgentCard) {
  return reader === "server" || isDeepStrictEqual(client, reader);
}

/**
 * Loads a conversation from its events. The store holds no instances: each
 * allowed message starts, updates or ends one as it is read. The cache keeps
 * the result, so the next load reads only the events after it. Only committed
 * events enter the cache.
 */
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
    const next = decisionPairer();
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
        if (pair.decision.type === "allowed") {
          awaitingReply = message.sender !== "server";
          applyMessage(norms, active, message, pair.sent.timestamp);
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

function applyMessage(
  norms: ReadonlyMap<string, Norm>,
  active: Map<string, Instance>,
  message: Message,
  timestamp: number,
) {
  const instance = instanceOf(norms, active, message);
  if (instance === undefined) {
    return;
  }
  const next = updateInstance(instance, message, timestamp);
  if (next === undefined) {
    active.delete(instance.norm.name);
  } else {
    active.set(instance.norm.name, next);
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
 * Runs this server's sends to one conversation one at a time. A lock is in `locks` only
 * while a send holds it or waits for it, so the map stays as small as the
 * sends in progress, whatever ids callers name.
 */
function inTurn<A, E, R>(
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
