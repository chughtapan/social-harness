/** @file Monitoring observes each message together with its firewall result. */

import { Effect, Schema } from "effect";
import type { AgentCard, ConversationId } from "../messages.js";
import {
  type BaseEvent,
  type ConversationMessageEvent,
  decisionPairer,
} from "../events.js";
import { MessageTypeRef } from "../norms.js";

/**
 * A submitted message of a conversation with a Client Agent.
 *
 * @category Observations
 */
interface ObservedMessage extends ConversationMessageEvent {
  /** The conversation's Client Agent, which sent its first message. */
  readonly client: AgentCard;
  /** Whether this is the conversation's first message. */
  readonly startsConversation: boolean;
}

/**
 * A stored message the firewall allowed.
 *
 * @category Observations
 */
interface MonitoringAllowedObservation extends ObservedMessage {
  readonly result: "allowed";
  /** The message type the sender named, alone in the list. */
  readonly messageTypes: readonly MessageTypeRef[];
}

/**
 * A stored message the firewall blocked.
 *
 * @category Observations
 */
interface MonitoringBlockedObservation extends ObservedMessage {
  readonly result: "blocked";
}

/**
 * A stored message with its firewall result.
 *
 * @category Observations
 */
export type MonitoringObservation =
  | MonitoringAllowedObservation
  | MonitoringBlockedObservation;

const decodeMessageType = Schema.decodeUnknown(MessageTypeRef);

/** Returns a function that takes the events in append order and builds one observation for each checked message. */
export function observationBuilder() {
  const clients = new Map<ConversationId, AgentCard>();
  const next = decisionPairer();
  return Effect.fnUntraced(function* (
    stored: BaseEvent,
  ): Effect.fn.Return<MonitoringObservation | undefined> {
    const pair = yield* next(stored);
    if (!pair) {
      return undefined;
    }
    const { sent, decision } = pair;
    const known = clients.get(sent.conversationId);
    const client = known ?? sent.message.sender;
    if (client === "server") {
      return undefined;
    }
    clients.set(sent.conversationId, client);
    const observed = {
      ...sent,
      client,
      startsConversation: known === undefined,
    };
    if (decision.type === "blocked") {
      return { ...observed, result: decision.type };
    }
    const messageType = yield* decodeMessageType(sent.message.fields).pipe(
      Effect.orDie,
    );
    return { ...observed, result: decision.type, messageTypes: [messageType] };
  });
}
