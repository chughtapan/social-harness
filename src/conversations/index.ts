/** @file Records conversation changes and filters events for each participant. */
import type { SqlError } from "@effect/sql";
import {
  Cache,
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Either,
  Layer,
  Option,
  type ParseResult,
  RcMap,
  Schema,
  Stream,
} from "effect";
import { isDeepStrictEqual } from "node:util";
import { BaseEvent } from "../events.js";
import { Firewall } from "../firewall/index.js";
import { AgentCard } from "../identity.js";
import {
  type ConversationId,
  Message,
  MsgId,
  type Participant,
} from "../messages.js";
import {
  type Instance,
  type Norm,
  parseMessage,
  say,
  updateInstance,
} from "../norms/index.js";
import {
  ConversationMessageReceivedEvent,
  type Cursor,
  EventStore,
  type Page,
  PAGE_SIZE,
  START_CURSOR,
  type StoredEvent,
  type WithCursor,
} from "../storage.js";

/** Conversation reads share the event store’s cursors and page limit. */
export {
  Cursor,
  PAGE_SIZE,
  START_CURSOR,
  type WithCursor,
} from "../storage.js";

/** Keep long polls below the one-minute timeout common to clients and proxies. */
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

declare module "../events.js" {
  interface EventTypes {
    readonly "conversation.started": ConversationStartedEvent;
    readonly "conversation.message-delivered": ConversationMessageDeliveredEvent;
    readonly "conversation.closed": ConversationClosedEvent;
  }
}

/** Agents see only messages and closures. */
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
 * When the firewall blocks a Client Agent’s message, only that agent sees
 * the message and feedback in its history.
 *
 * @category Conversation operations
 */
export type ConversationEvent = typeof ConversationEvent.Type;

/**
 * Adapters supply verified identities and decide which conversation IDs callers may use.
 *
 * @category Conversation operations
 */
export interface Conversations {
  /**
   * Only a Client Agent can start a conversation. Its first message starts
   * the conversation even if the firewall blocks it.
   */
  readonly send: (
    conversationId: ConversationId,
    message: Message,
  ) => Effect.Effect<SendResult, OperationError>;
  /**
   * Each Client Agent sees only conversations it started. The Server Agent can
   * read every conversation.
   */
  readonly readEvents: (
    reader: Participant,
    params?: ConversationReadEventsParams,
  ) => Effect.Effect<
    Page<WithCursor<ConversationEvent>>,
    SqlError.SqlError | ParseResult.ParseError
  >;
  /** Either participant can close the conversation. Closing it again has no effect. */
  readonly close: (
    conversationId: ConversationId,
    participant: Participant,
  ) => Effect.Effect<void, OperationError>;
  /** The last cursor in the entire store, including events the reader cannot see. */
  readonly lastCursor: Effect.Effect<Cursor, SqlError.SqlError>;
  /** An unknown conversation has no `client`. */
  readonly state: (
    id: ConversationId,
  ) => Effect.Effect<
    ConversationState,
    SqlError.SqlError | ParseResult.ParseError
  >;
}
/** The server's conversation operations. */
export const Conversations = Context.GenericTag<Conversations>("Conversations");

/** The schemas of the conversation events. */
export const conversationEventSchemas = {
  "conversation.started": Schema.typeSchema(ConversationStartedEvent),
  "conversation.message-received": Schema.typeSchema(
    ConversationMessageReceivedEvent,
  ),
  "conversation.message-delivered": Schema.typeSchema(
    ConversationMessageDeliveredEvent,
  ),
  "conversation.closed": Schema.typeSchema(ConversationClosedEvent),
};

/** Serializes sends and closures for each conversation on this server. */
export function conversationsLayer(norms: readonly Norm[]) {
  return Layer.scoped(Conversations, createConversations(norms));
}

