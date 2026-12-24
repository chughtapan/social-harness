/** @file The features and signatures monitoring runs, and the settings that choose them. */

import { type Brand, Duration, Record, Schema } from "effect";
import type { AgentCard } from "../messages.js";
import type { MonitoringObservation } from "./observations.js";
import { messageTypeRef, type MessageTypeRef } from "../norms.js";

/**
 * Features measure a Client Agent’s activity across conversations or for a single message type.
 *
 * @category Features and signatures
 */
interface MonitoringKey {
  readonly client: AgentCard;
  readonly messageType?: MessageTypeRef;
}

/**
 * One value of a feature.
 *
 * @category Features and signatures
 */
interface MonitoringValue {
  /** What the value is about. */
  readonly key: MonitoringKey;
  /** The value just before this observation, after older entries expired. */
  readonly previous: number;
  readonly value: number;
}

/**
 * A measurement kept up to date from observations.
 *
 * @category Features and signatures
 */
interface MonitoringFeature {
  /**
   * Adds an observation. Returns the values it changed. Monitoring MUST pass
   * each observation once, in append order, to each feature a signature reads.
   */
  readonly observe: (
    observation: MonitoringObservation,
  ) => readonly MonitoringValue[];
}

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
  /** Why the signature raised the alert. */
  readonly reason: string;
}

/**
 * Reads features and decides when to raise an alert.
 *
 * @category Features and signatures
 */
interface MonitoringSignature {
  /** The features it reads. */
  readonly features: readonly MonitoringFeature[];
  /**
   * Returns a finding for each alert it raises, given what each of its features
   * returned for one observation. After the features observe an observation,
   * monitoring MUST evaluate each signature once, with the observation’s
   * timestamp and the values that signature’s features returned for the
   * observation.
   */
  readonly evaluate: (
    values: ReadonlyMap<MonitoringFeature, readonly MonitoringValue[]>,
    timestamp: number,
  ) => readonly MonitoringFinding[];
}

const WINDOW = Duration.toMillis("7 days");

/** The features a signature can read, by the name the settings give them. */
const features = {
  "client-conversation-load": clientConversationLoad,
  "client-message-type-load": clientMessageTypeLoad,
};

const level = Schema.Int.pipe(Schema.positive());

const signatureSetting = Schema.Union(
  Schema.Struct({
    type: Schema.Literal("threshold"),
    feature: Schema.Literal("client-conversation-load"),
    threshold: level,
  }),
  Schema.Struct({
    type: Schema.Literal("threshold"),
    feature: Schema.Literal("client-message-type-load"),
    messageType: messageTypeRef,
    threshold: level,
  }),
);

const signatureName = Schema.NonEmptyTrimmedString.pipe(
  Schema.brand("SignatureName"),
);

/**
 * The name a deployment assigns to a signature.
 *
 * @category Alert event
 */
export type SignatureName = Brand.Branded<string, "SignatureName">;

/** The `monitoring` settings: each signature under the name its alerts carry. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The settings file nests this schema.
export const monitoringSetting = Schema.Struct({
  signatures: Schema.Record({
    key: signatureName,
    value: signatureSetting,
  }),
});

/**
 * Builds the signatures of the settings. The function it returns takes each
 * observation in append order and returns what each signature found: it passes
 * the observation once to each feature, then evaluates each signature on what
 * its features returned.
 */
export function observer(setting: typeof monitoringSetting.Type) {
  const signatures = signaturesOf(setting);
  const used = new Set([...signatures.values()].flatMap((s) => s.features));
  return (observation: MonitoringObservation) => {
    const values = new Map(
      [...used].map((feature) => [feature, feature.observe(observation)]),
    );
    return [...signatures].flatMap(([signature, { evaluate }]) =>
      evaluate(values, observation.timestamp).map((finding) => ({
        signature,
        ...finding,
      })),
    );
  };
}

/** Builds the signatures of the settings. Signatures that name the same feature share it. */
function signaturesOf({ signatures }: typeof monitoringSetting.Type) {
  const built = new Map<keyof typeof features, MonitoringFeature>();
  return new Map(
    Record.toEntries(signatures).map(([name, setting]) => {
      const feature = built.get(setting.feature) ?? features[setting.feature]();
      built.set(setting.feature, feature);
      return [name, threshold(feature, setting)];
    }),
  );
}

/** A string that is the same for two keys about the same thing. */
function keyText({ client, messageType }: MonitoringKey): string {
  return JSON.stringify([
    client.clientId,
    client.userId,
    client.agentId,
    messageType?.norm,
    messageType?.type,
  ]);
}

/**
 * The number of conversations a client started in the past 7 days, whether
 * or not the firewall allowed their first messages.
 */
function clientConversationLoad(): MonitoringFeature {
  const count = recentCount();
  return {
    observe: ({ client, startsConversation, timestamp }) =>
      startsConversation ? [count({ client }, timestamp)] : [],
  };
}

/**
 * The number of allowed messages of each type in a client's conversations in
 * the past 7 days, whichever side sent them.
 */
function clientMessageTypeLoad(): MonitoringFeature {
  const count = recentCount();
  return {
    observe: (observation) =>
      observation.result === "blocked"
        ? []
        : observation.messageTypes.map((messageType) =>
            count(
              { client: observation.client, messageType },
              observation.timestamp,
            ),
          ),
  };
}

/** Counts what happened under each key in the past 7 days, in append order. */
function recentCount() {
  const times = new Map<string, number[]>();
  return (key: MonitoringKey, timestamp: number): MonitoringValue => {
    const text = keyText(key);
    const recent = times.get(text) ?? [];
    times.set(text, recent);
    const oldest = recent.findIndex((at) => timestamp - at < WINDOW);
    recent.splice(0, oldest === -1 ? recent.length : oldest);
    const previous = recent.length;
    const last = recent.at(-1);
    recent.push(timestamp);
    // Concurrent conversations can commit out of timestamp order.
    if (last !== undefined && timestamp < last) {
      recent.sort((a, b) => a - b);
    }
    return { key, previous, value: recent.length };
  };
}

/**
 * Raises an alert when a value reaches the setting's threshold, and again
 * only after the value has been below it. A setting that names a message type
 * reads only the values about it.
 */
function threshold(
  feature: MonitoringFeature,
  setting: typeof signatureSetting.Type,
): MonitoringSignature {
  const { threshold } = setting;
  const reads = ({ messageType }: MonitoringKey) =>
    !("messageType" in setting) ||
    (messageType?.norm === setting.messageType.norm &&
      messageType.type === setting.messageType.type);
  return {
    features: [feature],
    evaluate: (values) =>
      (values.get(feature) ?? [])
        .filter(
          ({ key, previous, value }) =>
            reads(key) && previous < threshold && value >= threshold,
        )
        .map(({ key, value }) => ({
          ...key,
          reason: `${value} reached the threshold of ${threshold}.`,
        })),
  };
}
