/** @file Monitoring observes each message together with its firewall result. */

import { Effect, Either, Schema } from "effect";
import type { Store } from "../database.js";
import type { AgentCard, ConversationId } from "../messages.js";
import {
  type BaseEvent,
  checkedMessage,
  type ConversationMessageEvent,
} from "../events.js";
import { MessageTypeRef, type Norms, parseMessage } from "../norms/index.js";
import {
  type CheckedMessage,
  readInferredTypes,
  type TypeInferenceSettings,
} from "./type-inference.js";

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
 * Returns a function that takes the stored events in append order and gives the
 * observations of each. A message starts an instance only when its conversation
 * has no active one of the norm, and ends only an active one. A type its norm
 * does not publish does neither. With `typeInference`, a `say` has its inferred
 * types in place of the one it names, and each is one more observation. Only
 * with `infers` does the function infer the types of a `say` that has none
 * stored.
 */
export function createObservationReader(
  store: Store,
  {
    norms,
    typeInference,
  }: {
    readonly norms: Norms["published"];
    readonly typeInference?: TypeInferenceSettings;
  },
) {
  const inference = typeInference && {
    ...typeInference,
    norms: norms.filter(({ name }) => name !== "message"),
  };
  const state: ObservationState = {
    norms,
    clients: new Map(),
    activeInstances: new Set(),
  };
  return Effect.fnUntraced(function* (event: BaseEvent, infers: boolean) {
    const checked = checkedMessage(event);
    if (checked === undefined) {
      return [];
    }
    const settings = infers ? inference : undefined;
    const inferredTypes =
      inference && (yield* readInferredTypes(store, checked, settings));
    return observationsFrom(state, checked, inferredTypes);
  });
}

/** What `createObservationReader` keeps between events. */
interface ObservationState {
  /** The published norms. */
  readonly norms: Norms["published"];
  /** The Client Agent of each conversation observed so far. */
  readonly clients: Map<ConversationId, AgentCard>;
  /** The active instances, by their key. */
  readonly activeInstances: Set<string>;
}

function observationsFrom(
  state: ObservationState,
  checked: CheckedMessage,
  inferredTypes?: readonly MessageTypeRef[],
): readonly MonitoringObservation[] {
  const { clients } = state;
  const sent = checked.sent.event;
  const { conversationId, message } = sent;

  const knownClient = clients.get(conversationId);
  const client = knownClient ?? message.sender;
  if (client === "server") {
    return [];
  }
  clients.set(conversationId, client);

  const startsConversation = knownClient === undefined;
  const observed: ObservedMessage = { ...sent, client, startsConversation };
  if (checked.type === "blocked") {
    return [{ ...observed, result: checked.type }];
  }

  const allowed = { ...observed, result: checked.type };
  if (inferredTypes === undefined) {
    const messageType = decodeMessageType(message.fields);
    const instance = updateInstance(state, sent, messageType);
    return [{ ...allowed, messageType, ...instance }];
  }
  const untyped = { ...allowed, startsInstance: false, endsInstance: false };
  const typed = inferredTypes.map((messageType) => ({
    ...allowed,
    startsConversation: false,
    messageType,
    ...updateInstance(state, sent, messageType),
  }));
  return [untyped, ...typed];
}

/** Starts or ends the instance of a message with this type. Returns which it did. */
function updateInstance(
  { norms, activeInstances }: ObservationState,
  { conversationId, message }: ConversationMessageEvent,
  messageType: MessageTypeRef,
) {
  const { sender } = message;
  const parsed = parseMessage(norms, { sender, fields: messageType });
  const effect = Either.getOrUndefined(parsed)?.header.messageType.effect;
  const key = instanceKey(conversationId, messageType.norm);
  const isActive = activeInstances.has(key);
  const startsInstance = effect?.startInstance === true && !isActive;
  const endsInstance =
    effect?.endInstance === true && (isActive || startsInstance);
  if (endsInstance) {
    activeInstances.delete(key);
  } else if (startsInstance) {
    activeInstances.add(key);
  }
  return { startsInstance, endsInstance };
}

/** A string that is the same for two messages of one instance, and for each instance that follows it in the conversation. */
export function instanceKey(conversationId: ConversationId, norm: string) {
  return JSON.stringify([conversationId, norm]);
}

/**
 * A stored message the firewall allowed.
 *
 * @category Observations
 */
interface MonitoringAllowedObservation extends ObservedMessage {
  readonly result: "allowed";
  /** The message type the sender named, or one that monitoring inferred. */
  readonly messageType?: MessageTypeRef;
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
