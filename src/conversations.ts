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
  RcMap,
} from "effect";
import { isDeepStrictEqual } from "node:util";
import type { Store } from "./database.js";
import {
  type BaseEvent,
  checkedMessage,
  type ConversationEvent,
  type ConversationMessageEvent,
  type FirewallEvent,
  isClosure,
  type Page,
  PAGE_SIZE,
  type ReadEventsParams,
  visibleTo,
} from "./events.js";
import {
  firewall,
  type FirewallResult,
  type FirewallRule,
} from "./firewall.js";
import {
  type AgentCard,
  type ConversationId,
  type Message,
  newConversationId,
  type Participant,
  senderRole,
} from "./messages.js";
import { type Instance, type Norm, updateInstance } from "./norms/index.js";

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
type SendResult = SendAllowedResult | SendBlockedResult;

/**
 * A receipt as stored, with the conversation it was recorded on.
 *
 * @category Conversation operations
 */
interface StoredReceipt {
  readonly conversationId: string;
  readonly payload: unknown;
}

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
 * Reject an operation on an unknown or closed conversation, or one whose
 * check could not be completed. The sender can retry an unavailable check.
 *
 * @category Conversation operations
 */
export class ConversationError extends Data.TaggedError("ConversationError")<{
  readonly type: "unknown_conversation" | "closed" | "unavailable";
}> {}

const noReceipt: Receipt = () => [];

