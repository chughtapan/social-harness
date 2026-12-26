/**
 * @file What every signature type has, and the runner that makes a finding when
 * the observations of a message bring a group of a signature to its thresholds.
 */

import { type Array as Arr, Number as Num } from "effect";
import { isDeepStrictEqual } from "node:util";
import type { AgentCard } from "../identity.js";
import type { ConversationId, MsgId } from "../messages.js";
import type { MessageTypeRef, NormName } from "../norms/index.js";
import type { MonitoringAggregate } from "./aggregates.js";
import {
  clientKey,
  type MonitoringFeature,
  type MonitoringObservation,
} from "./observations.js";

/**
 * A query over the observations, with the thresholds at which it raises an
 * alert. Every signature type is one of the three.
 */
export type MonitoringSignature =
  | UnfilteredSignature
  | MessageTypeSignature
  | NormSignature;

/** Reads every observation of its features. */
export interface UnfilteredSignature extends BaseSignature {
  readonly features: Weights<MonitoringFeature>;
  readonly messageType?: never;
  readonly norm?: never;
}

/** Reads the observations of one message type, of the features that have one. */
export interface MessageTypeSignature extends BaseSignature {
  readonly features: Weights<FeatureWith<"messageType">>;
  readonly messageType: MessageTypeRef;
  readonly norm?: never;
}

/** Reads the observations of one norm, of the features that have one. */
export interface NormSignature extends BaseSignature {
  readonly features: Weights<FeatureWith<"norm">>;
  readonly messageType?: never;
  readonly norm: NormName;
}

interface BaseSignature {
  /** Whether each Client Agent is a group of its own. Otherwise the whole server is one group. */
  readonly isPerClient: boolean;
  /** Creates what must all hold of one group to raise an alert. */
  readonly createConditions: () => MonitoringConditions;
}

/** What an observation of each feature adds. Only the features `Read` can have a weight. */
type Weights<Read extends MonitoringFeature> = {
  readonly [Feature in MonitoringFeature]?: Feature extends Read
    ? number
    : never;
};

/** The features whose observations have the field. */
type FeatureWith<Field extends string> = Extract<
  MonitoringObservation,
  Readonly<Record<Field, unknown>>
>["feature"];

/** The conditions of one group. There is at least one. */
export type MonitoringConditions =
  Arr.NonEmptyReadonlyArray<MonitoringCondition>;

/** Holds while a value of the group is at least the threshold. */
interface MonitoringCondition {
  /** Names the value in the alert's reason. */
  readonly name: string;
  /** Keeps the value. */
  readonly aggregate: MonitoringAggregate;
  readonly threshold: number;
}

/**
 * The part of an alert a signature decides. A signature makes a finding when
 * what it describes becomes true of a Client Agent or of the whole server, and
 * another about the same one only after that has stopped being true.
 *
 * @category Alert event
 */
export interface MonitoringFinding {
  readonly conversationId: ConversationId;
  /** The message at which the signature raised the alert. */
  readonly msgId: MsgId;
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
 * Returns a function that takes the observations of each message in append
 * order and returns the signature's finding, if it makes one.
 */
export function createSignatureRunner(signature: MonitoringSignature) {
  const { features, messageType, norm, isPerClient } = signature;
  const groups = new Map<string, GroupState>();
  return (
    observations: readonly MonitoringObservation[],
  ): MonitoringFinding | undefined => {
    const read = observations.filter(
      (each) => each.feature in features && isAbout(each, signature),
    );
    const [first] = read;
    if (first === undefined) {
      return undefined;
    }
    // The observations of one message have one Client Agent, so they are of one group.
    const { conversationId, msgId, timestamp } = first;
    const client = clientKey(first.client);
    const key = isPerClient ? client : "";
    const group = groups.get(key) ?? {
      conditions: signature.createConditions(),
      isRaised: false,
    };
    groups.set(key, group);
    const { conditions } = group;
    const holds = () => conditions.every((each) => holdsAt(each, timestamp));
    const wasRaised = group.isRaised && holds();
    for (const { feature } of read) {
      const point = { client, timestamp, weight: features[feature] ?? 0 };
      conditions.forEach(({ aggregate }) => {
        aggregate.add(point);
      });
    }
    group.isRaised = holds();
    if (!group.isRaised || wasRaised) {
      return undefined;
    }
    return {
      conversationId,
      msgId,
      client: isPerClient ? first.client : undefined,
      messageType,
      norm,
      reason: conditions.map((each) => describe(each, timestamp)).join(" "),
    };
  };
}

/** What a signature keeps of one group. */
interface GroupState {
  readonly conditions: MonitoringConditions;
  /**
   * Whether the conditions held after the group's last observation. A value
   * can go back above its threshold with no observation, when a negative
   * weight leaves its window, and that raises no alert.
   */
  isRaised: boolean;
}

/** Whether the observation is of the message type and norm that the signature names, if it names any. */
function isAbout(
  observation: MonitoringObservation,
  { messageType, norm }: MonitoringSignature,
) {
  const isOfType =
    messageType === undefined ||
    ("messageType" in observation &&
      isDeepStrictEqual(observation.messageType, messageType));
  const isOfNorm =
    norm === undefined || ("norm" in observation && observation.norm === norm);
  return isOfType && isOfNorm;
}

function holdsAt(
  { aggregate, threshold }: MonitoringCondition,
  timestamp: number,
) {
  return aggregate.valueAt(timestamp) >= threshold;
}

function describe(
  { name, aggregate, threshold }: MonitoringCondition,
  timestamp: number,
) {
  const value = Num.round(aggregate.valueAt(timestamp), 1);
  return `The ${name} is ${value}, and its threshold is ${Num.round(threshold, 1)}.`;
}
