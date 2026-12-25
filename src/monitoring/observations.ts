/** @file Monitoring observes each message together with its firewall result. */

import { Effect, Schema } from "effect";
import type { EventStore } from "../database.js";
import type { ConversationId } from "../messages.js";
import {
  type BaseEvent,
  checkedMessage,
  type ConversationMessageEvent,
} from "../events.js";
import { MessageTypeRef, type Norms } from "../norms/index.js";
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
 * observations of each. With `typeInference`, a `say` has its inferred
 * types in place of the one it names, and each is one more observation. Only
 * with `infers` does the function infer the types of a `say` that has none
 * stored.
 */
export function createObservationReader(
  store: EventStore,
  {
    norms,
    typeInference,
  }: {
    readonly norms: Norms["published"];
    readonly typeInference?: TypeInferenceSettings;
  },
) {
  const typedNorms = norms.filter(({ name }) => name !== "message");
  const inference = typeInference && { ...typeInference, norms: typedNorms };
  const state: ObservationState = {
    norms,
    conversations: new Set(),
    activeInstances: new Set(),
  };
  return Effect.fnUntraced(function* (event: BaseEvent, infers: boolean) {
    const checked = checkedMessage(event);
    if (checked === undefined) {
      return [];
    }
    const inferredTypes =
      inference &&
      (yield* readInferredTypes(store, inference, checked, infers));
    return observationsFrom(state, checked, inferredTypes);
  });
}

/** What `createObservationReader` keeps between events. */
interface ObservationState {
  readonly norms: Norms["published"];
  /** The conversations observed so far. */
  readonly conversations: Set<ConversationId>;
  /** The active instances, by their key. */
  readonly activeInstances: Set<string>;
}

function observationsFrom(
  state: ObservationState,
  checked: CheckedMessage,
  inferredTypes?: readonly MessageTypeRef[],
): readonly MonitoringObservation[] {
  const { conversations } = state;
  const sent = checked.sent.event;
  const { conversationId, message } = sent;
  const startsConversation = !conversations.has(conversationId);
  conversations.add(conversationId);
  const observed: ObservedMessage = { ...sent, startsConversation };
  if (checked.type === "blocked") {
    return [{ ...observed, result: checked.type }];
  }

  const allowed = { ...observed, result: checked.type };
  if (inferredTypes === undefined) {
    const messageType = decodeMessageType(message.fields);
    const instance = applyEffect(state, conversationId, messageType);
    return [{ ...allowed, messageType, ...instance }];
  }
  const untyped = { ...allowed, startsInstance: false, endsInstance: false };
  const typed = inferredTypes.map((messageType) => ({
    ...allowed,
    startsConversation: false,
    messageType,
    ...applyEffect(state, conversationId, messageType),
  }));
  return [untyped, ...typed];
}

/** Applies the effect of a message of this type, if its norm permits it in the conversation. Returns which it did. */
function applyEffect(
  { norms, activeInstances }: ObservationState,
  conversationId: ConversationId,
  { norm, type }: MessageTypeRef,
) {
  const published = norms.find(({ name }) => name === norm);
  const named = published?.messageTypes.find(({ name }) => name === type);
  const effect = named?.effect;
  const key = instanceKey(conversationId, norm);
  const starts = effect?.startInstance === true;
  const isPermitted = starts !== activeInstances.has(key);
  const startsInstance = isPermitted && starts;
  const endsInstance = isPermitted && effect?.endInstance === true;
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
  /** Whether this is the conversation's first message. */
  readonly startsConversation: boolean;
}
