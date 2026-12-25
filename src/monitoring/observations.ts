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
 * observations of each. The firewall allows a starting message only without an
 * active instance and any other only with one, so the effect of an allowed
 * message's type says what it did to its instance. A type its norm does not
 * publish does nothing. Each inferred type is one more observation. Only with
 * `infers` does the function infer the types of a `say` that has none stored.
 */
export function observationReader(
  store: Store,
  { norms, typeInference }: ObservationSettings,
) {
  const context: ObservationContext = {
    norms: normsByName(norms),
    inferredNorms: normsByName(typeInference?.norms ?? []),
    clients: new Map(),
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
}

function normsByName(norms: readonly Norm[]): ReadonlyMap<string, Norm> {
  return new Map(norms.map((norm) => [norm.name, norm]));
}

function observationsOf(
  { norms, inferredNorms, clients }: ObservationContext,
  checked: CheckedMessage,
  inferredTypes?: readonly MessageTypeRef[],
): readonly MonitoringObservation[] {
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
    return [{ ...allowed, ...typeWithEffect(norms, messageType) }];
  }
  const noEffect = { startsInstance: false, endsInstance: false };
  const untyped = { ...allowed, messageTypes: [], ...noEffect };
  const typed = inferredTypes.map((messageType) => ({
    ...allowed,
    startsConversation: false,
    ...typeWithEffect(inferredNorms, messageType),
  }));
  return [untyped, ...typed];
}

const decodeMessageType = Schema.decodeUnknownSync(MessageTypeRef);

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
