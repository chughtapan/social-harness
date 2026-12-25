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
} from "effect";
import { isDeepStrictEqual } from "node:util";
import type { AgentCard } from "./identity.js";
import {
  BaseEvent,
  ConversationMessageEvent,
  type EventStore,
  type Page,
  PAGE_SIZE,
  type WithCursor,
} from "./database.js";
import {
  checkedMessage,
  firewall,
  type FirewallBlockedEvent,
  type FirewallEvent,
  type FirewallResult,
  type FirewallRule,
} from "./firewall.js";
import {
  type ConversationId,
  type Message,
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

/** The parts of the read contract: a cursor, a page of entries and its size. */
export { cursorSchema, PAGE_SIZE, type WithCursor } from "./database.js";

/**
 * The longest a read may wait for something new. Clients and proxies commonly
 * give up on a request after about a minute, so this stays below that.
 */
export const MAXIMUM_WAIT_SECONDS = 50;

const EMPTY_CONVERSATION: Conversation = {
  awaitingReply: false,
  closed: false,
  active: new Map(),
};

const ConversationStateEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("state"),
  closed: Schema.Literal(true),
});
/** @category Conversation events */
type ConversationStateEvent = typeof ConversationStateEvent.Type;

/** The schema of events visible to an agent. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- MCP tools and subscriptions use the same event schema.
export const ConversationEvent = Schema.Union(
  ConversationMessageEvent,
  ConversationStateEvent,
);
/**
 * A message in a conversation or its closure.
 *
 * @category Conversation events
 */
export type ConversationEvent = typeof ConversationEvent.Type;

