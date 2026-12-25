/** @file Conversation and firewall events in the shared append-only stream, and what each participant sees of them. */
import { Effect, Schema } from "effect";
import {
  ConversationId,
  Message,
  MsgId,
  type Participant,
} from "./messages.js";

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

const decodeMessageOrDecision = Schema.decodeUnknown(
  Schema.Union(
    ConversationMessageEvent,
    FirewallAllowedEvent,
    FirewallBlockedEvent,
  ),
);

const isStateEvent = Schema.is(ConversationStateEvent);

/** A closure ends the conversation for both participants. */
export function isClosure(event: BaseEvent): event is ConversationStateEvent {
  return event.type === "state" && isStateEvent(event);
}

/** Project completed checks and closures for a participant in these conversations. */
export function visibleTo(reader: Participant) {
  const pairWithDecision = decisionPairer();
  return Effect.fnUntraced(function* (event: BaseEvent, position: string) {
    if (isClosure(event)) {
      const { conversationId, timestamp } = event;
      const closure = {
        type: "state",
        closed: true,
        conversationId,
        timestamp,
        cursor: position,
      } as const;
      return [closure] as const;
    }

    const pair = yield* pairWithDecision(event, position);
    if (pair === undefined) {
      return [];
    }
    const { sent, decision } = pair;
    if (decision.type === "allowed") {
      const delivered = { ...sent, cursor: position };
      return [delivered];
    }

    // Only the client that sent a blocked message sees it, with its feedback.
    if (reader === "server" || sent.message.sender === "server") {
      return [];
    }
    const blocked = { ...sent, cursor: pair.position };
    const reply = replyWithFeedback(decision, position);
    return [blocked, reply];
  });
}

/** A stored message whose decision has not been read yet. */
interface PendingMessage {
  readonly sent: ConversationMessageEvent;
  readonly position: string;
}

/**
 * Returns a function that takes events in append order. Given a decision, it
 * returns the decision with its message, and otherwise nothing. It remembers
 * the message in between, because a page can end between the two. A
 * conversation's next message always follows the decision.
 */
export function decisionPairer() {
  const pending = new Map<ConversationId, PendingMessage>();
  return Effect.fnUntraced(function* (
    stored: BaseEvent,
    position: string = "",
  ) {
    if (
      stored.type !== "message" &&
      stored.type !== "allowed" &&
      stored.type !== "blocked"
    ) {
      return undefined;
    }
    const event = yield* Effect.orDie(decodeMessageOrDecision(stored));
    const { conversationId } = event;
    if (event.type === "message") {
      pending.set(conversationId, { sent: event, position });
      return undefined;
    }
    const pendingMessage = pending.get(conversationId);
    if (pendingMessage?.sent.message.id !== event.msgId) {
      return undefined;
    }
    pending.delete(conversationId);
    return { ...pendingMessage, decision: event };
  });
}

/** The `say` that answers a client's blocked message. The store holds only the feedback, so each read builds it. */
function replyWithFeedback(
  decision: FirewallBlockedEvent,
  position: string,
): ConversationMessageEvent & { readonly cursor: string } {
  const text = decision.feedback.join("\n");
  return {
    cursor: position,
    type: "message",
    conversationId: decision.conversationId,
    timestamp: decision.timestamp,
    message: {
      id: MsgId.make(`feedback_${position}`),
      sender: "server",
      fields: { norm: "message", type: "say", text },
    },
  };
}
