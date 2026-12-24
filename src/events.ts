/** @file Conversation and firewall events in the shared append-only stream. */
import { Effect, Schema } from "effect";
import {
  AgentCard,
  type ConversationId,
  externalConversationId,
  externalMsgId,
  type Message,
  type MsgId,
  type Participant,
} from "./messages.js";

/**
 * Shared by every event in the append-only store.
 *
 * @category Conversation events
 */
export interface BaseEvent {
  readonly type: string;
  readonly conversationId: ConversationId;
  /** Unix milliseconds when the event occurred. */
  readonly timestamp: number;
}

/** The largest number of entries in a page. */
export const PAGE_SIZE = 50;

const decimalPosition = /^(?:0|[1-9]\d{0,18})$/u;
/** A canonical position in the append-only stream. */
export const cursorSchema = Schema.String.pipe(
  Schema.pattern(decimalPosition),
  Schema.filter((text) => BigInt(text) <= 9_223_372_036_854_775_807n, {
    jsonSchema: { type: "string", pattern: decimalPosition.source },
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

/**
 * A submission, including one the firewall blocked.
 *
 * @category Conversation events
 */
export interface ConversationMessageEvent extends BaseEvent {
  readonly type: "message";
  readonly message: Message;
}

/** @category Conversation events */
interface ConversationStateEvent extends BaseEvent {
  readonly type: "state";
  readonly closed: true;
}

/**
 * A message in a conversation or its closure.
 *
 * @category Conversation events
 */
export type ConversationEvent =
  | ConversationMessageEvent
  | ConversationStateEvent;

/** @category Firewall events */
interface FirewallAllowedEvent extends BaseEvent {
  readonly type: "allowed";
  readonly msgId: MsgId;
}

/** @category Firewall events */
interface FirewallBlockedEvent extends BaseEvent {
  readonly type: "blocked";
  readonly msgId: MsgId;
  readonly feedback: readonly string[];
}

/**
 * The result of checking the message identified by `msgId`.
 *
 * @category Firewall events
 */
export type FirewallEvent = FirewallAllowedEvent | FirewallBlockedEvent;

/** Message and participant schemas used to decode stored events and adapter payloads. */
export const messageFields = {
  id: externalMsgId,
  sender: Schema.Union(Schema.Literal("server"), AgentCard),
  fields: Schema.Record({ key: Schema.String, value: Schema.Unknown }),
} as const;

const submission = {
  type: Schema.Literal("message"),
  message: Schema.Struct(messageFields),
};

const common = {
  conversationId: externalConversationId,
  timestamp: Schema.NonNegativeInt,
};

/** The schema of events visible to an agent. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- MCP tools and subscriptions use the same event schema.
export const conversationEvent = Schema.Union(
  Schema.Struct({ ...common, ...submission }),
  Schema.Struct({
    ...common,
    type: Schema.Literal("state"),
    closed: Schema.Literal(true),
  }),
);

const decode = Schema.decodeUnknown(
  Schema.Union(
    Schema.Struct(submission),
    Schema.Struct({ type: Schema.Literal("allowed"), msgId: externalMsgId }),
    Schema.Struct({
      type: Schema.Literal("blocked"),
      msgId: externalMsgId,
      feedback: Schema.Array(Schema.String),
    }),
  ),
);

/** A closure ends the conversation for both participants. */
export function isClosure(event: BaseEvent): event is ConversationStateEvent {
  return event.type === "state" && "closed" in event && event.closed === true;
}

/** Project completed checks and closures for a participant in these conversations. */
export function visibleTo(reader: Participant) {
  const next = checkedMessages();
  return Effect.fnUntraced(function* (event: BaseEvent, position: string) {
    if (isClosure(event)) {
      const { conversationId, timestamp } = event;
      return [
        {
          type: "state",
          closed: true,
          conversationId,
          timestamp,
          cursor: position,
        },
      ] as const;
    }
    const pair = yield* next(event, position);
    if (pair === undefined) {
      return [];
    }
    const { sent, check } = pair;
    if (check.type === "allowed") {
      return [{ ...sent, cursor: position }];
    }
    if (reader === "server" || sent.message.sender === "server") {
      return [];
    }
    return [{ ...sent, cursor: pair.position }, feedbackFor(check, position)];
  });
}

/**
 * Each reader joins messages to their checks in append order. A page can end
 * between the two. A conversation's next message always follows the check.
 */
export function checkedMessages() {
  const pending = new Map<
    ConversationId,
    { sent: ConversationMessageEvent; position: string }
  >();
  return Effect.fnUntraced(function* (stored: BaseEvent, position?: string) {
    if (
      stored.type !== "message" &&
      stored.type !== "allowed" &&
      stored.type !== "blocked"
    ) {
      return undefined;
    }
    const payload = yield* decode(stored).pipe(Effect.orDie);
    const { conversationId, timestamp } = stored;
    if (payload.type === "message") {
      pending.set(conversationId, {
        sent: { ...payload, conversationId, timestamp },
        position: position ?? "",
      });
      return undefined;
    }
    const submission = pending.get(conversationId);
    if (
      submission === undefined ||
      submission.sent.message.id !== payload.msgId
    ) {
      return undefined;
    }
    pending.delete(conversationId);
    const check: FirewallEvent = { ...payload, conversationId, timestamp };
    return { ...submission, check };
  });
}

function feedbackFor(
  check: FirewallBlockedEvent,
  position: string,
): ConversationMessageEvent & { readonly cursor: string } {
  return {
    cursor: position,
    type: "message",
    conversationId: check.conversationId,
    timestamp: check.timestamp,
    message: {
      id: externalMsgId.make(`feedback_${position}`),
      sender: "server",
      fields: {
        norm: "message",
        type: "say",
        text: check.feedback.join("\n"),
      },
    },
  };
}
