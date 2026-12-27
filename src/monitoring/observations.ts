/**
 * @file Monitoring turns one conversation event into zero or more
 * observations for signatures.
 */

import { Duration, Effect, Schema } from "effect";
import type { EventTypes } from "../events.js";
import type { AgentCard } from "../identity.js";
import type { ConversationId, MsgId } from "../messages.js";
import type { EventStore, StoredEvent } from "../storage.js";
import {
  findMessageType,
  MESSAGE_NORM,
  MessageTypeRef,
  type Norm,
  type NormName,
} from "../norms/index.js";
import {
  readInferredTypes,
  type TypeInferenceConfig,
} from "./type-inference.js";

const SILENCE = Duration.toMillis("30 minutes");

const decodeMessageType = Schema.decodeUnknownSync(MessageTypeRef);

/**
 * Each observation records one feature of an event. A single delivery can
 * count as a message and also start or end an instance.
 *
 * @category Observations
 */
export type MonitoringObservation =
  | ConversationStarted
  | MessageDelivered
  | InstanceStarted
  | InstanceEnded
  | InstanceAbandoned
  | InstanceCompleted;

/** Signatures assign weights by feature. */
export type MonitoringFeature = MonitoringObservation["feature"];

/**
 * A Client Agent started a conversation. The start counts even if the
 * firewall blocks its first message.
 *
 * @category Observations
 */
interface ConversationStarted extends BaseObservation {
  readonly feature: "conversations-started";
}

/**
 * The server delivered a message from one agent to the other. With type
 * inference, each inferred type counts as a separate delivery observation.
 *
 * @category Observations
 */
interface MessageDelivered extends BaseObservation {
  readonly feature: "messages-delivered";
  readonly messageType: MessageTypeRef;
}

/**
 * A delivered message started an instance. The same message can also end it.
 *
 * @category Observations
 */
interface InstanceStarted extends InstanceObservation {
  readonly feature: "instances-started";
}

/**
 * A delivered message ended an instance, even if the Client Agent had already
 * abandoned it.
 *
 * @category Observations
 */
interface InstanceEnded extends InstanceObservation {
  readonly feature: "instances-ended";
}

/**
 * The Server Agent sent the last message in the instance. Monitoring records
 * abandonment once, when the Client Agent starts another conversation or when
 * a message arrives in any of its conversations more than 30 minutes after
 * that delivery. Silence alone triggers no observation.
 *
 * @category Observations
 */
interface InstanceAbandoned extends InstanceObservation {
  readonly feature: "instances-abandoned";
}

/**
 * The instance ended without the Client Agent ever abandoning it.
 *
 * @category Observations
 */
interface InstanceCompleted extends InstanceObservation {
  readonly feature: "instances-completed";
}

/**
 * The norm belongs to the instance, even when another conversation reveals
 * abandonment.
 *
 * @category Observations
 */
interface InstanceObservation extends BaseObservation {
  readonly norm: NormName;
}

/**
 * All observations from one event share its Client Agent, conversation and
 * time. For abandonment, the conversation that reveals it can differ from the
 * one the client abandoned.
 *
 * @category Observations
 */
interface BaseObservation {
  readonly client: AgentCard;
  readonly conversationId: ConversationId;
  /** Only message events supply a message ID. */
  readonly msgId?: MsgId;
  /**
   * The event time in Unix milliseconds. Concurrent conversations can produce
   * timestamps out of order.
   */
  readonly timestamp: number;
}

/**
 * Monitoring checks for abandonment on receipt, even if the firewall later
 * blocks delivery.
 */
export const OBSERVED_EVENTS = {
  "conversation.started": {},
  "conversation.message-received": {},
  "conversation.message-delivered": {},
};

/**
 * Pass events in append order. With type inference enabled, inferred types
 * replace `say`. Set `infers` only for new events so replay reuses stored
 * results without calling the provider.
 */
