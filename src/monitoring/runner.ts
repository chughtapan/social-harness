/**
 * @file What every signature type has, and the runner that raises an alert when
 * the observations of an event bring a group of a signature to its thresholds.
 */

import { type Array as Arr, Number as Num, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import type { MonitoringAggregate } from "./aggregates.js";
import { BaseEvent } from "../events.js";
import { AgentCard } from "../identity.js";
import { MsgId } from "../messages.js";
import { MessageTypeRef, type NormName } from "../norms/index.js";
import {
  clientKey,
  type MonitoringFeature,
  type MonitoringObservation,
} from "./observations.js";

/** What every signature type has: a query over the observations, with the thresholds at which it raises an alert. */
export interface MonitoringSignature {
  /** What an observation of each feature adds. */
  readonly weights: Readonly<Partial<Record<MonitoringFeature, number>>>;
  /** Reads only the observations of this message type, if it names one. */
  readonly messageType?: MessageTypeRef;
  /** Reads only the observations of this norm, if it names one. */
  readonly norm?: NormName;
  /** Whether each Client Agent is a group of its own. Otherwise the whole server is one group. */
  readonly isPerClient: boolean;
  /** Creates what must all hold of one group to raise an alert. */
  readonly createConditions: () => MonitoringConditions;
}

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

/** The schema of an alert. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The event registry holds its schema.
export const MonitoringAlertEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("monitoring.alert"),
  /** The signature that raised the alert. */
  signature: Schema.NonEmptyTrimmedString.pipe(Schema.brand("SignatureName")),
  /** The message at which the signature raised the alert, if it raised at a message. */
  msgId: Schema.optional(MsgId),
  /** The Client Agent the alert names, if one. */
  client: Schema.optional(AgentCard),
  /** The message type the alert names, if one. */
  messageType: Schema.optional(MessageTypeRef),
  /** The norm the alert names, if one. */
  norm: Schema.optional(MessageTypeRef.fields.norm),
  /** Why the signature raised the alert. */
  reason: Schema.String,
});
/**
 * An alert in the event store.
 *
 * @category Monitoring events
 */
export type MonitoringAlertEvent = typeof MonitoringAlertEvent.Type;

declare module "../events.js" {
  interface EventTypes {
    readonly "monitoring.alert": MonitoringAlertEvent;
  }
}

/**
 * Returns a function that takes the observations of each event in append
 * order, and the time now, and returns the signature's alert, if it raises
 * one. A signature raises an alert when what it describes becomes true of a
 * Client Agent or of the whole server, and another about the same one only
 * after that has stopped being true.
 */
export function createSignatureRunner(
  name: MonitoringAlertEvent["signature"],
  signature: MonitoringSignature,
) {
  const { weights, messageType, norm, isPerClient } = signature;
  const groups = new Map<string, GroupState>();
  return (
    observations: readonly MonitoringObservation[],
    timestamp: MonitoringAlertEvent["timestamp"],
  ): MonitoringAlertEvent | undefined => {
    const read = observations.filter(
      (each) => each.feature in weights && isAbout(each, signature),
    );
    const [first] = read;
    if (first === undefined) {
      return undefined;
    }
    // The observations of one event have one Client Agent, so they are of one group.
    const { conversationId, msgId, timestamp: observedAt } = first;
    const client = clientKey(first.client);
    const key = isPerClient ? client : "";
    const group = groups.get(key) ?? {
      conditions: signature.createConditions(),
      isRaised: false,
    };
    groups.set(key, group);
    const { conditions } = group;
    const holds = () =>
      conditions.every(
        ({ aggregate, threshold }) =>
          aggregate.valueAt(observedAt) >= threshold,
      );
    const wasRaised = group.isRaised && holds();
    for (const { feature } of read) {
      const point = {
        client,
        timestamp: observedAt,
        weight: weights[feature] ?? 0,
      };
      conditions.forEach(({ aggregate }) => {
        aggregate.add(point);
      });
    }
    group.isRaised = holds();
    if (!group.isRaised || wasRaised) {
      return undefined;
    }
    return MonitoringAlertEvent.make({
      type: "monitoring.alert",
      signature: name,
      timestamp,
      conversationId,
      msgId,
      client: isPerClient ? first.client : undefined,
      messageType,
      norm,
      reason: conditions.map((each) => describe(each, observedAt)).join(" "),
    });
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

function describe(
  { name, aggregate, threshold }: MonitoringCondition,
  timestamp: number,
) {
  const value = Num.round(aggregate.valueAt(timestamp), 1);
  return `The ${name} is ${value}, and its threshold is ${Num.round(threshold, 1)}.`;
}
