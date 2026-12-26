/** @file The signatures monitoring runs, and the settings that choose them. */

import { absurd, Array as Arr, Record as Records, Schema } from "effect";
import type { AgentCard, ConversationId, MsgId } from "../messages.js";
import { MessageTypeRef, type NormName } from "../norms/index.js";
import {
  clientsOver,
  increaseAboveUsual,
  type MonitoringAggregate,
  scoreUpTo,
  sumOver,
} from "./aggregates.js";
import {
  clientKey,
  type MonitoringFeature,
  type MonitoringObservation,
} from "./observations.js";

/** The share of instances an abuser is assumed to abandon. */
const ABUSER_ABANDONMENT = 0.8;
/** The score at which the random walk is 99% sure of an abuser, at a 5% chance of a false one. */
const ABUSER_SCORE = Math.log(0.99 / 0.05);

const SignatureName = Schema.NonEmptyTrimmedString.pipe(
  Schema.brand("SignatureName"),
);

/**
 * The name a deployment assigns to a signature.
 *
 * @category Alert event
 */
export type SignatureName = typeof SignatureName.Type;

const threshold = Schema.Int.pipe(Schema.positive());
/** The fields of a signature that counts over a window. */
const count = { windowHours: Schema.Positive, threshold };
/** The fields of a signature that compares a count with its usual rate. */
const increase = {
  messageType: MessageTypeRef,
  ...count,
  /** The count must also be at least this. */
  baseThreshold: threshold,
};

const clientConversationLoad = Schema.Struct({
  type: Schema.Literal("client-conversation-load"),
  ...count,
});
const clientMessageTypeLoad = Schema.Struct({
  type: Schema.Literal("client-message-type-load"),
  messageType: MessageTypeRef,
  ...count,
});
const clientUnfinishedInstances = Schema.Struct({
  type: Schema.Literal("client-unfinished-instances"),
  norm: MessageTypeRef.fields.norm,
  ...count,
});
const clientReputation = Schema.Struct({
  type: Schema.Literal("client-reputation"),
  /** The share of instances that legitimate Client Agents abandon, above 0 and below 0.8. */
  usualAbandonment: Schema.Number.pipe(
    Schema.greaterThan(0),
    Schema.lessThan(ABUSER_ABANDONMENT),
  ),
});
const messageTypeLoad = Schema.Struct({
  type: Schema.Literal("message-type-load"),
  messageType: MessageTypeRef,
  ...count,
});
const messageTypeClients = Schema.Struct({
  type: Schema.Literal("message-type-clients"),
  messageType: MessageTypeRef,
  ...count,
});
const messageTypeLoadIncrease = Schema.Struct({
  type: Schema.Literal("message-type-load-increase"),
  ...increase,
});
const messageTypeClientsIncrease = Schema.Struct({
  type: Schema.Literal("message-type-clients-increase"),
  ...increase,
});

const signatureSetting = Schema.Union(
  clientConversationLoad,
  clientMessageTypeLoad,
  clientUnfinishedInstances,
  clientReputation,
  messageTypeLoad,
  messageTypeClients,
  messageTypeLoadIncrease,
  messageTypeClientsIncrease,
);

/** Each signature under the name its alerts carry. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The settings loader decodes the signatures directory with this schema.
export const signatureSettings = Schema.Record({
  key: SignatureName,
  value: signatureSetting,
});

/** The decoded signatures of a deployment. */
export type SignatureSettings = typeof signatureSettings.Type;

/**
 * The part of an alert a signature decides.
 *
 * @category Alert event
 */
export interface MonitoringFinding {
  /** The Client Agent the alert names, if one. */
  readonly client?: AgentCard;
  /** The message type the alert names, if one. */
  readonly messageType?: MessageTypeRef;
  /** The norm the alert names, if one. */
  readonly norm?: NormName;
  /** Why the signature raised the alert. */
  readonly reason: string;
}

/**
 * Builds the signatures of the settings. The function it returns takes the
 * observations of each message in append order and returns what the signatures
 * found.
 */
export function createSignatureRunner(settings: SignatureSettings) {
  const signatures = Records.toEntries(settings).map(([name, setting]) => {
    const groups = new Map<string, GroupState>();
    return { name, groups, signature: signatureFor(setting) };
  });
  return (observations: readonly MonitoringObservation[]) =>
    signatures.flatMap(({ name, groups, signature }) =>
      findingsOf(signature, groups, observations).map(
        (finding): SignatureFinding => ({ signature: name, ...finding }),
      ),
    );
}

/** A finding with the signature that made it and the message at which it did. */
export interface SignatureFinding extends MonitoringFinding {
  readonly signature: SignatureName;
  readonly conversationId: ConversationId;
  readonly msgId: MsgId;
}

/** What a signature keeps of one group. */
interface GroupState {
  /** One for each condition. */
  readonly aggregates: readonly MonitoringAggregate[];
  /** Whether the conditions held after the group's last observation. */
  isRaised: boolean;
}

