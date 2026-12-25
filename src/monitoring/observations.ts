/** @file The observations monitoring makes of each message the firewall checked. */

import { Duration, Effect, Schema } from "effect";
import type { EventStore } from "../database.js";
import type { AgentCard, ConversationId, MsgId } from "../messages.js";
import { type BaseEvent, checkedMessage } from "../events.js";
import { type CompiledNorm, MessageTypeRef } from "../norms/index.js";
import {
  type CheckedMessage,
  readInferredTypes,
  type TypeInferenceSettings,
} from "./type-inference.js";

/** How long a client can leave the server's last message of an instance unanswered. */
const SILENCE = Duration.toMillis("30 minutes");

const decodeMessageType = Schema.decodeUnknownSync(MessageTypeRef);

/**
 * One thing that happened at a message. It adds one to its feature.
 *
 * @category Observations
 */
export type MonitoringObservation =
  | ConversationObservation
  | MessageObservation
  | InstanceObservation;

/** What {@link MonitoringObservation} observations count. A feature never falls. */
export type MonitoringFeature = MonitoringObservation["feature"];

/**
 * A Client Agent started a conversation, whether or not the firewall allowed
 * its first message.
 *
 * @category Observations
 */
interface ConversationObservation extends BaseObservation {
  readonly feature: "conversations-started";
}

/**
 * The firewall allowed a message of a message type, from either side. A `say`
 * with several inferred types gives one observation for each.
 *
 * @category Observations
 */
interface MessageObservation extends BaseObservation {
  readonly feature: "messages-allowed";
  readonly messageType: MessageTypeRef;
}

/**
 * An instance of a norm started or ended, or the Client Agent abandoned it: the
 * Server Agent sent its last message, and the Client Agent then stayed silent
 * for 30 minutes or started another conversation. An instance is completed when
 * it ends before the Client Agent abandons it. A message that both starts and
 * ends its instance does not complete one.
 *
 * @category Observations
 */
interface InstanceObservation extends BaseObservation {
  readonly feature:
    | "instances-started"
    | "instances-ended"
    | "instances-abandoned"
    | "instances-completed";
  readonly norm: MessageTypeRef["norm"];
}

/** @category Observations */
interface BaseObservation {
  /** The Client Agent of the conversation. */
  readonly client: AgentCard;
  readonly conversationId: ConversationId;
  /** The message at which it happened. */
  readonly msgId: MsgId;
  /** Unix milliseconds when the message was sent. */
  readonly timestamp: number;
}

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
    readonly norms: readonly CompiledNorm[];
    readonly typeInference?: TypeInferenceSettings;
  },
) {
  const typedNorms = norms.filter(({ name }) => name !== "message");
  const inference = typeInference && { ...typeInference, norms: typedNorms };
  const clients = new Map<ConversationId, ClientHistory>();
  const histories = new Map<string, ClientHistory>();
  return Effect.fnUntraced(function* (event: BaseEvent, infers: boolean) {
    const checked = checkedMessage(event);
    if (checked === undefined) {
      return [];
    }
    const inferredTypes =
      inference &&
      (yield* readInferredTypes(store, inference, checked, infers));
    const { conversationId, message } = checked.sent.event;
    const known = clients.get(conversationId);
    if (known !== undefined) {
      return observe(norms, known, { checked, inferredTypes });
    }
    if (message.sender === "server") {
      return [];
    }
    const key = clientKey(message.sender);
    const client = histories.get(key) ?? {
      card: message.sender,
      instances: new Map<string, Instance>(),
    };
    histories.set(key, client);
    clients.set(conversationId, client);
    return observe(norms, client, { checked, inferredTypes, isFirst: true });
  });
}

/** What the observation reader keeps of a client. */
interface ClientHistory {
  readonly card: AgentCard;
  /** The active instances, by conversation and norm. */
  readonly instances: Map<string, Instance>;
}

/** An instance that has started and not ended. */
interface Instance {
  readonly norm: MessageTypeRef["norm"];
  /** When its last message was sent, and by which side. */
  timestamp: number;
  fromServer: boolean;
  isAbandoned: boolean;
}

/** A string that is the same for two equal clients. */
export function clientKey({ clientId, userId, agentId }: AgentCard): string {
  return JSON.stringify([clientId, userId, agentId]);
}

function observe(
  norms: readonly CompiledNorm[],
  { card, instances }: ClientHistory,
  {
    checked,
    inferredTypes,
    isFirst = false,
  }: {
    readonly checked: CheckedMessage;
    readonly inferredTypes?: readonly MessageTypeRef[];
    /** Whether this is the conversation's first message. */
    readonly isFirst?: boolean;
  },
): readonly MonitoringObservation[] {
  const { conversationId, message, timestamp } = checked.sent.event;
  const base = { client: card, conversationId, msgId: message.id, timestamp };
  const observations: MonitoringObservation[] = abandon(
    instances,
    timestamp,
    isFirst,
  ).map((norm) => ({ ...base, feature: "instances-abandoned", norm }));
  if (isFirst) {
    observations.push({ ...base, feature: "conversations-started" });
  }
  if (checked.type === "blocked") {
    return observations;
  }
  const types = inferredTypes ?? [decodeMessageType(message.fields)];
  for (const messageType of types) {
    const { norm } = messageType;
    observations.push({ ...base, feature: "messages-allowed", messageType });
    const changes = applyEffect(instances, {
      key: JSON.stringify([conversationId, norm]),
      norm,
      effect: effectOf(norms, messageType),
      last: { timestamp, fromServer: message.sender === "server" },
    });
    for (const feature of changes) {
      observations.push({ ...base, feature, norm });
    }
  }
  return observations;
}

/** Marks the instances that a message shows the client has abandoned, and returns their norms. */
function abandon(
  instances: ClientHistory["instances"],
  timestamp: number,
  startsConversation: boolean,
) {
  const left = [...instances.values()].filter(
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

/** What the norm says a message of the type does to its instance. */
function effectOf(
  norms: readonly CompiledNorm[],
  { norm, type }: MessageTypeRef,
) {
  const published = norms.find(({ name }) => name === norm);
  return published?.messageTypes.find(({ name }) => name === type)?.effect;
}

/** Adds an allowed message to its instance, and returns what happened to the instance. A message can start one only if none is active. */
function applyEffect(
  instances: ClientHistory["instances"],
  {
    key,
    norm,
    effect,
    last,
  }: {
    readonly key: string;
    readonly norm: MessageTypeRef["norm"];
    readonly effect: ReturnType<typeof effectOf>;
    readonly last: Pick<Instance, "timestamp" | "fromServer">;
  },
): ReadonlyArray<InstanceObservation["feature"]> {
  const active = instances.get(key);
  const ends = effect?.endInstance === true;
  if (active === undefined) {
    if (effect?.startInstance !== true) {
      return [];
    }
    if (ends) {
      return ["instances-started", "instances-ended"];
    }
    instances.set(key, { norm, ...last, isAbandoned: false });
    return ["instances-started"];
  }
  if (ends && effect.startInstance !== true) {
    instances.delete(key);
    return active.isAbandoned
      ? ["instances-ended"]
      : ["instances-ended", "instances-completed"];
  }
  Object.assign(active, last);
  return [];
}
