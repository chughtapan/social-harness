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
  Cursor as StoreCursor,
  type StoredEvent,
  START_CURSOR as storeStart,
  type WithCursor,
} from "../storage.js";

/** Adapters share the event page limit and cursor types. */
export { type Cursor, PAGE_SIZE, type WithCursor } from "../storage.js";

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

// A block exposes two messages at one store cursor. The first ends before feedback.
const isStoredCursor = Schema.is(StoreCursor);
/** An opaque place in the conversation events visible to a participant. */
export const eventCursor = Schema.String.pipe(
  Schema.filter(
    (value): value is Cursor<ConversationEvent> =>
      (value.startsWith("e:") || value.startsWith("m:")) &&
      isStoredCursor(value.slice(2)),
    { jsonSchema: { type: "string" } },
  ),
);
const encodeCursor = Schema.decodeSync(eventCursor);
const decodeStored = Schema.decodeSync(StoreCursor);
/** The beginning of the conversation history for PAP reads. */
export const START_CURSOR = after(storeStart);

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
   * read every conversation. For the same filter, following the returned
   * cursor preserves order without gaps or duplicates. Only visible events
   * advance a supplied cursor. A send cursor includes the outcome of that send.
   */
  readonly readEvents: (
    reader: Participant,
    params?: ConversationReadEventsParams,
  ) => Effect.Effect<
    Page<WithCursor<ConversationEvent>, ConversationEvent>,
    SqlError.SqlError | ParseResult.ParseError
  >;
  /** Either participant can close the conversation. Closing it again has no effect. */
  readonly close: (
    conversationId: ConversationId,
    participant: Participant,
  ) => Effect.Effect<void, OperationError>;
  /** Whether the cursor identifies a visible event in this conversation. */
  readonly hasEvent: (
    reader: Participant,
    conversationId: ConversationId,
    cursor: Cursor<ConversationEvent>,
  ) => Effect.Effect<boolean, SqlError.SqlError | ParseResult.ParseError>;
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
    hasEvent: (reader, conversationId, cursor) =>
      Effect.map(
        eventsAtCursor(store, reader, cursor, conversationId),
        (events) => events.some((event) => event.cursor === cursor),
      ),
    state: (id) => loadConversation(context, id),
  };
  return conversations;
});

/** @category Conversation operations */
type SendResult = (SendAllowedResult | SendBlockedResult) & {
  /** The outcome of this send follows this cursor, including an immediate reply. */
  readonly cursor: Cursor<ConversationEvent>;
};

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
  /** Reads resume strictly after this opaque cursor. Omission starts from now. */
  readonly cursor?: Cursor<ConversationEvent>;
  /** A subscriber may request fewer events than a full page. */
  readonly maxEvents?: number;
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
  readonly cursor?: StoreCursor;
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
  const receipt = yield* context.store.append(
    conversation.client ? [messageEvent] : [startedEvent, messageEvent],
  );

  if (receipt === undefined) {
    return yield* Effect.dieMessage("Missing message receipt");
  }
  const cursor = after(receipt);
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
    return { type: "blocked", feedback: firewallEvent.feedback, cursor };
  }
  const deliveredEvent = ConversationMessageDeliveredEvent.make({
    type: "conversation.message-delivered",
    conversationId,
    timestamp: arrivedAt,
    message,
    client,
  });
  yield* context.store.append([firewallEvent, deliveredEvent]);
  return { type: "allowed", cursor };
});

const readEvents = Effect.fn("readEvents")(function* (
  store: EventStore,
  reader: Participant,
  {
    conversationId,
    cursor,
    wait,
    maxEvents = PAGE_SIZE,
  }: ConversationReadEventsParams = {},
) {
  const through = yield* store.lastCursor;
  const start = cursor ?? after(through);
  const filter = visibleEvents(reader, conversationId);
  const limit = Math.min(maxEvents, PAGE_SIZE);
  let scanned = storedCursor(start);
  const entries: Array<WithCursor<ConversationEvent>> = [];
  if (start.startsWith("m:")) {
    const pair = yield* eventsAtCursor(store, reader, start, conversationId);
    entries.push(...pair.slice(1));
  }
  const collect = Effect.fnUntraced(function* (end: StoreCursor) {
    while (store.cursorOrder(scanned, end) < 0) {
      const page = yield* store.readPage({
        filter,
        cursor: scanned,
        through: end,
      });
      for (const stored of page.entries) {
        entries.push(...eventsFor(reader, stored));
        if (entries.length > limit) {
          return;
        }
      }
      scanned = page.hasMore ? page.cursor : end;
    }
  });
  yield* collect(through);
  if (!entries.length && wait) {
    const waiting = store.subscribe({ filter, cursor: scanned }).pipe(
      Stream.filter((event) => eventsFor(reader, event).length > 0),
      Stream.runHead,
    );
    const result = yield* Effect.timeoutOption(waiting, Duration.seconds(wait));
    if (Option.isSome(result)) {
      yield* collect(yield* store.lastCursor);
    }
  }
  const hasMore = entries.length > limit;
  const visible = entries.slice(0, limit);
  return { entries: visible, cursor: visible.at(-1)?.cursor ?? start, hasMore };
});

function eventsAtCursor(
  store: EventStore,
  reader: Participant,
  cursor: Cursor<ConversationEvent>,
  conversationId?: ConversationId,
) {
  const filter = visibleEvents(reader, conversationId);
  const lookup = store.readEvent({
    filter,
    cursor: storedCursor(cursor),
  });
  return Effect.map(lookup, (event) =>
    event === undefined ? [] : eventsFor(reader, event),
  );
}

function visibleEvents(reader: Participant, conversationId?: ConversationId) {
  const fields = {
    conversationId,
    client: reader === "server" ? undefined : reader,
  };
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
  const { conversationId, timestamp } = event;
  const cursor = after(event.cursor);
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
      cursor: encodeCursor(`m:${event.cursor}`),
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

function storedCursor(cursor: Cursor<ConversationEvent>) {
  return decodeStored(cursor.slice(2));
}
function after(cursor: StoreCursor) {
  return encodeCursor(`e:${cursor}`);
}
