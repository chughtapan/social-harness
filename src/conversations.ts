/**
 * @file Shared operations on conversations between a Client Agent and the
 * Server Agent, and the events of a conversation that each participant sees.
 */
import type { SqlError } from "@effect/sql";
import {
  Cache,
  Clock,
  Data,
  Duration,
  Effect,
  Either,
  Option,
  type ParseResult,
  RcMap,
  Schema,
  Stream,
} from "effect";
import { isDeepStrictEqual } from "node:util";
import { BaseEvent, type EventRegistry } from "./events.js";
import {
  firewall,
  type FirewallBlockedEvent,
  type FirewallRule,
} from "./firewall.js";
import { AgentCard } from "./identity.js";
import {
  type ConversationId,
  Message,
  MsgId,
  type Participant,
} from "./messages.js";
import {
  type Instance,
  type Norm,
  parseMessage,
  say,
  updateInstance,
} from "./norms/index.js";
import {
  ConversationMessageReceivedEvent,
  type Cursor,
  type EventStore,
  type Page,
  PAGE_SIZE,
  START_CURSOR,
  type StoredEvent,
  type WithCursor,
} from "./storage.js";

/** The parts of the read contract: a cursor, a page of entries and its size. */
export { Cursor, PAGE_SIZE, START_CURSOR, type WithCursor } from "./storage.js";

/**
 * The longest a read may wait for something new. Clients and proxies commonly
 * give up on a request after about a minute, so this stays below that.
 */
export const MAXIMUM_WAIT_SECONDS = 50;

const EMPTY_CONVERSATION: ConversationState = {
  awaitingReply: false,
  closed: false,
  activeInstances: new Map(),
};

const ConversationStartedEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("conversation.started"),
  /** The Client Agent that started the conversation. */
  client: AgentCard,
});
/**
 * A Client Agent started a conversation, whether or not its first message
 * was allowed.
 *
 * @category Conversation events
 */
type ConversationStartedEvent = typeof ConversationStartedEvent.Type;

const ConversationMessageDeliveredEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("conversation.message-delivered"),
  message: Message,
  /** The Client Agent of the conversation. */
  client: AgentCard,
});
/**
 * The firewall allowed a message, so its recipient can read it.
 *
 * @category Conversation events
 */
type ConversationMessageDeliveredEvent =
  typeof ConversationMessageDeliveredEvent.Type;

const ConversationClosedEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("conversation.closed"),
  /** The Client Agent of the conversation. */
  client: AgentCard,
});
/** @category Conversation events */
type ConversationClosedEvent = typeof ConversationClosedEvent.Type;

declare module "./events.js" {
  interface EventTypes {
    readonly "conversation.started": ConversationStartedEvent;
    readonly "conversation.message-delivered": ConversationMessageDeliveredEvent;
    readonly "conversation.closed": ConversationClosedEvent;
  }
}

/** The schema of events visible to an agent. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- MCP tools and subscriptions use the same event schema.
export const ConversationEvent = Schema.Union(
  Schema.Struct({
    ...BaseEvent.fields,
    type: Schema.Literal("message"),
    message: Message,
  }),
  Schema.Struct({ ...BaseEvent.fields, type: Schema.Literal("closed") }),
);
/**
 * A message in a conversation, or the event that closes it.
 *
 * @category Conversation operations
 */
export type ConversationEvent = typeof ConversationEvent.Type;

/**
 * The shared conversation operations used by both adapters.
 *
 * @category Conversation operations
 */
export interface Conversations {
  /**
   * The first message under an ID starts the conversation, and only a Client
   * Agent's can. The adapter decides which IDs its callers may name.
   */
  readonly send: (
    conversationId: ConversationId,
    message: Message,
  ) => Effect.Effect<SendResult, OperationError>;
  /**
   * The adapter supplies the reader’s verified identity.
   * Returns only events visible to that reader. If it can see none yet,
   * waits up to `wait` seconds for the first.
   */
  readonly readEvents: (
    reader: Participant,
    params?: ConversationReadEventsParams,
  ) => Effect.Effect<
    Page<WithCursor<ConversationEvent>>,
    SqlError.SqlError | ParseResult.ParseError
  >;
  readonly close: (
    conversationId: ConversationId,
    participant: Participant,
  ) => Effect.Effect<void, OperationError>;
  /** The cursor of the last event in the store. */
  readonly lastCursor: Effect.Effect<Cursor, SqlError.SqlError>;
  readonly state: (
    id: ConversationId,
  ) => Effect.Effect<
    ConversationState,
    SqlError.SqlError | ParseResult.ParseError
  >;
}

