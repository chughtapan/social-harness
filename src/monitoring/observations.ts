/** @file Monitoring observes each message together with its firewall result. */

import { Schema } from "effect";
import type { AgentCard, ConversationId } from "../messages.js";
import {
  type BaseEvent,
  conversationEvent,
  type ConversationMessageEvent,
} from "../events.js";
import { MessageTypeRef } from "../norms/index.js";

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

const decodeMessageType = Schema.decodeUnknownSync(MessageTypeRef);

/** Returns a function that takes the events in append order and builds one observation for each checked message. */
export function observationBuilder() {
  const clients = new Map<ConversationId, AgentCard>();
  return (stored: BaseEvent): MonitoringObservation | undefined => {
    const event = conversationEvent(stored);
    if (event?.type !== "message") {
      return undefined;
    }
    const { result, ...sent } = event;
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
    return result.type === "blocked"
      ? { ...observed, result: result.type }
      : {
          ...observed,
          result: result.type,
          messageTypes: [decodeMessageType(sent.message.fields)],
        };
  };
}
