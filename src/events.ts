/** @file Conversation and firewall events in the shared append-only stream. */
import { Effect, Schema } from "effect";
import {
  AgentId,
  ClientId,
  type ConversationId,
  externalMsgId,
  type Message,
  type MsgId,
  UserId,
} from "./messages.js";

/** Shared by every event in the append-only store. */
export interface BaseEvent {
  readonly type: string;
  readonly conversationId: ConversationId;
  /** Unix milliseconds when the event occurred. */
  readonly timestamp: number;
}

/** The largest number of entries in a page. */
export const PAGE_SIZE = 50;

/** The cursor resumes after the last entry, including at the end of the stream. */
export interface Page<T> {
  entries: readonly T[];
  /** Pass to the next read to continue after these entries. */
  cursor: string;
  hasMore: boolean;
}

/** The conversation and position to read from. */
export interface ReadEventsParams {
  readonly conversationId?: ConversationId;
  /** Omit to start at the beginning. */
  readonly cursor?: string;
}

/** A submission, including one the firewall blocked. */
export interface ConversationMessageEvent extends BaseEvent {
  readonly type: "message";
  readonly message: Message;
}

interface FirewallAllowedEvent extends BaseEvent {
  readonly type: "allowed";
  readonly msgId: MsgId;
}

interface FirewallBlockedEvent extends BaseEvent {
  readonly type: "blocked";
  readonly msgId: MsgId;
  readonly feedback: readonly string[];
}

/** The result of checking the message identified by `msgId`. */
export type FirewallEvent = FirewallAllowedEvent | FirewallBlockedEvent;

const decode = Schema.decodeUnknown(
  Schema.Union(
    Schema.Struct({
      type: Schema.Literal("message"),
      message: Schema.Struct({
        id: externalMsgId,
        sender: Schema.Union(
          Schema.Literal("server"),
          Schema.Struct({
            clientId: ClientId,
            userId: UserId,
            agentId: AgentId,
          }),
        ),
        fields: Schema.Record({ key: Schema.String, value: Schema.Unknown }),
      }),
    }),
    Schema.Struct({ type: Schema.Literal("allowed"), msgId: externalMsgId }),
    Schema.Struct({
      type: Schema.Literal("blocked"),
      msgId: externalMsgId,
      feedback: Schema.Array(Schema.String),
    }),
  ),
);

/**
 * Each reader joins messages to their checks in append order. A page can end
 * between the two. A conversation's next message always follows the check.
 */
export function checkedMessages() {
  const pending = new Map<ConversationId, ConversationMessageEvent>();
  return Effect.fnUntraced(function* (stored: BaseEvent) {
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
      pending.set(conversationId, { ...payload, conversationId, timestamp });
      return undefined;
    }
    const sent = pending.get(conversationId);
    if (sent === undefined || sent.message.id !== payload.msgId) {
      return undefined;
    }
    pending.delete(conversationId);
    const check: FirewallEvent = { ...payload, conversationId, timestamp };
    return { sent, check };
  });
}
