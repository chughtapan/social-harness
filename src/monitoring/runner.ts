/** @file Raises alerts and records further activity for each group of a signature. */

import { type Array as Arr, Number as Num, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import type { MonitoringAggregate } from "./aggregates.js";
import type {
  MonitoringFeature,
  MonitoringObservation,
} from "./observations.js";
import { BaseEvent } from "../events.js";
import { AgentCard, clientKey } from "../identity.js";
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
  Arr.NonEmptyReadonlyArray<MonitoringCondition>;

interface MonitoringCondition {
  readonly name: string;
  readonly aggregate: MonitoringAggregate;
  readonly threshold: number;
}

const signatureEventFields = {
  ...BaseEvent.fields,
  /** The deployment chooses this name for the signature. */
  signature: Schema.NonEmptyTrimmedString.pipe(Schema.brand("SignatureName")),
  /** Only message events supply a message ID. */
  msgId: Schema.optional(MsgId),
  /** Only per-client signatures identify a Client Agent. */
  client: Schema.optional(AgentCard),
  messageType: Schema.optional(MessageTypeRef),
  norm: Schema.optional(MessageTypeRef.fields.norm),
};

/** Monitoring records when the group first meets every condition. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The event registry holds its schema.
export const MonitoringAlertEvent = Schema.Struct({
  ...signatureEventFields,
  type: Schema.Literal("monitoring.alert"),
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

/** Records further activity while all the signature’s conditions hold. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The event registry holds its schema.
export const MonitoringSignatureActivityEvent = Schema.Struct({
  ...signatureEventFields,
  type: Schema.Literal("monitoring.signature-activity"),
});
/**
 * For a signature that reports further activity, monitoring records each
 * event with positive net weight while the group still meets every threshold.
 *
 * @category Monitoring events
 */
export type MonitoringSignatureActivityEvent =
  typeof MonitoringSignatureActivityEvent.Type;

declare module "../events.js" {
  interface EventTypes {
    readonly "monitoring.alert": MonitoringAlertEvent;
    readonly "monitoring.signature-activity": MonitoringSignatureActivityEvent;
  }
}

/**
 * Pass all observations from one event together, in append order. The runner
 * checks thresholds at the event time. A group can raise another alert only
 * after a condition stops holding. Supply the current time for new events
 * and omit it during replay.
 */
export function createSignatureRunner(
  name: MonitoringAlertEvent["signature"],
  signature: MonitoringSignature,
  recordActivity: boolean,
) {
  const { weights, messageType, norm, isPerClient } = signature;
  const groups = new Map<string, GroupState>();
  return (
    observations: readonly MonitoringObservation[],
    timestamp?: MonitoringAlertEvent["timestamp"],
  ): MonitoringAlertEvent | MonitoringSignatureActivityEvent | undefined => {
    const read = observations.filter(
      (each) => each.feature in weights && isAbout(each, signature),
    );
    const [first] = read;
    if (first === undefined) {
      return undefined;
    }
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
    let netWeight = 0;
    for (const { feature } of read) {
      const point = {
        client,
        timestamp: observedAt,
        weight: weights[feature] ?? 0,
      };
      netWeight += point.weight;
      conditions.forEach(({ aggregate }) => {
        aggregate.add(point);
      });
    }
    group.isRaised = holds();
    if (timestamp === undefined || !group.isRaised) {
      return undefined;
    }
    const fields = {
      signature: name,
      timestamp,
      conversationId,
      msgId,
      client: isPerClient ? first.client : undefined,
      messageType,
      norm,
    };
    if (!wasRaised) {
      return MonitoringAlertEvent.make({
        ...fields,
        type: "monitoring.alert",
        reason: conditions.map((each) => describe(each, observedAt)).join(" "),
      });
    }
    if (!recordActivity || netWeight <= 0) {
      return undefined;
    }
    return MonitoringSignatureActivityEvent.make({
      ...fields,
      type: "monitoring.signature-activity",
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
  const value = Num.round(aggregate.valueAt(timestamp), 1);
  return `The ${name} is ${value}, and its threshold is ${Num.round(threshold, 1)}.`;
}
