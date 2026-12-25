/**
 * @file Conversation and firewall events in the shared append-only stream, and
 * what each participant sees of them. Start at {@link BaseEvent}, which every
 * event extends; {@link visibleTo} decides what a participant sees.
 */
import { Schema } from "effect";
import {
  AgentCard,
  ConversationId,
  Message,
  MsgId,
  type Participant,
} from "./messages.js";
import { say } from "./norms/index.js";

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

const FirewallAllowedEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("allowed"),
  msgId: MsgId,
});
/** @category Firewall events */
type FirewallAllowedEvent = typeof FirewallAllowedEvent.Type;

const FirewallBlockedEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("blocked"),
  msgId: MsgId,
  feedback: Schema.Array(Schema.String),
});
/** @category Firewall events */
type FirewallBlockedEvent = typeof FirewallBlockedEvent.Type;

/**
 * The result of checking the message identified by `msgId`.
 *
 * @category Firewall events
 */
export type FirewallEvent = FirewallAllowedEvent | FirewallBlockedEvent;

/**
 * An event with the cursor that resumes after it.
 *
 * @category Conversation events
 */
export type WithCursor<T> = T & { readonly cursor: string };

/**
 * An event as the store holds it, with the Client Agent of its conversation.
 * A participant never sees this field.
 *
 * @category Event store
 */
export type Stored<T> = T & { readonly client: AgentCard };

/** The fields the store holds with every event, beside the event's own. */
const stored = { client: AgentCard };

/** A closure ends the conversation for both participants. */
export const isClosure = Schema.is(ConversationStateEvent);

/** The message that a firewall event names, as the store returns it with that event. */
const Sent = Schema.Struct({
  cursor: Schema.String,
  event: Schema.Struct({ ...ConversationMessageEvent.fields, ...stored }),
});
const CheckedMessage = Schema.Union(
  Schema.Struct({ ...FirewallAllowedEvent.fields, ...stored, sent: Sent }),
  Schema.Struct({ ...FirewallBlockedEvent.fields, ...stored, sent: Sent }),
);
const decodeCheckedMessage = Schema.decodeUnknownSync(CheckedMessage);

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

/** What a participant in the conversation sees of a stored event, at the event's cursor. */
export function visibleTo(
  reader: Participant,
  event: WithCursor<Stored<BaseEvent>>,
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
    return [visibleMessage(sent.event, position)];
  }

  // Only the client that sent a blocked message sees it, with its feedback.
  if (reader === "server" || sent.event.message.sender === "server") {
    return [];
  }
  const blocked = visibleMessage(sent.event, sent.cursor);
  const reply = replyWithFeedback(checked, position);
  return [blocked, reply];
}

/** A stored message as a participant sees it, at a cursor. */
function visibleMessage(
  { conversationId, timestamp, message }: ConversationMessageEvent,
  cursor: string,
): WithCursor<ConversationMessageEvent> {
  return { type: "message", conversationId, timestamp, message, cursor };
}

/** Decodes a firewall event read from the store, with its message. Any other event gives nothing. */
export function checkedMessage(event: Stored<BaseEvent>) {
  if (event.type !== "allowed" && event.type !== "blocked") {
    return undefined;
  }
  return decodeCheckedMessage(event);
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