function signatureFor(setting: SignatureSetting): MonitoringSignature {
  switch (setting.type) {
    case "client-conversation-load":
      return {
        features: { "conversations-started": 1 },
        groupBy: ["client"],
        conditions: [countCondition(setting, sumOver)],
      };
    case "client-message-type-load":
      return {
        features: { "messages-allowed": 1 },
        where: { messageType: setting.messageType },
        groupBy: ["client", "messageType"],
        conditions: [countCondition(setting, sumOver)],
      };
    case "client-unfinished-instances":
      return {
        features: { "instances-started": 1, "instances-ended": -1 },
        where: { norm: setting.norm },
        groupBy: ["client", "norm"],
        conditions: [countCondition(setting, sumOver)],
      };
    case "client-reputation":
      return reputationSignature(setting);
    case "message-type-load":
    case "message-type-clients": {
      const over = setting.type === "message-type-load" ? sumOver : clientsOver;
      return {
        features: { "messages-allowed": 1 },
        where: { messageType: setting.messageType },
        groupBy: ["messageType"],
        conditions: [countCondition(setting, over)],
      };
    }
    case "message-type-load-increase":
    case "message-type-clients-increase": {
      const { baseThreshold, messageType, threshold: limit } = setting;
      const { windowHours: hours } = setting;
      const isLoad = setting.type === "message-type-load-increase";
      const over = isLoad ? sumOver : clientsOver;
      return {
        features: { "messages-allowed": 1 },
        where: { messageType },
        groupBy: ["messageType"],
        conditions: [
          {
            name: "increase above the usual rate",
            aggregate: () => increaseAboveUsual(over(hours)),
            threshold: limit,
          },
          countCondition(
            { windowHours: hours, threshold: baseThreshold },
            over,
          ),
        ],
      };
    }
    default:
      return absurd(setting);
  }
}

/**
 * One file in the `signatures` directory, in JSON. The signature raises an alert
 * when its description below becomes true, and another about the same Client
 * Agent, message type or norm only after it has stopped being true. Only the
 * types that start with `client` name a Client Agent in their alerts. Counts
 * cover the last `windowHours`. Thresholds are whole numbers of one or more.
 *
 * @category Signatures
 */
type SignatureSetting =
  | ClientConversationLoad
  | ClientMessageTypeLoad
  | ClientUnfinishedInstances
  | ClientReputation
  | MessageTypeLoad
  | MessageTypeClients
  | MessageTypeLoadIncrease
  | MessageTypeClientsIncrease;

/**
 * A Client Agent started `threshold` conversations.
 *
 * @category Signatures
 */
type ClientConversationLoad = typeof clientConversationLoad.Type;

/**
 * A Client Agent’s conversations had `threshold` allowed messages of the
 * message type.
 *
 * @category Signatures
 */
type ClientMessageTypeLoad = typeof clientMessageTypeLoad.Type;

/**
 * In a Client Agent’s conversations, `threshold` more instances of the norm
 * started than ended.
 *
 * @category Signatures
 */
type ClientUnfinishedInstances = typeof clientUnfinishedInstances.Type;

/**
 * A Client Agent abandons far more instances than usual, over all time. Its
 * score goes up with each instance it abandons and down with each it completes
 * (a threshold random walk).
 *
 * @category Signatures
 */
type ClientReputation = typeof clientReputation.Type;

/**
 * All conversations together had `threshold` allowed messages of the message
 * type.
 *
 * @category Signatures
 */
type MessageTypeLoad = typeof messageTypeLoad.Type;

/**
 * `threshold` Client Agents had an allowed message of the message type in their
 * conversations.
 *
 * @category Signatures
 */
type MessageTypeClients = typeof messageTypeClients.Type;

/**
 * The count of `message-type-load` increases much faster than usual: a sum that
 * gains one for each message, and drains toward zero at twice the usual hourly
 * rate, reaches `threshold` (CUSUM). The usual rate is an average of past hours,
 * and is zero on a new server.
 *
 * @category Signatures
 */
type MessageTypeLoadIncrease = typeof messageTypeLoadIncrease.Type;

/**
 * The count of `message-type-clients` increases much faster than usual,
 * measured as in `message-type-load-increase`. The sum gains one for each Client
 * Agent that enters the count.
 *
 * @category Signatures
 */
type MessageTypeClientsIncrease = typeof messageTypeClientsIncrease.Type;

/** A query over the observations, with the thresholds at which it raises an alert. */
interface MonitoringSignature {
  /** The features it reads, and what an observation of each adds. */
  readonly features: Readonly<Partial<Record<MonitoringFeature, number>>>;
  /** Reads only the observations of this message type or norm. */
  readonly where?: Omit<MonitoringGroup, "client">;
  /** The fields that observations of one group share. Without any, the whole server is one group. */
  readonly groupBy: ReadonlyArray<keyof MonitoringGroup>;
  /** What must all hold of a group to raise an alert. */
  readonly conditions: readonly MonitoringCondition[];
}