export function createObservationReader(
  store: EventStore,
  norms: readonly Norm[],
  typeInference?: TypeInferenceConfig,
) {
  const typedNorms = norms.filter(({ name }) => name !== MESSAGE_NORM.name);
  const inference = typeInference && { ...typeInference, norms: typedNorms };
  const instances = new Map<string, ActiveInstance>();
  return Effect.fnUntraced(function* (
    event: StoredEvent<keyof typeof OBSERVED_EVENTS>,
    infers: boolean,
  ) {
    if (event.type === "conversation.started") {
      const { client, conversationId, timestamp } = event;
      const started: MonitoringObservation = {
        feature: "conversations-started",
        client,
        conversationId,
        timestamp,
      };
      return [...abandon(instances, started, true), started];
    }
    if (event.type === "conversation.message-received") {
      const { client, conversationId, message, timestamp } = event;
      const base = { client, conversationId, msgId: message.id, timestamp };
      return abandon(instances, base, false);
    }
    const inferredTypes =
      inference && (yield* readInferredTypes(store, inference, event, infers));
    return observeDelivery(norms, instances, event, inferredTypes);
  });
}

interface ActiveInstance {
  readonly client: string;
  readonly norm: NormName;
  readonly timestamp: number;
  readonly fromServer: boolean;
  isAbandoned: boolean;
}

/**
 * Groups observations across all conversations of the same client
 * application, user and agent.
 */
export function clientKey({ clientId, userId, agentId }: AgentCard): string {
  return JSON.stringify([clientId, userId, agentId]);
}

function observeDelivery(
  norms: readonly Norm[],
  instances: Map<string, ActiveInstance>,
  deliveredEvent: EventTypes["conversation.message-delivered"],
  inferredTypes?: readonly MessageTypeRef[],
): readonly MonitoringObservation[] {
  const { client, conversationId, message, timestamp } = deliveredEvent;
  const base = { client, conversationId, msgId: message.id, timestamp };
  const key = clientKey(client);
  const observations: MonitoringObservation[] = [];
  const fromServer = message.sender === "server";
  const types = inferredTypes ?? [decodeMessageType(message.fields)];
  for (const messageType of types) {
    const { norm } = messageType;
    observations.push({ ...base, feature: "messages-delivered", messageType });
    const changes = applyEffect(
      instances,
      JSON.stringify([conversationId, norm]),
      findMessageType(norms, messageType)?.effect,
      { client: key, norm, timestamp, fromServer, isAbandoned: false },
    );
    for (const feature of changes) {
      observations.push({ ...base, feature, norm });
    }
  }
  return observations;
}

function abandon(
  instances: ReadonlyMap<string, ActiveInstance>,
  base: BaseObservation,
  startsConversation: boolean,
): readonly MonitoringObservation[] {
  const client = clientKey(base.client);
  const ofClient = [...instances.values()].filter(
    (instance) => instance.client === client,
  );
  const left = ofClient.filter(
    (instance) =>
      !instance.isAbandoned &&
      instance.fromServer &&
      (startsConversation || base.timestamp - instance.timestamp > SILENCE),
  );
  for (const instance of left) {
    instance.isAbandoned = true;
  }
  return left.map(({ norm }) => ({
    ...base,
    feature: "instances-abandoned",
    norm,
  }));
}

/**
 * Inferred types can suggest a second start for an active instance. Keep the
 * existing instance and its abandonment history.
 */
function applyEffect(
  instances: Map<string, ActiveInstance>,
  key: string,
  effect: Norm["messageTypes"][number]["effect"],
  latest: ActiveInstance,
): ReadonlyArray<
  Extract<MonitoringObservation, InstanceObservation>["feature"]
> {
  const active = instances.get(key);
  const ends = effect?.endInstance === true;
  if (active === undefined) {
    if (effect?.startInstance !== true) {
      return [];
    }
    if (ends) {
      return ["instances-started", "instances-ended", "instances-completed"];
    }
    instances.set(key, latest);
    return ["instances-started"];
  }
  if (ends && effect.startInstance !== true) {
    instances.delete(key);
    return active.isAbandoned
      ? ["instances-ended"]
      : ["instances-ended", "instances-completed"];
  }
  instances.set(key, { ...latest, isAbandoned: active.isAbandoned });
  return [];
}
