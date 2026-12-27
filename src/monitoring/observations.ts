/** @file The observations monitoring makes of each message the firewall checked. */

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

/** How long a client can leave the server's last message of an instance unanswered. */
const SILENCE = Duration.toMillis("30 minutes");

const decodeMessageType = Schema.decodeUnknownSync(MessageTypeRef);

/**
 * What monitoring saw at one event. Its `feature` says what kind.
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

/** The kinds of observation. */
export type MonitoringFeature = MonitoringObservation["feature"];

/**
 * A Client Agent started a conversation, whether or not its first
 * message was delivered.
 *
 * @category Observations
 */
interface ConversationStarted extends BaseObservation {
  readonly feature: "conversations-started";
}

/**
 * A message from either agent was delivered to the other. A `say` with several
 * inferred message types adds one for each.
 *
 * @category Observations
 */
interface MessageDelivered extends BaseObservation {
  readonly feature: "messages-delivered";
  readonly messageType: MessageTypeRef;
}

/**
 * A message started an instance.
 *
 * @category Observations
 */
interface InstanceStarted extends InstanceObservation {
  readonly feature: "instances-started";
}

/**
 * A message ended an instance.
 *
 * @category Observations
 */
interface InstanceEnded extends InstanceObservation {
  readonly feature: "instances-ended";
}

/**
 * The Server Agent sent the last message of an instance, and the Client Agent
 * stayed silent for 30 minutes or started another conversation. Monitoring sees
 * this at the next message or new conversation of the Client Agent, and never
 * if none comes.
 *
 * @category Observations
 */
interface InstanceAbandoned extends InstanceObservation {
  readonly feature: "instances-abandoned";
}

/**
 * An instance ended, and the Client Agent had not abandoned it.
 *
 * @category Observations
 */
interface InstanceCompleted extends InstanceObservation {
  readonly feature: "instances-completed";
}

/**
 * What an observation of an instance has.
 *
 * @category Observations
 */
interface InstanceObservation extends BaseObservation {
  /** The norm of the instance. */
  readonly norm: NormName;
}

/**
 * What every observation has.
 *
 * @category Observations
 */
interface BaseObservation {
  /** The Client Agent of the conversation. */
  readonly client: AgentCard;
  readonly conversationId: ConversationId;
  /** The message at which monitoring saw it, if it saw it at a message. */
  readonly msgId?: MsgId;
  /** Unix milliseconds when the event occurred. It can be before that of an earlier observation, because conversations are checked at the same time. */
  readonly timestamp: number;
}

/** The filter for the events monitoring observes. */
export const OBSERVED_EVENTS = {
  "conversation.started": {},
  "conversation.message-received": {},
  "conversation.message-delivered": {},
};

/**
 * Returns a function that takes the stored events in append order and gives the
 * observations of each. With `typeInference`, a `say` has its inferred types
 * in place of the one it names. Only with `infers` does the function infer the
 * types of a `say` that has none stored.
 */
export function createObservationReader(
  store: EventStore,
  {
    norms,
    typeInference,
  }: {
    readonly norms: readonly Norm[];
    readonly typeInference?: TypeInferenceConfig;
  },
) {
  const typedNorms = norms.filter(({ name }) => name !== MESSAGE_NORM.name);
  const inference = typeInference && { ...typeInference, norms: typedNorms };
  const instances = new Map<string, ActiveInstance>();
  return Effect.fnUntraced(function* (
    event: StoredEvent<keyof typeof OBSERVED_EVENTS>,
    infers: boolean,
  ) {
    if (event.type === "conversation.started") {
      return observeStart(instances, event);
    }
    if (event.type === "conversation.message-received") {
      return observeSilence(instances, event);
    }
    const inferredTypes =
      inference && (yield* readInferredTypes(store, inference, event, infers));
    return observeDelivery(norms, instances, event, inferredTypes);
  });
}

/** An instance that has started and not ended. */
interface ActiveInstance {
  /** The {@link clientKey} of its Client Agent. */
  readonly client: string;
  readonly norm: NormName;
  /** When its last message arrived, and from which side. */
  readonly timestamp: number;
  readonly fromServer: boolean;
  isAbandoned: boolean;
}

/** A string that is the same for two equal clients. */
export function clientKey({ clientId, userId, agentId }: AgentCard): string {
  return JSON.stringify([clientId, userId, agentId]);
}

/** The observations at a message's arrival: the instances its Client Agent has left silent. */
function observeSilence(
  instances: ReadonlyMap<string, ActiveInstance>,
  received: EventTypes["conversation.message-received"],
): readonly MonitoringObservation[] {
  const { client, conversationId, message, timestamp } = received;
  const base = { client, conversationId, msgId: message.id, timestamp };
  return abandon(instances, clientKey(client), timestamp, false).map(
    (norm) => ({ ...base, feature: "instances-abandoned", norm }),
  );
}

function observeDelivery(
  norms: readonly Norm[],
  /** The active instances of every client, by conversation and norm. */
  instances: Map<string, ActiveInstance>,
  delivered: EventTypes["conversation.message-delivered"],
  inferredTypes?: readonly MessageTypeRef[],
): readonly MonitoringObservation[] {
  const { client, conversationId, message, timestamp } = delivered;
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

/** The observations at the start of a conversation. */
function observeStart(
  instances: ReadonlyMap<string, ActiveInstance>,
  { client, conversationId, timestamp }: EventTypes["conversation.started"],
): readonly MonitoringObservation[] {
  const base = { client, conversationId, timestamp };
  const observations: MonitoringObservation[] = abandon(
    instances,
    clientKey(client),
    timestamp,
    true,
  ).map((norm) => ({ ...base, feature: "instances-abandoned", norm }));
  observations.push({ ...base, feature: "conversations-started" });
  return observations;
}

/** Marks those of a client's instances that an event shows it has abandoned, and returns their norms. */
function abandon(
  instances: ReadonlyMap<string, ActiveInstance>,
  client: string,
  timestamp: number,
  startsConversation: boolean,
) {
  const ofClient = [...instances.values()].filter(
    (instance) => instance.client === client,
  );
  const left = ofClient.filter(
    (instance) =>
      !instance.isAbandoned &&
      instance.fromServer &&
      (startsConversation || timestamp - instance.timestamp > SILENCE),
  );
  for (const instance of left) {
    instance.isAbandoned = true;
  }
  return left.map(({ norm }) => norm);
}

/** Adds a delivered message to its instance, and returns what happened to the instance. A message can start one only if none is active. */
function applyEffect(
  instances: Map<string, ActiveInstance>,
  key: string,
  effect: Norm["messageTypes"][number]["effect"],
  /** The instance as this message would leave it. */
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
