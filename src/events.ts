/** @file Conversation and firewall events in the shared append-only stream, and what each participant sees of them. */
import { Schema } from "effect";
import { ConversationId, Message, type Participant } from "./messages.js";

const BaseEvent = Schema.Struct({
  type: Schema.String,
  conversationId: ConversationId,
  /** Unix milliseconds when the event occurred. */
  timestamp: Schema.NonNegativeInt,
});
/**
 * Shared by every event in the append-only store.
 *
 * @category Conversation events
 */
export type BaseEvent = typeof BaseEvent.Type;

/** The largest number of entries in a page. */
export const PAGE_SIZE = 50;

const DECIMAL_POSITION = /^(?:0|[1-9]\d{0,18})$/u;
/** A canonical position in the append-only stream. */
export const cursorSchema = Schema.String.pipe(
  Schema.pattern(DECIMAL_POSITION),
  Schema.filter((text) => BigInt(text) <= 9_223_372_036_854_775_807n, {
    jsonSchema: { type: "string", pattern: DECIMAL_POSITION.source },
  }),
);

/**
 * The cursor resumes after the last entry, including at the end of the stream.
 *
 * @category Conversation events
 */
export interface Page<T> {
  entries: readonly T[];
  /** Pass to the next read to continue after these entries. */
  cursor: string;
  hasMore: boolean;
}

/**
 * The conversation and position to read from.
 *
 * @category Conversation operations
 */
export interface ReadEventsParams {
  readonly conversationId?: ConversationId;
  /** Omit to start at the beginning. */
  readonly cursor?: string;
}

const ConversationMessageEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("message"),
  message: Message,
});
/**
 * A stored message, including one the firewall blocked.
 *
 * @category Conversation events
 */
export type ConversationMessageEvent = typeof ConversationMessageEvent.Type;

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

const FirewallAllowedResult = Schema.Struct({
  type: Schema.Literal("allowed"),
});
/** @category Firewall rules */
type FirewallAllowedResult = typeof FirewallAllowedResult.Type;

const FirewallBlockedResult = Schema.Struct({
  type: Schema.Literal("blocked"),
  feedback: Schema.Array(Schema.String),
});
/** @category Firewall rules */
type FirewallBlockedResult = typeof FirewallBlockedResult.Type;

/**
 * A completed check either permits delivery or explains what the sender can correct.
 *
 * @category Firewall rules
 */
export type FirewallResult = FirewallAllowedResult | FirewallBlockedResult;

const CheckedMessageEvent = Schema.Struct({
  ...ConversationMessageEvent.fields,
  result: Schema.Union(FirewallAllowedResult, FirewallBlockedResult),
});
/**
 * A stored message with its firewall result.
 *
 * @category Firewall events
 */
export type CheckedMessageEvent = typeof CheckedMessageEvent.Type;

const FeedbackEvent = Schema.Struct({
  ...ConversationMessageEvent.fields,
  type: Schema.Literal("feedback"),
});
/**
 * The reply to a Client Agent’s blocked message. Only the Client Agent can see it.
 *
 * @category Firewall events
 */
export type FeedbackEvent = typeof FeedbackEvent.Type;

const StoredEvent = Schema.Union(
  CheckedMessageEvent,
  FeedbackEvent,
  ConversationStateEvent,
);
const conversationTypes = new Set(["message", "feedback", "state"]);
const decode = Schema.decodeUnknownSync(StoredEvent);

/** What a participant in the conversation sees of a stored event, if anything. */
export function visibleTo(
  reader: Participant,
  stored: BaseEvent,
): ConversationEvent | undefined {
  const event = conversationEvent(stored);
  if (event === undefined || event.type === "state") {
    return event;
  }
  if (event.type === "feedback") {
    return reader === "server" ? undefined : { ...event, type: "message" };
  }
  const { result, ...sent } = event;
  const isOwnBlocked = reader !== "server" && sent.message.sender !== "server";
  return result.type === "allowed" || isOwnBlocked ? sent : undefined;
}

/** Decodes an event of a conversation. The stream also holds other types, such as alerts. */
export function conversationEvent(
  event: BaseEvent,
): typeof StoredEvent.Type | undefined {
  return conversationTypes.has(event.type) ? decode(event) : undefined;
}
