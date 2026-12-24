/** @file Monitoring observes each message together with its firewall result. */

import { Schema } from "effect";
import type { AgentCard, ConversationId } from "../messages.js";
import {
  type BaseEvent,
  conversationEvent,
  type ConversationMessageEvent,
} from "../events.js";
import { MessageTypeRef, type Norm } from "../norms/index.js";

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
 * A stored message with its firewall result.
 *
 * @category Observations
 */
export type MonitoringObservation =
  | MonitoringAllowedObservation
  | MonitoringBlockedObservation;

/** What `observationBuilder` keeps between events. */
interface ObservationContext {
  /** The published norms, by name. */
  readonly norms: ReadonlyMap<string, Norm>;
  /** The Client Agent of each conversation observed so far. */
  readonly clients: Map<ConversationId, AgentCard>;
}

const decodeMessageType = Schema.decodeUnknownSync(MessageTypeRef);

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
    clients: new Map(),
  };
  return (stored: BaseEvent) => observationOf(context, stored);
}

function observationOf(
  { norms, clients }: ObservationContext,
  stored: BaseEvent,
): MonitoringObservation | undefined {
  const event = conversationEvent(stored);
  if (event?.type !== "message") {
    return undefined;
  }
  const { result, ...sent } = event;
  const { conversationId, message } = sent;

  const knownClient = clients.get(conversationId);
  const client = knownClient ?? message.sender;
  if (client === "server") {
    return undefined;
  }
  clients.set(conversationId, client);

  const startsConversation = knownClient === undefined;
  const observed: ObservedMessage = { ...sent, client, startsConversation };
  if (result.type === "blocked") {
    return { ...observed, result: result.type };
  }

  const messageType = decodeMessageType(message.fields);
  const effect = publishedEffect(norms, messageType);
  return {
    ...observed,
    result: result.type,
    messageTypes: [messageType],
    startsInstance: effect?.startInstance === true,
    endsInstance: effect?.endInstance === true,
  };
}

/** The effect of a message type, if its norm publishes the type. */
function publishedEffect(
  norms: ReadonlyMap<string, Norm>,
  { norm, type }: MessageTypeRef,
) {
  const messageTypes = norms.get(norm)?.messageTypes ?? {};
  if (!Object.hasOwn(messageTypes, type)) {
    return undefined;
  }
  return messageTypes[type]?.effect;
}
