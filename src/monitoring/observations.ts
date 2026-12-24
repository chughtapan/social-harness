/** @file What monitoring observes: each stored message joined with its firewall result. */

import { Effect, Schema } from "effect";
import {
  type AgentCard,
  AgentId,
  type BaseEvent,
  ClientId,
  type ConversationId,
  externalMsgId,
  type Message,
  UserId,
} from "../messages.js";
import { messageTypeRef } from "../norms.js";

/**
 * A message of a conversation with a Client Agent. `timestamp` is when it was
 * stored, in Unix milliseconds.
 */
interface ObservedMessage {
  readonly conversationId: ConversationId;
  readonly timestamp: number;
  readonly message: Message;
  /** The conversation's Client Agent, which sent its first message. */
  readonly client: AgentCard;
  /** Whether this is the conversation's first message. */
  readonly startsConversation: boolean;
}

/**
 * A stored message the firewall allowed.
 *
 * @category Monitoring
 */
interface MonitoringAllowedObservation extends ObservedMessage {
  readonly result: "allowed";
  readonly messageTypes: ReadonlyArray<typeof messageTypeRef.Type>;
}

/**
 * A stored message the firewall blocked.
 *
 * @category Monitoring
 */
interface MonitoringBlockedObservation extends ObservedMessage {
  readonly result: "blocked";
}

/**
 * A stored message with its firewall result.
 *
 * @category Monitoring
 */
export type MonitoringObservation =
  | MonitoringAllowedObservation
  | MonitoringBlockedObservation;

const result = Schema.Literal("allowed", "blocked");

const isObserved = Schema.is(Schema.Union(Schema.Literal("message"), result));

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
    Schema.Struct({ type: result, msgId: externalMsgId }),
  ),
);

const decodeMessageType = Schema.decodeUnknown(messageTypeRef);

/**
 * Builds observations. The function it returns takes each stored event in
 * append order and returns an observation when the event is the firewall
 * result of a message.
 */
export function observations() {
  const clients = new Map<ConversationId, AgentCard>();
  // Each conversation records the check before its next message.
  const pending = new Map<
    ConversationId,
    Pick<ObservedMessage, "timestamp" | "message">
  >();
  return Effect.fnUntraced(function* (
    stored: BaseEvent,
  ): Effect.fn.Return<MonitoringObservation | undefined> {
    if (!isObserved(stored.type)) {
      return undefined;
    }
    const { conversationId, timestamp } = stored;
    const event = yield* decode(stored).pipe(Effect.orDie);
    if (event.type === "message") {
      pending.set(conversationId, { message: event.message, timestamp });
      return undefined;
    }
    const sent = pending.get(conversationId);
    if (sent === undefined || sent.message.id !== event.msgId) {
      return undefined;
    }
    pending.delete(conversationId);
    const known = clients.get(conversationId);
    const client = known ?? sent.message.sender;
    if (client === "server") {
      return undefined;
    }
    clients.set(conversationId, client);
    const observed = {
      ...sent,
      conversationId,
      client,
      startsConversation: known === undefined,
    };
    if (event.type === "blocked") {
      return { ...observed, result: event.type };
    }
    const messageType = yield* decodeMessageType(sent.message.fields).pipe(
      Effect.orDie,
    );
    return { ...observed, result: event.type, messageTypes: [messageType] };
  });
}
