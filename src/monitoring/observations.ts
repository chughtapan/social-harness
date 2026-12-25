/**
 * @file Monitoring observes each message together with its firewall result.
 * Start at {@link observationReader}.
 */

import { Effect, Schema } from "effect";
import type { Store } from "../database.js";
import type { AgentCard, ConversationId } from "../messages.js";
import {
  type BaseEvent,
  type CheckedMessage,
  checkedMessage,
  type ConversationMessageEvent,
} from "../events.js";
import { messageTypeOf, MessageTypeRef, type Norm } from "../norms/index.js";
import {
  inferredTypesOf,
  type TypeInferenceSettings,
} from "./type-inference.js";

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
 * does not publish does neither. Each inferred type is one more observation.
 * Only with `infers` does the function infer the types of a `say` that has none
 * stored.
 */
export function observationReader(
  store: Store,
  { norms, typeInference }: ObservationSettings,
) {
  const context: ObservationContext = {
    norms: normsByName(norms),
    inferredNorms: normsByName(typeInference?.norms ?? []),
    clients: new Map(),
    activeInstances: new Set(),
  };
  return Effect.fnUntraced(function* (event: BaseEvent, infers: boolean) {
    const checked = checkedMessage(event);
    if (checked === undefined) {
      return [];
    }
    const settings = infers ? typeInference : undefined;
    const inferredTypes =
      typeInference && (yield* inferredTypesOf(store, checked, settings));
    return observationsOf(context, checked, inferredTypes);
  });
}

/** What says the types of a server's messages and what each does. */
interface ObservationSettings {
  /** The published norms. */
  readonly norms: readonly Norm[];
  /** Given when a `say` has its inferred types in place of the one it names. */
  readonly typeInference?: TypeInferenceSettings;
}

/** What `observationReader` keeps between events. */
interface ObservationContext {
  /** The published norms, by name. */
  readonly norms: ReadonlyMap<string, Norm>;
  /** The norms whose types monitoring infers, by name. Empty when it infers none. */
  readonly inferredNorms: ReadonlyMap<string, Norm>;
  /** The Client Agent of each conversation observed so far. */
  readonly clients: Map<ConversationId, AgentCard>;
  /** The active instances, by their text. */
  readonly activeInstances: Set<string>;
}

function normsByName(norms: readonly Norm[]): ReadonlyMap<string, Norm> {
  return new Map(norms.map((norm) => [norm.name, norm]));
}

function observationsOf(
  context: ObservationContext,
  checked: CheckedMessage,
  inferredTypes?: readonly MessageTypeRef[],
): readonly MonitoringObservation[] {
  const { norms, inferredNorms, clients } = context;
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
    const instance = updateInstance(context, norms, sent, messageType);
    return [{ ...allowed, messageType, ...instance }];
  }
  const untyped = { ...allowed, startsInstance: false, endsInstance: false };
  const typed = inferredTypes.map((messageType) => ({
    ...allowed,
    startsConversation: false,
    messageType,
    ...updateInstance(context, inferredNorms, sent, messageType),
  }));
  return [untyped, ...typed];
}

const decodeMessageType = Schema.decodeUnknownSync(MessageTypeRef);

/** Starts or ends the instance of a message with this type. Returns which it did. */
function updateInstance(
  { activeInstances }: ObservationContext,
  norms: ReadonlyMap<string, Norm>,
  { conversationId }: ConversationMessageEvent,
  { norm: name, type }: MessageTypeRef,
) {
  const norm = norms.get(name);
  const effect = norm && messageTypeOf(norm, type)?.definition.effect;
  const text = instanceText(conversationId, name);
  const isActive = activeInstances.has(text);
  const startsInstance = effect?.startInstance === true && !isActive;
  const endsInstance =
    effect?.endInstance === true && (isActive || startsInstance);
  if (endsInstance) {
    activeInstances.delete(text);
  } else if (startsInstance) {
    activeInstances.add(text);
  }
  return { startsInstance, endsInstance };
}

/** A string that is the same for two messages of one instance, and for each instance that follows it in the conversation. */
export function instanceText(conversationId: ConversationId, norm: string) {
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
