/** @file Monitoring observes each message together with its firewall result. */

import { Schema } from "effect";
import type { AgentCard, ConversationId } from "../messages.js";
import {
  type BaseEvent,
  checkedMessage,
  type ConversationMessageEvent,
  type Stored,
} from "../events.js";
import { MessageTypeRef, type Norm } from "../norms/index.js";

const decodeMessageType = Schema.decodeUnknownSync(MessageTypeRef);

/**
 * A stored message with its firewall result.
 *
 * @category Observations
 */
export type MonitoringObservation =
  | MonitoringAllowedObservation
  | MonitoringBlockedObservation;

/**
 * Returns a function that takes the events in append order and builds one
 * observation for each checked message. The firewall allows a starting message
 * only without an active instance and any other only with one, so the effect
 * of an allowed message's type says what it did to its instance. A type its
 * norm does not publish does nothing.
 */
export function observationBuilder(norms: readonly Norm[]) {
  const context: ObservationContext = {
    norms: new Map(norms.map((norm) => [norm.name, norm])),
    observed: new Set(),
  };
  return (stored: Stored<BaseEvent>) => observationOf(context, stored);
}

/** What `observationBuilder` keeps between events. */
interface ObservationContext {
  /** The published norms, by name. */
  readonly norms: ReadonlyMap<string, Norm>;
  /** The conversations observed so far. */
  readonly observed: Set<ConversationId>;
}

function observationOf(
  { norms, observed: conversations }: ObservationContext,
  stored: Stored<BaseEvent>,
): MonitoringObservation | undefined {
  const checked = checkedMessage(stored);
  if (!checked) {
    return undefined;
  }
  const sent = checked.sent.event;
  const { conversationId, message } = sent;

  const startsConversation = !conversations.has(conversationId);
  conversations.add(conversationId);
  const observed: ObservedMessage = { ...sent, startsConversation };
  if (checked.type === "blocked") {
    return { ...observed, result: checked.type };
  }

  const messageType = decodeMessageType(message.fields);
  const norm = norms.get(messageType.norm);
  const named = norm?.messageTypes.find(
    ({ name }) => name === messageType.type,
  );
  const effect = named?.effect;
  return {
    ...observed,
    result: checked.type,
    messageTypes: [messageType],
    startsInstance: effect?.startInstance === true,
    endsInstance: effect?.endInstance === true,
  };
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
  /** Whether the message started an instance of its norm. */
  readonly startsInstance: boolean;
  /** Whether the message ended an instance of its norm. */
  readonly endsInstance: boolean;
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
