/** @file Monitoring observes each message together with its firewall result. */

import { Schema } from "effect";
import type { AgentCard, ConversationId } from "../messages.js";
import {
  type BaseEvent,
  checkedMessage,
  type ConversationMessageEvent,
} from "../events.js";
import { messageTypeOf, MessageTypeRef, type Norm } from "../norms/index.js";
import { isSay } from "./type-inference.js";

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
  /** The norms whose types monitoring infers, by name. Empty when it infers none. */
  readonly inferredNorms: ReadonlyMap<string, Norm>;
  /** The Client Agent of each conversation observed so far. */
  readonly clients: Map<ConversationId, AgentCard>;
}

const decodeMessageType = Schema.decodeUnknownSync(MessageTypeRef);
const decodeInferredType = Schema.decodeUnknownSync(
  Schema.Struct({ messageType: MessageTypeRef }),
);

/**
 * Returns a function that takes the events in append order and builds one
 * observation for each checked message. The firewall allows a starting message
 * only without an active instance and any other only with one, so the effect
 * of an allowed message's type says what it did to its instance. A type its
 * norm does not publish does nothing.
 */
export function observationBuilder(
  norms: readonly Norm[],
  inferredNorms: readonly Norm[] = [],
) {
  const context: ObservationContext = {
    norms: normsByName(norms),
    inferredNorms: normsByName(inferredNorms),
    clients: new Map(),
  };
  return (stored: BaseEvent) => observationOf(context, stored);
}

function normsByName(norms: readonly Norm[]): ReadonlyMap<string, Norm> {
  return new Map(norms.map((norm) => [norm.name, norm]));
}

function observationOf(
  { norms, inferredNorms, clients }: ObservationContext,
  stored: BaseEvent,
): MonitoringObservation | undefined {
  const isInferred = stored.type === "inferred-type";
  if (isInferred && inferredNorms.size === 0) {
    return undefined;
  }
  // An inferred type is one more observation of the allowed message it names.
  const checked = checkedMessage(
    isInferred ? { ...stored, type: "allowed" } : stored,
  );
  if (!checked) {
    return undefined;
  }
  const sent = checked.sent.event;
  const { conversationId, message } = sent;

  const knownClient = clients.get(conversationId);
  const client = knownClient ?? message.sender;
  if (client === "server") {
    return undefined;
  }
  clients.set(conversationId, client);

  const startsConversation = knownClient === undefined;
  const observed: ObservedMessage = { ...sent, client, startsConversation };
  if (checked.type === "blocked") {
    return { ...observed, result: checked.type };
  }

  const allowed = { ...observed, result: checked.type };
  if (isInferred) {
    const { messageType } = decodeInferredType(stored);
    return { ...allowed, ...typeWithEffect(inferredNorms, messageType) };
  }
  if (inferredNorms.size > 0 && isSay(message)) {
    const untyped = { startsInstance: false, endsInstance: false };
    return { ...allowed, messageTypes: [], ...untyped };
  }
  const messageType = decodeMessageType(message.fields);
  return { ...allowed, ...typeWithEffect(norms, messageType) };
}

function typeWithEffect(
  norms: ReadonlyMap<string, Norm>,
  messageType: MessageTypeRef,
) {
  const norm = norms.get(messageType.norm);
  const effect =
    norm && messageTypeOf(norm, messageType.type)?.definition.effect;
  return {
    messageTypes: [messageType],
    startsInstance: effect?.startInstance === true,
    endsInstance: effect?.endInstance === true,
  };
}
