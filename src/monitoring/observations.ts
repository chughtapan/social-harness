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
  type MsgId,
  UserId,
} from "../messages.js";

/**
 * A stored message with its firewall result. `timestamp` is when it was
 * stored, in Unix milliseconds.
 *
 * @category Monitoring
 */
export interface MonitoringObservation {
  readonly conversationId: ConversationId;
  readonly timestamp: number;
  readonly message: Message;
  /** The conversation's Client Agent, which sent its first message. */
  readonly client: AgentCard;
  readonly result: "allowed" | "blocked";
  /** Whether this is the conversation's first message. */
  readonly startsConversation: boolean;
}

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

/**
 * Builds observations. The function it returns takes each stored event in
 * append order and returns an observation when the event is the firewall
 * result of a message.
 */
export function observations() {
  const clients = new Map<ConversationId, AgentCard>();
  const unchecked = new Map<
    MsgId,
    Pick<MonitoringObservation, "message" | "client" | "startsConversation">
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
      const { message } = event;
      const known = clients.get(conversationId);
      const client = known ?? message.sender;
      if (client !== "server") {
        clients.set(conversationId, client);
        unchecked.set(message.id, {
          message,
          client,
          startsConversation: known === undefined,
        });
      }
      return undefined;
    }
    const sent = unchecked.get(event.msgId);
    unchecked.delete(event.msgId);
    return sent && { ...sent, conversationId, timestamp, result: event.type };
  });
}
