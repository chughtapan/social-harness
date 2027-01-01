/** @file Raises an alert when a group starts meeting all the signature’s conditions. */

import { type Array as Arrays, Number as Numbers, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import type { MonitoringAggregate } from "./aggregates.js";
import type {
  MonitoringFeature,
  MonitoringObservation,
} from "./observations.js";
import { BaseEvent } from "../events.js";
import { AgentCard, agentCardKey } from "../identity.js";
import { MsgId } from "../messages.js";
import { MessageTypeRef, type NormName } from "../norms/index.js";

/**
 * Each signature selects observations by feature and can restrict them to one
 * norm or message type.
 */
export interface MonitoringSignature {
  /** Omit a feature to ignore its observations. */
  readonly weights: Readonly<Partial<Record<MonitoringFeature, number>>>;
  readonly messageType?: MessageTypeRef;
  readonly norm?: NormName;
  /** Use one group per Client Agent or a single group for the whole server. */
  readonly isPerClient: boolean;
  /** Give each group independent aggregates. */
  readonly createConditions: () => MonitoringConditions;
}

/** All conditions must hold at the same event to raise an alert. */
export type MonitoringConditions =
  Arrays.NonEmptyReadonlyArray<MonitoringCondition>;

interface MonitoringCondition {
  readonly name: string;
  readonly aggregate: MonitoringAggregate;
  readonly threshold: number;
}

/**
 * Monitoring records the triggering event’s conversation and the time it
 * raises the alert.
 */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The event registry holds its schema.
export const MonitoringAlertEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("monitoring.alert"),
  /** The deployment chooses this name for the signature. */
  signature: Schema.NonEmptyTrimmedString.pipe(Schema.brand("SignatureName")),
  /** Only message events supply a message ID. */
  msgId: Schema.optional(MsgId),
  /** Only per-client signatures identify a Client Agent. */
  client: Schema.optional(AgentCard),
  messageType: Schema.optional(MessageTypeRef),
  norm: Schema.optional(MessageTypeRef.fields.norm),
  /** Reports each value and its threshold at the triggering event. */
  reason: Schema.String,
});
/**
 * Monitoring raises one alert when a group reaches all the signature’s
 * thresholds. It can alert again only after at least one condition stops holding.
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
 * Pass all observations from one event together, in append order. The runner
 * checks thresholds at the event time and timestamps the alert with the
 * supplied current time. A group can raise another alert only after a
 * condition stops holding.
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
    const { conversationId, msgId, timestamp: observedAt } = first;
    const client = agentCardKey(first.client);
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
      const observation = {
        client,
        timestamp: observedAt,
        weight: weights[feature] ?? 0,
      };
      conditions.forEach(({ aggregate }) => {
        aggregate.add(observation);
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

interface GroupState {
  readonly conditions: MonitoringConditions;
  /**
   * Records whether all conditions held after the last observation. A
   * negative weight can expire and lift the count above threshold between
   * events. Expiration alone never triggers an alert.
   */
  isRaised: boolean;
}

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
  const value = Numbers.round(aggregate.valueAt(timestamp), 1);
  return `The ${name} is ${value}, and its threshold is ${Numbers.round(threshold, 1)}.`;
}