const EMPTY_CONVERSATION: Conversation = {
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
   */
  readonly send: (
    message: Message,
    conversationId?: ConversationId,
    receipt?: Receipt,
  ) => Effect.Effect<SendResult, OperationError>;
  /**
   * The adapter supplies the reader’s verified identity.
   * Returns only events visible to that reader. If it can see none yet,
   * waits up to `wait` seconds for the first.
   */
  readonly readEvents: (
    reader: Participant,
    params?: ReadEventsParams & { readonly wait?: number },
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
   * first message under an ID starts the conversation.
   */
  readonly sendWithId: (
    id: ConversationId,
    message: Message,
  ) => Effect.Effect<SendResult, OperationError>;
  /** Records a receipt on an open conversation, with no other event. */
  readonly record: (
    conversationId: ConversationId,
    receipt: Receipt,
  ) => Effect.Effect<void, OperationError>;
  /** The receipt stored under a deduplication key, if there is one. */
  readonly findReceipt: (
    deduplicationKey: string,
  ) => Effect.Effect<StoredReceipt | undefined, SqlError.SqlError>;
  /** The cursor of the last event in the store. */
  readonly latest: Effect.Effect<string, SqlError.SqlError>;
  readonly state: (
    id: ConversationId,
  ) => Effect.Effect<
    ConversationState,
    SqlError.SqlError | ParseResult.ParseError
  >;
}

/** What one server's conversation operations share. */
interface ConversationsContext {
  readonly store: Store;
  readonly norms: ReadonlyMap<string, Norm>;
  readonly rules: readonly FirewallRule[];
  readonly serverFirewall: ServerFirewall;
  /** Each conversation as of the last load. */
  readonly cache: Cache.Cache<ConversationId, Conversation>;
  /** The locks of this server's sends in progress. */
  readonly locks: ConversationLocks;
}

type ServerFirewall = ReturnType<typeof firewall>;

/** One lock for each conversation, kept only while a send holds it or waits for it. */
type ConversationLocks = RcMap.RcMap<ConversationId, Effect.Semaphore>;

/**
 * A completed check: the conversation's cursor when it was checked, the
 * result, and the two events that record the message and the result.
 */
interface Decision {
  readonly cursor: string;
  readonly result: FirewallResult;
  readonly events: readonly [ConversationMessageEvent, FirewallEvent];
}

/** The shared conversation operations used by both adapters. */
export const openConversations = Effect.fn("openConversations")(function* (
  store: Store,
  published: readonly Norm[],
  rules: readonly FirewallRule[],
) {
  const cache = yield* Cache.make<ConversationId, Conversation>({
    capacity: 1000,
    timeToLive: Duration.infinity,
    // Unused: a load must not store an unknown conversation.
    lookup: () => Effect.succeed(EMPTY_CONVERSATION),
  });
  const locks: ConversationLocks = yield* RcMap.make({
    lookup: () => Effect.makeSemaphore(1),
  });
  const context: ConversationsContext = {
    store,
    norms: new Map(published.map((norm) => [norm.name, norm])),
    rules,
    serverFirewall: firewall(rules),
    cache,
    locks,
  };
  return {
    send: (message, conversationId, receipt) =>
      send(context, message, conversationId, receipt),
    sendWithId: (id, message) =>
      checkAndStore(context, id, message, true, noReceipt),
    record: (conversationId, receipt) =>
      recordReceipt(context, conversationId, receipt),
    findReceipt: store.lookup,
    close: (conversationId, reader, receipt) =>
      closeConversation(context, conversationId, reader, receipt),
    readEvents: (reader, params, limit) =>
      waitForEvents(store, reader, params, limit),
    latest: Effect.map(store.latest, String),
    state: (id) => conversationState(context, id),
  } satisfies Conversations;
});

const send = Effect.fn("send")(function* (
  context: ConversationsContext,
  message: Message,
  conversationId?: ConversationId,
  receipt: Receipt = noReceipt,
) {
  const canStart = conversationId === undefined;
  const id = canStart ? yield* newConversationId : conversationId;
  return yield* checkAndStore(context, id, message, canStart, receipt);
});

function conversationState(context: ConversationsContext, id: ConversationId) {
  return Effect.gen(function* () {
    const conversation = yield* loadConversation(context, id);
    const { client, closed, awaitingReply } = conversation;
    return { client, closed, awaitingReply };
  });
}

/**
 * Checks the message and stores it with its result, allowed or blocked. The
 * result holds for the conversation as it is when both are stored. The next
 * load applies the message to its norm instance.
 */
function checkAndStore(
  context: ConversationsContext,
  id: ConversationId,
  message: Message,
  canStart: boolean,
  receipt: Receipt,
) {
  const { store, rules, locks } = context;
  const deciding = decideMessage(context, id, message, canStart);

  // Checking the norm alone is fast, so it happens under the database lock.
  if (rules.length === 0) {
    const decideAndSave = Effect.gen(function* () {
      const decision = yield* deciding;
      return yield* saveDecision(store, id, receipt, decision);
    });
    return store.withConversationLock(id, decideAndSave);
  }

  // A rule can take seconds, so the check runs before the database lock.
  // If another server changed the conversation in the meantime, check once
  // more, and after a second change ask the sender to retry.
  const decideThenSave = Effect.gen(function* () {
    const decision = yield* deciding;
    const saveIfUnchanged = Effect.gen(function* () {
      yield* store.unchangedSince(id, decision.cursor);
      return yield* saveDecision(store, id, receipt, decision);
    });
    return yield* store.withConversationLock(id, saveIfUnchanged);
  });
  const attempt = decideThenSave.pipe(
    Effect.retry({
      times: 1,
      while: (error) => error._tag === "ConversationChanged",
    }),
    Effect.catchTag("ConversationChanged", unavailable),
  );
  return inTurn(locks, id, attempt);
}

/** Stores the message with its result. */
function saveDecision(
  store: Store,
  id: ConversationId,
  receipt: Receipt,
  decision: Decision,
): Effect.Effect<SendResult, SqlError.SqlError> {
  return Effect.gen(function* () {
    const events = [...decision.events, ...receipt(id)];
    yield* store.append(events);
    return { ...decision.result, conversationId: id };
  });
}

function unavailable() {
  return new ConversationError({ type: "unavailable" });
}

/** Has the firewall decide on a message, given its conversation as stored. A message that names no published norm is blocked here, because the firewall checks a message against an instance. Returns the result and the events that record it. */
const decideMessage = Effect.fn("decideMessage")(function* (
  context: ConversationsContext,
  conversationId: ConversationId,
  message: Message,
  canStart: boolean,
): Effect.fn.Return<Decision, OperationError> {
  const conversation = yield* loadConversation(context, conversationId);
  const starter = canStart ? message.sender : undefined;
  const client = conversation.client ?? starter;
  if (
    client === undefined ||
    client === "server" ||
    !isParticipant(message.sender, client)
  ) {
    return yield* new ConversationError({ type: "unknown_conversation" });
  }
  if (conversation.closed) {
    return yield* new ConversationError({ type: "closed" });
  }

  const instance = instanceOf(context.norms, conversation.active, message);
  const sentAt = yield* Clock.currentTimeMillis;
  const sent: ConversationMessageEvent = {
    type: "message",
    conversationId,
    timestamp: sentAt,
    message,
  };

  let result: FirewallResult;
  if (instance === undefined) {
    result = { type: "blocked", feedback: ["Use a published norm."] };
  } else {
    const firewallContext = {
      client,
      instance,
      activeInstances: [...conversation.active.values()],
    };
    const checking = context.serverFirewall.check(sent, firewallContext);
    result = yield* Effect.mapError(checking, unavailable);
  }

  const decidedAt = yield* Clock.currentTimeMillis;
  const decision: FirewallEvent = {
    ...result,
    conversationId,
    timestamp: decidedAt,
    msgId: message.id,
  };
  const decided: Decision = {
    cursor: conversation.cursor,
    result,
    events: [sent, decision],
  };
  return decided;
});

/** Each read continues from the last one's cursor, so it does not start over at events hidden from the participant. */
const waitForEvents = Effect.fn("waitForEvents")(function* (
  store: Store,
  reader: Participant,
  {
    conversationId,
    cursor,
    wait,
  }: ReadEventsParams & { readonly wait?: number } = {},
  limit: number = PAGE_SIZE,
) {
  const readAfter = (position?: string) =>
    readEvents(store, reader, { conversationId, cursor: position }, limit);
  let page = yield* readAfter(cursor);
  if (page.entries.length > 0 || !wait) {
    return page;
  }

  const pollUntilEvents = Effect.gen(function* () {
    while (page.entries.length === 0) {
      yield* Effect.sleep("250 millis");
      page = yield* readAfter(page.cursor);
    }
  });
  yield* Effect.timeoutOption(pollUntilEvents, Duration.seconds(wait));
  return page;
});

const readEvents = Effect.fn("readEvents")(function* (
  store: Store,
  reader: Participant,
  { conversationId, cursor = "0" }: ReadEventsParams,
  limit: number,
) {
  const entries: Array<ConversationEvent & { readonly cursor: string }> = [];
  const nothingNew = { entries, cursor, hasMore: false };

  const through = yield* store.latest;
  if (cursor === String(through)) {
    return nothingNew;
  }
  if (conversationId !== undefined && reader !== "server") {
    const owner = yield* store.owner(conversationId);
    if (!isDeepStrictEqual(reader, owner)) {
      return nothingNew;
    }
  }

  const readsEveryConversation =
    reader === "server" || conversationId !== undefined;
  const client = readsEveryConversation ? undefined : reader;
  // Each message takes two stored events.
  const scanLimit = Math.min(PAGE_SIZE, limit * 2 + 2);
  let after = cursor;
  for (;;) {
    const page = yield* store.scan(
      { conversationId, cursor: after },
      { through, client, limit: scanLimit },
    );
    for (const row of page.entries) {
      const events = visibleTo(reader, row.event, row.cursor);
      // A page can end between a client's blocked message and the reply.
      const unread = events.filter((event) => event.cursor !== cursor);
      entries.push(...unread);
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

const closeConversation = Effect.fn("close")(function* (
  context: ConversationsContext,
  conversationId: ConversationId,
  reader: Participant,
  receipt: Receipt = noReceipt,
) {
  const closing = Effect.gen(function* () {
    const conversation = yield* loadConversation(context, conversationId);
    const { client, closed } = conversation;
    if (client === undefined || !isParticipant(reader, client)) {
      return yield* new ConversationError({ type: "unknown_conversation" });
    }

    const events: ConversationEvent[] = [];
    if (!closed) {
      const closedAt = yield* Clock.currentTimeMillis;
      events.push({
        type: "state",
        closed: true,
        conversationId,
        timestamp: closedAt,
      });
    }
    yield* context.store.append([...events, ...receipt(conversationId)]);
  });
  yield* context.store.withConversationLock(conversationId, closing);
});

const recordReceipt = Effect.fn("record")(function* (
  context: ConversationsContext,
  conversationId: ConversationId,
  receipt: Receipt,
) {
  const recording = Effect.gen(function* () {
    const conversation = yield* loadConversation(context, conversationId);
    if (conversation.closed) {
      return yield* new ConversationError({ type: "closed" });
    }
    yield* context.store.append(receipt(conversationId));
  });
  yield* context.store.withConversationLock(conversationId, recording);
});

function isParticipant(reader: Participant, client: AgentCard) {
  return reader === "server" || isDeepStrictEqual(client, reader);
}

/**
 * Loads a conversation from its events. The store holds no instances: each
 * allowed message starts, updates or ends one as it is read. The cache keeps
 * the result, so the next load reads only the events after it. Only committed
 * events enter the cache.
 */
const loadConversation = Effect.fn("loadConversation")(function* (
  { store, norms, cache }: ConversationsContext,
  conversationId: ConversationId,
) {
  const cached = yield* cache.getOption(conversationId);
  const snapshot = Option.getOrElse(cached, () => EMPTY_CONVERSATION);
  const active = new Map(snapshot.active);
  let { cursor, client, closed, awaitingReply } = snapshot;
  let page;
  do {
    page = yield* store.read({ conversationId, cursor });
    for (const event of page.entries) {
      if (isClosure(event)) {
        closed = true;
        awaitingReply = false;
        active.clear();
      }
      const checked = checkedMessage(event);
      if (!checked) {
        continue;
      }
      const { message, timestamp } = checked.sent.event;
      if (message.sender !== "server") {
        client ??= message.sender;
      }
      if (checked.type === "allowed") {
        awaitingReply = message.sender !== "server";
        applyMessage(norms, active, message, timestamp);
      }
    }
    cursor = page.cursor;
  } while (page.hasMore);
  const conversation = { cursor, client, closed, active, awaitingReply };
  if (client !== undefined) {
    yield* cache.set(conversationId, conversation);
  }
  return conversation;
});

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
  const sender = senderRole(message.sender);
  const { fields } = message;
  const updated = updateInstance(instance, { sender, fields }, timestamp);
  if (updated === undefined) {
    active.delete(instance.norm.name);
  } else {
    active.set(instance.norm.name, updated);
  }
}

/** The message's own norm instance, active or new, if it names a published norm. */
function instanceOf(
  norms: ReadonlyMap<string, Norm>,
  active: Conversation["active"],
  { fields }: Message,
): Instance | undefined {
  if (typeof fields.norm !== "string") {
    return undefined;
  }
  const norm = norms.get(fields.norm);
  if (norm === undefined) {
    return undefined;
  }
  return active.get(norm.name) ?? { state: "new", norm };
}

function fullPage<T extends { readonly cursor: string }>(
  entries: readonly T[],
  limit: number,
  cursor: string,
) {
  const page = entries.slice(0, limit);
  const lastCursor = page.at(-1)?.cursor ?? cursor;
  return { entries: page, cursor: lastCursor, hasMore: true };
}

/**
 * Runs this server's sends to one conversation one at a time. A lock is in `locks` only
 * while a send holds it or waits for it, so the map stays as small as the
 * sends in progress, whatever ids callers name.
 */
function inTurn<A, E, R>(
  locks: ConversationLocks,
  conversationId: ConversationId,
  send: Effect.Effect<A, E, R>,
) {
  const sendInTurn = Effect.gen(function* () {
    const semaphore = yield* RcMap.get(locks, conversationId);
    return yield* semaphore.withPermits(1)(send);
  });
  return Effect.scoped(sendInTurn);
}