/** The observations that share these fields. */
type MonitoringGroup = Omit<MonitoringFinding, "reason">;

/** Holds while a value of the group is at least the threshold. */
interface MonitoringCondition {
  /** Names the value in the alert's reason. */
  readonly name: string;
  /** Creates the aggregate that keeps the value for one group. */
  readonly aggregate: () => MonitoringAggregate;
  readonly threshold: number;
}

/** Holds while the count over the window is at least the threshold. */
function countCondition(
  setting: { readonly windowHours: number; readonly threshold: number },
  over: (hours: number) => MonitoringAggregate,
): MonitoringCondition {
  return {
    name: "count",
    aggregate: () => over(setting.windowHours),
    threshold: setting.threshold,
  };
}

/**
 * Raises an alert when a client abandons far more instances than usual, the
 * Threshold Random Walk of port-scan detection. Its score rises with each
 * instance the client abandons and falls with each it completes.
 */
function reputationSignature({
  usualAbandonment,
}: {
  readonly usualAbandonment: number;
}): MonitoringSignature {
  const abandoned = Math.log(ABUSER_ABANDONMENT / usualAbandonment);
  const completed = Math.log((1 - ABUSER_ABANDONMENT) / (1 - usualAbandonment));
  return {
    features: {
      "instances-abandoned": abandoned,
      "instances-completed": completed,
    },
    groupBy: ["client"],
    conditions: [
      {
        name: "abandonment score",
        aggregate: () => scoreUpTo(ABUSER_SCORE),
        threshold: ABUSER_SCORE,
      },
    ],
  };
}

/** Adds a message's observations to their groups, and returns a finding for each group whose conditions newly hold. */
function findingsOf(
  { features, where, groupBy, conditions }: MonitoringSignature,
  groups: Map<string, GroupState>,
  observations: readonly MonitoringObservation[],
) {
  const read = observations.filter(
    (each) => each.feature in features && matches(each, where),
  );
  const byGroup = Arr.groupBy(read, (each) => keyOf(groupOf(each, groupBy)));
  return Records.toEntries(byGroup).flatMap(([key, members]) => {
    const state = groups.get(key) ?? {
      aggregates: conditions.map(({ aggregate }) => aggregate()),
      isRaised: false,
    };
    groups.set(key, state);
    const { conversationId, msgId, timestamp } = members[0];
    const wasRaised = state.isRaised && hold(state, conditions, timestamp);
    for (const { client, feature } of members) {
      const weight = features[feature] ?? 0;
      const point = { client: clientKey(client), timestamp, weight };
      state.aggregates.forEach((aggregate) => {
        aggregate.add(point);
      });
    }
    state.isRaised = hold(state, conditions, timestamp);
    if (!state.isRaised || wasRaised) {
      return [];
    }
    const group = groupOf(members[0], groupBy);
    const reason = reasonFor(state, conditions, timestamp);
    return [{ ...group, conversationId, msgId, reason }];
  });
}

function matches(
  observation: MonitoringObservation,
  where: MonitoringSignature["where"] = {},
) {
  const fields = (["messageType", "norm"] as const).filter(
    (field) => where[field] !== undefined,
  );
  return keyOf(groupOf(observation, fields)) === keyOf(where);
}

/** The group of an observation: those of its fields that are in `groupBy`. */
function groupOf(
  observation: MonitoringObservation,
  groupBy: MonitoringSignature["groupBy"],
): MonitoringGroup {
  const fields: MonitoringGroup = observation;
  const field = <K extends keyof MonitoringGroup>(name: K) =>
    groupBy.includes(name) ? fields[name] : undefined;
  return {
    client: field("client"),
    norm: field("norm"),
    messageType: field("messageType"),
  };
}

/** A string that is the same for two equal groups. */
function keyOf({ client, messageType, norm }: MonitoringGroup) {
  return JSON.stringify([
    client && clientKey(client),
    norm,
    messageType?.norm,
    messageType?.type,
  ]);
}

/** Whether every condition holds of the group. */
function hold(
  { aggregates }: GroupState,
  conditions: readonly MonitoringCondition[],
  timestamp: number,
) {
  return Arr.zip(aggregates, conditions).every(
    ([aggregate, { threshold: limit }]) =>
      aggregate.valueAt(timestamp) >= limit,
  );
}

function reasonFor(
  { aggregates }: GroupState,
  conditions: readonly MonitoringCondition[],
  timestamp: number,
) {
  const parts = Arr.zip(aggregates, conditions).map(
    ([aggregate, { name, threshold: limit }]) => {
      const value = Number(aggregate.valueAt(timestamp).toFixed(1));
      return `The ${name} is ${value}, and its threshold is ${Number(limit.toFixed(1))}.`;
    },
  );
  return parts.join(" ");
}