/** Registers the closed event. */
export const registerConversationEvents = Effect.fn(
  "registerConversationEvents",
)(function* (registry: EventRegistry) {
  yield* registry.register("conversation.started", ConversationStartedEvent);
  yield* registry.register(
    "conversation.message-delivered",
    ConversationMessageDeliveredEvent,
  );
  yield* registry.register("conversation.closed", ConversationClosedEvent);
});

/** The shared conversation operations used by both adapters. */
export const createConversations = Effect.fn("createConversations")(function* (
  store: EventStore,
  norms: readonly Norm[],
  rules: readonly FirewallRule[],
) {
  const cache = yield* Cache.make<ConversationId, ConversationState>({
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
    norms,
    serverFirewall: firewall(rules),
    cache,
    locks,
  };
  return {
    send: (id, message) =>
      withConversationLock(locks, id, send(context, id, message)),
    close: (id, participant) =>
      withConversationLock(locks, id, close(context, id, participant)),
    readEvents: (reader, params) => readEvents(context, reader, params),
    lastCursor: store.lastCursor,
    state: (id) => loadConversation(context, id),
  } satisfies Conversations;
});

/** @category Conversation operations */
type SendResult = SendAllowedResult | SendBlockedResult;

/** @category Conversation operations */
interface SendAllowedResult {
  readonly type: "allowed";
}

/** @category Conversation operations */
interface SendBlockedResult {
  readonly type: "blocked";
  readonly feedback: readonly string[];
}

/** @category Conversation operations */
type OperationError =
  | ConversationError
  | SqlError.SqlError
  | ParseResult.ParseError;

/**
 * Reject an operation on an unknown or closed conversation, or one whose
 * check could not be completed. The sender can retry an unavailable check.
 *
 * @category Conversation operations
 */
export class ConversationError extends Data.TaggedError("ConversationError")<{
  readonly type: "unknown_conversation" | "closed" | "unavailable";
}> {}

/**
 * What a participant reads, and how long the read may wait.
 *
 * @category Conversation operations
 */
interface ConversationReadEventsParams {
  readonly conversationId?: ConversationId;
  /** Omit to start at the beginning. */
  readonly cursor?: Cursor;
  /** The seconds to wait for a first visible event. Omit to return at once. */
  readonly wait?: number;
}

/** @category Conversation operations */
interface ConversationState {
  /** The Client Agent that started the conversation. */
  readonly client?: AgentCard;
  /** Whether the last allowed message is the Client Agent’s. */
  readonly awaitingReply: boolean;
  readonly closed: boolean;
  /** The instance under way for each norm, by the norm's name. */
  readonly activeInstances: ReadonlyMap<string, Instance>;
  /** The last event this state includes. */
  readonly cursor?: Cursor;
}

/** What one server's conversation operations share. */
interface ConversationsContext {
  readonly store: EventStore;
  readonly norms: readonly Norm[];
  readonly serverFirewall: ReturnType<typeof firewall>;
  /** Each conversation as of the last load. */
  readonly cache: Cache.Cache<ConversationId, ConversationState>;
  /** The locks of the sends and closes in progress. */
  readonly locks: ConversationLocks;
}

/** One lock for each conversation, kept only while an operation holds it or waits for it. */
type ConversationLocks = RcMap.RcMap<ConversationId, Effect.Semaphore>;

/** Runs the operation while no other runs on the conversation. Sends and closes on one conversation run one at a time. */
function withConversationLock<A, E, R>(
  locks: ConversationLocks,
  id: ConversationId,
  operation: Effect.Effect<A, E, R>,
) {
  const waitThenRun = Effect.gen(function* () {
    const lock = yield* RcMap.get(locks, id);
    return yield* lock.withPermits(1)(operation);
  });
  return Effect.scoped(waitThenRun);
}

/**
 * Saves the message event when the message arrives, checks the message
 * against its conversation as stored, and saves the result event. A message
 * that does not parse is blocked without asking the firewall. A message whose
 * check cannot be completed stays stored without a result. The next load
 * applies an allowed message to its norm instance.
 */
const send = Effect.fn("send")(function* (
  context: ConversationsContext,
  conversationId: ConversationId,
  message: Message,
): Effect.fn.Return<SendResult, OperationError> {
  const conversation = yield* loadConversation(context, conversationId);
  // The first sender under an ID starts the conversation.
  const client = conversation.client ?? message.sender;
  if (client === "server" || !isParticipant(message.sender, client)) {
    return yield* new ConversationError({ type: "unknown_conversation" });
  }
  if (conversation.closed) {
    return yield* new ConversationError({ type: "closed" });
  }

  const arrivedAt = yield* Clock.currentTimeMillis;
  const messageEvent = ConversationMessageReceivedEvent.make({
    type: "conversation.message-received",
    conversationId,
    timestamp: arrivedAt,
    message,
    client,
  });
  const started = ConversationStartedEvent.make({
    type: "conversation.started",
    conversationId,
    timestamp: arrivedAt,
    client,
  });
  yield* context.store.append(
    conversation.client ? [messageEvent] : [started, messageEvent],
  );

  const checking = context.serverFirewall.checkReceived(
    context.norms,
    messageEvent,
    conversation.activeInstances,
  );
  const result = yield* Effect.mapError(
    checking,
    () => new ConversationError({ type: "unavailable" }),
  );
  if (result.type === "firewall.blocked") {
    yield* context.store.append([result]);
    return { type: "blocked", feedback: result.feedback };
  }
  const delivered = ConversationMessageDeliveredEvent.make({
    type: "conversation.message-delivered",
    conversationId,
    timestamp: result.timestamp,
    message,
    client,
  });
  yield* context.store.append([result, delivered]);
  return { type: "allowed" };
});

/**
 * Reads a page of the events the reader sees. With `wait`, a read that finds
 * none tries again until one appears or the seconds run out. Each try
 * continues from the last one's cursor, so it does not start over at events
 * hidden from the reader.
 */
const readEvents = Effect.fn("readEvents")(function* (
  context: ConversationsContext,
  reader: Participant,
  { conversationId, cursor, wait }: ConversationReadEventsParams = {},
) {
  const readAfter = (cursor = START_CURSOR) =>
    readPage(context, reader, cursor, conversationId);
  let page = yield* readAfter(cursor);
  if (page.entries.length > 0 || !wait) {
    return page;
  }

  const filter = visibleEvents({ conversationId });
  const waitForEvents = Effect.gen(function* () {
    while (page.entries.length === 0) {
      const later = context.store.subscribe({ filter, cursor: page.cursor });
      yield* Stream.runHead(later);
      page = yield* readAfter(page.cursor);
    }
  });
  yield* Effect.timeoutOption(waitForEvents, Duration.seconds(wait));
  return page;
});

/** One page of the events the reader sees after the cursor. */
const readPage = Effect.fn("readPage")(function* (
  context: ConversationsContext,
  reader: Participant,
  cursor: Cursor,
  conversationId?: ConversationId,
) {
  const entries: Array<WithCursor<ConversationEvent>> = [];
  const nothingNew = { entries, cursor, hasMore: false };

  const { store } = context;
  const last = yield* store.lastCursor;
  if (cursor === last) {
    return nothingNew;
  }

  // A client reads only its own conversations, and learns nothing of another's.
  const client = reader === "server" ? undefined : reader;
  let next = cursor;
  for (;;) {
    const page = yield* store.readPage({
      filter: visibleEvents({ conversationId, client }),
      cursor: next,
    });
    for (const stored of page.entries) {
      const events = eventsFor(reader, stored);
      // A page can end between a client's blocked message and the reply.
      const unread = events.filter((event) => event.cursor !== cursor);
      entries.push(...unread);
      if (entries.length > PAGE_SIZE) {
        const full = entries.slice(0, PAGE_SIZE);
        const lastCursor = full.at(-1)?.cursor ?? cursor;
        return { entries: full, cursor: lastCursor, hasMore: true };
      }
    }
    if (!page.hasMore) {
      // The reader has passed every event up to `last`, including the ones it cannot see.
      return { entries, cursor: laterOf(page.cursor, last), hasMore: false };
    }
    next = page.cursor;
  }
});

/** The filter for the events that show an agent something, among those with these fields. */
function visibleEvents(fields: {
  readonly conversationId?: ConversationId;
  readonly client?: AgentCard;
}) {
  return {
    "conversation.closed": fields,
    "conversation.message-delivered": fields,
    "firewall.blocked": fields,
  };
}

/** The later of two cursors. Cursors compare as numbers. */
function laterOf(one: Cursor, other: Cursor) {
  return BigInt(one) > BigInt(other) ? one : other;
}

/** The events a reader gets for one stored event: none, the event, or a blocked message with the reply that explains it. */
function eventsFor(
  reader: Participant,
  event: StoredEvent<keyof ReturnType<typeof visibleEvents>>,
): ReadonlyArray<WithCursor<ConversationEvent>> {
  const { conversationId, timestamp, cursor } = event;
  if (event.type === "conversation.closed") {
    return [{ type: "closed", conversationId, timestamp, cursor }];
  }

  if (event.type === "conversation.message-delivered") {
    return [messageFor(event, cursor)];
  }
  const { messageEvent } = event;
  if (messageEvent === undefined) {
    return [];
  }

  // Only the client that sent a blocked message sees it, with its feedback.
  if (reader === "server" || messageEvent.message.sender === "server") {
    return [];
  }
  const reply = replyWithFeedback(event, cursor);
  return [messageFor(messageEvent, messageEvent.cursor), reply];
}

/** A stored message as an agent sees it, at a cursor. */
function messageFor(
  {
    conversationId,
    timestamp,
    message,
  }: Pick<
    ConversationMessageReceivedEvent,
    "conversationId" | "timestamp" | "message"
  >,
  cursor: Cursor,
): WithCursor<ConversationEvent> {
  return { type: "message", conversationId, timestamp, message, cursor };
}

/** The `say` that answers a client's blocked message. The store holds only the feedback, so each read builds it. */
function replyWithFeedback(
  blocked: FirewallBlockedEvent,
  cursor: Cursor,
): WithCursor<ConversationEvent> {
  const text = blocked.feedback.join("\n");
  return {
    type: "message",
    conversationId: blocked.conversationId,
    timestamp: blocked.timestamp,
    message: {
      id: MsgId.make(`feedback_${cursor}`),
      sender: "server",
      fields: say(text),
    },
    cursor,
  };
}

const close = Effect.fn("close")(function* (
  context: ConversationsContext,
  conversationId: ConversationId,
  participant: Participant,
) {
  const { client, closed } = yield* loadConversation(context, conversationId);
  if (client === undefined || !isParticipant(participant, client)) {
    return yield* new ConversationError({ type: "unknown_conversation" });
  }
  if (closed) {
    return;
  }
  const closedAt = yield* Clock.currentTimeMillis;
  const closedEvent = ConversationClosedEvent.make({
    type: "conversation.closed",
    conversationId,
    timestamp: closedAt,
    client,
  });
  yield* context.store.append([closedEvent]);
});

function isParticipant(participant: Participant, client: AgentCard) {
  return participant === "server" || isDeepStrictEqual(client, participant);
}

/**
 * Loads a conversation from its events. The
 * store holds no instances: each allowed message starts, updates or ends one
 * as it is read. The cache keeps the result, so the next load reads only the
 * events after it. Only committed events enter the cache.
 */
const loadConversation = Effect.fn("loadConversation")(function* (
  { store, norms, cache }: ConversationsContext,
  conversationId: ConversationId,
) {
  const cached = yield* cache.getOption(conversationId);
  const previous = Option.getOrElse(cached, () => EMPTY_CONVERSATION);
  const activeInstances = new Map(previous.activeInstances);
  let { cursor, client, closed, awaitingReply } = previous;
  let page;
  do {
    const filter = {
      "conversation.started": { conversationId },
      "conversation.closed": { conversationId },
      "conversation.message-delivered": { conversationId },
    };
    page = yield* store.readPage({ filter, cursor });
    for (const event of page.entries) {
      if (event.type === "conversation.closed") {
        closed = true;
        awaitingReply = false;
        activeInstances.clear();
      }
      if (event.type === "conversation.started") {
        client = event.client;
      }
      if (event.type === "conversation.message-delivered") {
        awaitingReply = event.message.sender !== "server";
        applyMessage(norms, activeInstances, event);
      }
    }
    cursor = page.cursor;
  } while (page.hasMore);
  const conversation = {
    cursor,
    client,
    closed,
    activeInstances,
    awaitingReply,
  };
  if (client !== undefined) {
    yield* cache.set(conversationId, conversation);
  }
  return conversation;
});

/** Updates the norm instance of an allowed message. Skips a message that no longer parses. */
function applyMessage(
  norms: readonly Norm[],
  activeInstances: Map<string, Instance>,
  messageEvent: ConversationMessageDeliveredEvent,
) {
  const parsed = Either.getOrUndefined(parseMessage(norms, messageEvent));
  if (parsed === undefined) {
    return;
  }
  const { name } = parsed.header.norm;
  const updated = updateInstance(parsed, activeInstances.get(name));
  if (updated === undefined) {
    activeInstances.delete(name);
  } else {
    activeInstances.set(name, updated);
  }
}