const createConversations = Effect.fn("createConversations")(function* (
  norms: readonly Norm[],
) {
  const store = yield* EventStore;
  const firewall = yield* Firewall;
  const cache = yield* Cache.make<ConversationId, ConversationState>({
    capacity: 1000,
    timeToLive: Duration.infinity,
    // Never cache an unknown conversation.
    lookup: () => Effect.succeed(EMPTY_CONVERSATION),
  });
  const locks: ConversationLocks = yield* RcMap.make({
    lookup: () => Effect.makeSemaphore(1),
  });
  const context: ConversationsContext = { store, norms, firewall, cache };
  const conversations: Conversations = {
    send: (id, message) =>
      withConversationLock(locks, id, send(context, id, message)),
    close: (id, participant) =>
      withConversationLock(locks, id, close(context, id, participant)),
    readEvents: (reader, params) => readEvents(store, reader, params),
    lastCursor: store.lastCursor,
    state: (id) => loadConversation(context, id),
  };
  return conversations;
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
 * Callers outside the conversation receive `unknown_conversation`.
 * After closure, sends fail with `closed`. The sender can retry an `unavailable` check.
 *
 * @category Conversation operations
 */
export class ConversationError extends Data.TaggedError("ConversationError")<{
  readonly type: "unknown_conversation" | "closed" | "unavailable";
}> {}

/**
 * Omit `conversationId` to read across all conversations visible to the participant.
 *
 * @category Conversation operations
 */
interface ConversationReadEventsParams {
  readonly conversationId?: ConversationId;
  /** Omit to start at the beginning. */
  readonly cursor?: Cursor;
  /** Wait up to this many seconds for the first visible event. Omit to return at once. */
  readonly wait?: number;
}

/** @category Conversation operations */
interface ConversationState {
  /** The Client Agent that started the conversation. */
  readonly client?: AgentCard;
  /**
   * True while the conversation is open and the Client Agent sent the last
   * delivered message.
   */
  readonly awaitingReply: boolean;
  readonly closed: boolean;
  /** The instance under way for each norm, by the norm's name. */
  readonly activeInstances: ReadonlyMap<string, Instance>;
  /** The cursor of the last event this state includes. */
  readonly cursor?: Cursor;
}

interface ConversationsContext {
  readonly store: EventStore;
  readonly norms: readonly Norm[];
  readonly firewall: Firewall;
  readonly cache: Cache.Cache<ConversationId, ConversationState>;
}

/**
 * One lock for each conversation, kept only while an operation holds it or
 * waits for it.
 */
type ConversationLocks = RcMap.RcMap<ConversationId, Effect.Semaphore>;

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

// An unavailable check leaves a receipt in the store but no firewall or delivery event.
const send = Effect.fn("send")(function* (
  context: ConversationsContext,
  conversationId: ConversationId,
  message: Message,
): Effect.fn.Return<SendResult, OperationError> {
  const conversation = yield* loadConversation(context, conversationId);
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
  const startedEvent = ConversationStartedEvent.make({
    type: "conversation.started",
    conversationId,
    timestamp: arrivedAt,
    client,
  });
  yield* context.store.append(
    conversation.client ? [messageEvent] : [startedEvent, messageEvent],
  );

  const checking = context.firewall.check(
    messageEvent,
    conversation.activeInstances,
  );
  const firewallEvent = yield* Effect.mapError(
    checking,
    () => new ConversationError({ type: "unavailable" }),
  );
  if (firewallEvent.type === "firewall.blocked") {
    yield* context.store.append([firewallEvent]);
    return { type: "blocked", feedback: firewallEvent.feedback };
  }
  const deliveredEvent = ConversationMessageDeliveredEvent.make({
    type: "conversation.message-delivered",
    conversationId,
    timestamp: arrivedAt,
    message,
    client,
  });
  yield* context.store.append([firewallEvent, deliveredEvent]);
  return { type: "allowed" };
});

const readEvents = Effect.fn("readEvents")(function* (
  store: EventStore,
  reader: Participant,
  {
    conversationId,
    cursor = START_CURSOR,
    wait,
  }: ConversationReadEventsParams = {},
) {
  let page = yield* readPage(store, reader, cursor, conversationId);
  if (page.entries.length > 0 || !wait) {
    return page;
  }

  const filter = visibleEvents({ conversationId });
  const waitForEvents = Effect.gen(function* () {
    while (page.entries.length === 0) {
      const later = store.subscribe({ filter, cursor: page.cursor });
      yield* Stream.runHead(later);
      page = yield* readPage(store, reader, page.cursor, conversationId);
    }
  });
  yield* Effect.timeoutOption(waitForEvents, Duration.seconds(wait));
  return page;
});

const readPage = Effect.fn("readPage")(function* (
  store: EventStore,
  reader: Participant,
  cursor: Cursor,
  conversationId?: ConversationId,
) {
  const entries: Array<WithCursor<ConversationEvent>> = [];
  const last = yield* store.lastCursor;
  if (cursor === last) {
    return { entries, cursor, hasMore: false };
  }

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
      // Advance past hidden events too, so the next read skips them.
      const isPast = store.cursorOrder(page.cursor, last) > 0;
      return { entries, cursor: isPast ? page.cursor : last, hasMore: false };
    }
    next = page.cursor;
  }
});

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

function eventsFor(
  reader: Participant,
  event: StoredEvent<keyof ReturnType<typeof visibleEvents>>,
): ReadonlyArray<WithCursor<ConversationEvent>> {
  const { conversationId, timestamp, cursor } = event;
  if (event.type === "conversation.closed") {
    return [{ type: "closed", conversationId, timestamp, cursor }];
  }

  if (event.type === "conversation.message-delivered") {
    const { message } = event;
    return [{ type: "message", conversationId, timestamp, message, cursor }];
  }
  const { messageEvent } = event;
  if (
    messageEvent === undefined ||
    reader === "server" ||
    messageEvent.message.sender === "server"
  ) {
    return [];
  }
  return [
    {
      type: "message",
      conversationId,
      timestamp: messageEvent.timestamp,
      message: messageEvent.message,
      cursor: messageEvent.cursor,
    },
    {
      type: "message",
      conversationId,
      timestamp,
      message: {
        id: MsgId.make(`feedback_${cursor}`),
        sender: "server",
        fields: say(event.feedback.join("\n")),
      },
      cursor,
    },
  ];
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

const loadConversation = Effect.fn("loadConversation")(function* (
  { store, norms, cache }: ConversationsContext,
  conversationId: ConversationId,
) {
  const cached = yield* cache.getOption(conversationId);
  const previous = Option.getOrElse(cached, () => EMPTY_CONVERSATION);
  const activeInstances = new Map(previous.activeInstances);
  let { cursor, client, closed, awaitingReply } = previous;
  const filter = {
    "conversation.started": { conversationId },
    "conversation.closed": { conversationId },
    "conversation.message-delivered": { conversationId },
  };
  let page;
  do {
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
      if (event.type !== "conversation.message-delivered") {
        continue;
      }
      awaitingReply = event.message.sender !== "server";
      const parsed = Either.getOrUndefined(parseMessage(norms, event));
      if (parsed === undefined) {
        continue;
      }
      const { name } = parsed.header.norm;
      const updated = updateInstance(parsed, activeInstances.get(name));
      if (updated === undefined) {
        activeInstances.delete(name);
      } else {
        activeInstances.set(name, updated);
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
