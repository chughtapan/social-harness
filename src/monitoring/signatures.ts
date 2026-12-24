/** @file The signatures monitoring runs, and the settings that choose them and their features. */

import { Record as Records, Schema } from "effect";
import type { AgentCard } from "../messages.js";
import type { MonitoringObservation } from "./observations.js";
import { MessageTypeRef } from "../norms/index.js";
import {
  features,
  type MonitoringFeature,
  type MonitoringSubject,
  type MonitoringValue,
} from "./features.js";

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
   * timestamp and the values that every feature in use returned for the
   * observation. The signature reads those of its own features.
   */
  readonly evaluate: (
    values: ReadonlyMap<MonitoringFeature, readonly MonitoringValue[]>,
    timestamp: number,
  ) => readonly MonitoringFinding[];
}

const level = Schema.Int.pipe(Schema.positive());

/** One signature in the settings. Each feature has a member, because each takes its own properties. */
const signatureSetting = Schema.Union(
  Schema.Struct({
    type: Schema.Literal("threshold"),
    feature: Schema.Literal("client-conversation-load"),
    threshold: level,
  }),
  Schema.Struct({
    type: Schema.Literal("threshold"),
    feature: Schema.Literal(
      "client-message-type-load",
      "client-unfinished-instances",
    ),
    messageType: MessageTypeRef,
    threshold: level,
  }),
);

const SignatureName = Schema.NonEmptyTrimmedString.pipe(
  Schema.brand("SignatureName"),
);

/**
 * The name a deployment assigns to a signature.
 *
 * @category Alert event
 */
export type SignatureName = typeof SignatureName.Type;

/** The `monitoring` settings: each signature under the name its alerts carry. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The settings file nests this schema.
export const monitoringSetting = Schema.Struct({
  signatures: Schema.Record({
    key: SignatureName,
    value: signatureSetting,
  }),
});

/**
 * Builds the signatures of the settings. The function it returns takes each
 * observation in append order and returns what each signature found: it passes
 * the observation once to each feature, then evaluates each signature on what
 * its features returned.
 */
export function signatureRunner(setting: typeof monitoringSetting.Type) {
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
    Records.toEntries(signatures).map(([name, setting]) => {
      const feature = built.get(setting.feature) ?? features[setting.feature]();
      built.set(setting.feature, feature);
      return [name, thresholdSignature(feature, setting)];
    }),
  );
}

/**
 * Raises an alert when a value reaches the setting's threshold, and again
 * only after the value has been below it. A setting that names a message type
 * reads only the values about it.
 */
function thresholdSignature(
  feature: MonitoringFeature,
  setting: typeof signatureSetting.Type,
): MonitoringSignature {
  const { threshold } = setting;
  const reads = ({ messageType }: MonitoringSubject) =>
    !("messageType" in setting) ||
    (messageType?.norm === setting.messageType.norm &&
      messageType.type === setting.messageType.type);
  return {
    features: [feature],
    evaluate: (values) =>
      (values.get(feature) ?? [])
        .filter(
          ({ subject, previous, value }) =>
            reads(subject) && previous < threshold && value >= threshold,
        )
        .map(({ subject, value }) => ({
          ...subject,
          reason: `${value} reached the threshold of ${threshold}.`,
        })),
  };
}
