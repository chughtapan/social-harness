/** @file The observations monitoring makes of each message the firewall checked. */

import { Duration, Effect, Schema } from "effect";
import type { EventStore, StoredEvent } from "../database.js";
import type { AgentCard } from "../identity.js";
import type { ConversationId, MsgId } from "../messages.js";
import { isFirewallEvent } from "../firewall.js";
import {
  type CompiledNorm,
  MessageTypeRef,
  type NormName,
} from "../norms/index.js";
import {
  type CheckedMessage,
  readInferredTypes,
  type TypeInferenceSettings,
} from "./type-inference.js";

/** How long a client can leave the server's last message of an instance unanswered. */
const SILENCE = Duration.toMillis("30 minutes");

const decodeMessageType = Schema.decodeUnknownSync(MessageTypeRef);

/**
 * What monitoring saw at one message. A feature is the number of its
 * observations so far.
 *
 * @category Features
 */
export type MonitoringObservation =
  | ConversationsStarted
  | MessagesAllowed
  | InstancesStarted
  | InstancesEnded
  | InstancesAbandoned
  | InstancesCompleted;

/** What {@link MonitoringObservation} observations count. */
export type MonitoringFeature = MonitoringObservation["feature"];

/**
 * A Client Agent started a conversation, whether or not the firewall allowed
 * its first message.
 *
 * @category Features
 */
interface ConversationsStarted extends BaseObservation {
  readonly feature: "conversations-started";
}

/**
 * The firewall allowed a message from either agent. A `say` with several
 * inferred message types adds one for each.
 *
 * @category Features
 */
interface MessagesAllowed extends BaseObservation {
  readonly feature: "messages-allowed";
  readonly messageType: MessageTypeRef;
}

/**
 * A message started an instance.
 *
 * @category Features
 */
interface InstancesStarted extends InstanceObservation {
  readonly feature: "instances-started";
}

/**
 * A message ended an instance.
 *
 * @category Features
 */
interface InstancesEnded extends InstanceObservation {
  readonly feature: "instances-ended";
}

/**
 * The Server Agent sent the last message of an instance, and the Client Agent
 * stayed silent for 30 minutes or started another conversation. Monitoring sees
 * this at the next message in any of the Client Agent’s conversations, and never
 * if none comes.
 *
 * @category Features
 */
interface InstancesAbandoned extends InstanceObservation {
  readonly feature: "instances-abandoned";
}

/**
 * An instance ended, and the Client Agent had not abandoned it. An instance of a
 * single message does not count.
 *
 * @category Features
 */
interface InstancesCompleted extends InstanceObservation {
  readonly feature: "instances-completed";
}

/**
 * What an observation of an instance has.
 *
 * @category Features
 */
interface InstanceObservation extends BaseObservation {
  /** The norm of the instance. */
  readonly norm: NormName;
}

/**
 * What every observation has.
 *
 * @category Features
 */
interface BaseObservation {
  /** The Client Agent of the conversation. */
  readonly client: AgentCard;
  readonly conversationId: ConversationId;
  /** The message at which monitoring saw it. */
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
  return Effect.fnUntraced(function* (event: StoredEvent, infers: boolean) {
    const { messageEvent } = event;
    if (!isFirewallEvent(event) || messageEvent === undefined) {
      return [];
    }
    const checked = { ...event, messageEvent };
    const inferredTypes =
      inference &&
      (yield* readInferredTypes(store, inference, checked, infers));
    const { conversationId, message } = messageEvent;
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
  readonly norm: NormName;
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
  const { conversationId, message, timestamp } = checked.messageEvent;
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
    readonly norm: NormName;
    readonly effect: ReturnType<typeof effectOf>;
    readonly last: Pick<Instance, "timestamp" | "fromServer">;
  },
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