/** A closure ends the conversation for both participants. */
const isClosure = Schema.is(ConversationStateEvent);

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
    limit?: number,
  ) => Effect.Effect<
    Page<WithCursor<ConversationEvent>>,
    SqlError.SqlError | ParseResult.ParseError
  >;
  readonly close: (
    conversationId: ConversationId,
    participant: Participant,
  ) => Effect.Effect<void, OperationError>;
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
export const createConversations = Effect.fn("createConversations")(function* (
  store: EventStore,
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
    norms: published,
    serverFirewall: firewall(rules),
    cache,
    locks,
  };
  return {
    send: (conversationId, message) => send(context, conversationId, message),
    close: (conversationId, participant) =>
      closeConversation(context, conversationId, participant),
    readEvents: (reader, params, limit) =>
      waitForEvents(context, reader, params, limit),
    latest: store.lastCursor,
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
  readonly cursor?: string;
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
}

/** What one server's conversation operations share. */
interface ConversationsContext {
  readonly store: EventStore;
  readonly norms: readonly Norm[];
  readonly serverFirewall: FirewallRule;
  /** Each conversation as of the last load. */
  readonly cache: Cache.Cache<ConversationId, Conversation>;
  /** The locks of the sends and closures in progress. */
  readonly locks: ConversationLocks;
}

/** One lock for each conversation, kept only while an operation holds it or waits for it. */
type ConversationLocks = RcMap.RcMap<ConversationId, Effect.Semaphore>;

interface Conversation extends ConversationState {
  readonly active: ReadonlyMap<string, Instance>;
  readonly cursor?: string;
}

/**
 * Checks the message and stores it with its result, allowed or blocked. The
 * result holds for the conversation as it is when both are stored. The next
 * load applies the message to its norm instance.
 */
function send(
  context: ConversationsContext,
  id: ConversationId,
  message: Message,
) {
  const checkThenStore = Effect.gen(function* () {
    const decision = yield* decideMessage(context, id, message);
    yield* context.store.append(decision.events);
    return decision.result;
  });
  return inTurn(context.locks, id, checkThenStore);
}

/** Runs the operation while no other runs on the conversation. Sends and closures on one conversation run one at a time. */
function inTurn<A, E, R>(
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

/** Decides whether a message is allowed, given its conversation as stored. A message that does not parse is blocked without asking the firewall. Returns the result and the two events that record it. */
const decideMessage = Effect.fn("decideMessage")(function* (
  context: ConversationsContext,
  conversationId: ConversationId,
  message: Message,
): Effect.fn.Return<Decision, OperationError> {
  const conversation = yield* loadConversation(context, conversationId);
  // The first sender under an ID starts the conversation.
  const client = conversation.client ?? message.sender;
  if (client === "server" || !isParticipant(message.sender, client)) {
    return yield* new ConversationError({ type: "unknown_conversation" });
  }
  if (conversation.closed) {
    return yield* new ConversationError({ type: "closed" });
  }

  const sentAt = yield* Clock.currentTimeMillis;
  const sent: ConversationMessageEvent = {
    type: "message",
    conversationId,
    timestamp: sentAt,
    message,
  };

  const result = yield* Either.match(parseMessage(context.norms, message), {
    onLeft: (feedback) => Effect.succeed(blocked(feedback)),
    onRight: (parsed) => {
      const firewallContext = {
        client,
        message: parsed,
        instance: conversation.active.get(parsed.header.norm.name),
        activeInstances: [...conversation.active.values()],
      };
      const checking = context.serverFirewall.check(sent, firewallContext);
      return Effect.mapError(checking, unavailable);
    },
  });

  const decidedAt = yield* Clock.currentTimeMillis;
  const firewallEvent: FirewallEvent = {
    ...result,
    conversationId,
    timestamp: decidedAt,
    msgId: message.id,
  };
  return { result, events: [sent, firewallEvent] };
});

/** A completed check: the result, and the two events that record the message and the result. */
interface Decision {
  readonly result: FirewallResult;
  readonly events: readonly [ConversationMessageEvent, FirewallEvent];
}

function blocked(feedback: string): FirewallResult {
  return { type: "blocked", feedback: [feedback] };
}

function unavailable() {
  return new ConversationError({ type: "unavailable" });
}

/** Each read continues from the last one's cursor, so it does not start over at events hidden from the participant. */
const waitForEvents = Effect.fn("waitForEvents")(function* (
  context: ConversationsContext,
  reader: Participant,
  { conversationId, cursor, wait }: ConversationReadEventsParams = {},
  limit: number = PAGE_SIZE,
) {
  const readAfter = (position?: string) =>
    readEvents(context, reader, { conversationId, cursor: position }, limit);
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
  context: ConversationsContext,
  reader: Participant,
  { conversationId, cursor = "0" }: ConversationReadEventsParams,
  limit: number,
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
  let after = cursor;
  for (;;) {
    const page = yield* store.readPage({ conversationId, client, after });
    for (const stored of page.entries) {
      const events = visibleTo(reader, stored);
      // A page can end between a client's blocked message and the reply.
      const unread = events.filter((event) => event.cursor !== cursor);
      entries.push(...unread);
      if (entries.length > limit) {
        const full = entries.slice(0, limit);
        const lastCursor = full.at(-1)?.cursor ?? cursor;
        return { entries: full, cursor: lastCursor, hasMore: true };
      }
    }
    if (!page.hasMore) {
      // The reader has passed every event up to `last`, including the ones it cannot see.
      return { entries, cursor: laterOf(page.cursor, last), hasMore: false };
    }
    after = page.cursor;
  }
});

/** The later of two cursors. Cursors compare as numbers. */
function laterOf(one: string, other: string) {
  return BigInt(one) > BigInt(other) ? one : other;
}

/** What a participant in the conversation sees of an event, at the event's cursor. */
function visibleTo(
  reader: Participant,
  event: WithCursor<BaseEvent>,
): ReadonlyArray<WithCursor<ConversationEvent>> {
  const position = event.cursor;
  if (isClosure(event)) {
    const { conversationId, timestamp } = event;
    const closure = {
      type: "state",
      closed: true,
      conversationId,
      timestamp,
      cursor: position,
    } as const;
    return [closure];
  }

  const checked = checkedMessage(event);
  if (checked === undefined) {
    return [];
  }
  const { sent } = checked;
  if (checked.type === "allowed") {
    const delivered = { ...sent.event, cursor: position };
    return [delivered];
  }

  // Only the client that sent a blocked message sees it, with its feedback.
  if (reader === "server" || sent.event.message.sender === "server") {
    return [];
  }
  const blocked = { ...sent.event, cursor: sent.cursor };
  const reply = replyWithFeedback(checked, position);
  return [blocked, reply];
}

/** The `say` that answers a client's blocked message. The store holds only the feedback, so each read builds it. */
function replyWithFeedback(
  decision: FirewallBlockedEvent,
  position: string,
): WithCursor<ConversationMessageEvent> {
  const text = decision.feedback.join("\n");
  return {
    cursor: position,
    type: "message",
    conversationId: decision.conversationId,
    timestamp: decision.timestamp,
    message: {
      id: MsgId.make(`feedback_${position}`),
      sender: "server",
      fields: say(text),
    },
  };
}

const closeConversation = Effect.fn("close")(function* (
  context: ConversationsContext,
  conversationId: ConversationId,
  participant: Participant,
) {
  const closing = Effect.gen(function* () {
    const conversation = yield* loadConversation(context, conversationId);
    const { client, closed } = conversation;
    if (client === undefined || !isParticipant(participant, client)) {
      return yield* new ConversationError({ type: "unknown_conversation" });
    }
    if (closed) {
      return;
    }
    const closedAt = yield* Clock.currentTimeMillis;
    const closure: ConversationEvent = {
      type: "state",
      closed: true,
      conversationId,
      timestamp: closedAt,
    };
    yield* context.store.append([closure]);
  });
  yield* inTurn(context.locks, conversationId, closing);
});

function isParticipant(participant: Participant, client: AgentCard) {
  return participant === "server" || isDeepStrictEqual(client, participant);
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
    page = yield* store.readPage({ conversationId, after: cursor });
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

/** Updates the norm instance of an allowed message. Skips a message that no longer parses. */
function applyMessage(
  norms: readonly Norm[],
  active: Map<string, Instance>,
  message: Message,
  timestamp: number,
) {
  const parsed = Either.getOrUndefined(parseMessage(norms, message));
  if (parsed === undefined) {
    return;
  }
  const { name } = parsed.header.norm;
  const updated = updateInstance(parsed, timestamp, active.get(name));
  if (updated === undefined) {
    active.delete(name);
  } else {
    active.set(name, updated);
  }
}
