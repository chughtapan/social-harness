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

type FeatureName = keyof typeof features;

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

/** SPIKE. What follows a signature's alert: a judge's question, and what a "real" answer triggers. */
const cascade = {
  /** The question the decision provider answers about the client's history. Without it the signature only alerts. */
  judge: Schema.optional(
    Schema.Struct({
      question: Schema.NonEmptyTrimmedString,
      /** The least probability of "real" that counts as real. */
      minimumProbability: Schema.optional(
        Schema.Number.pipe(Schema.between(0, 1)),
      ),
    }),
  ),
  onReal: Schema.optional(
    Schema.Struct({
      /** How many seconds the firewall blocks what the alert names. */
      blockSeconds: Schema.optional(
        Schema.Int.pipe(Schema.between(1, 31_536_000)),
      ),
      /** Whether the repair agent is asked for a change to the directory. */
      repair: Schema.optional(Schema.Boolean),
    }),
  ),
};

/** One signature in the settings. Each feature has a member, because each takes its own properties. */
const signatureSetting = Schema.Union(
  Schema.Struct({
    type: Schema.Literal("threshold"),
    feature: Schema.Literal("client-conversation-load"),
    threshold: level,
    ...cascade,
  }),
  Schema.Struct({
    type: Schema.Literal("threshold"),
    feature: Schema.Literal(
      "client-message-type-load",
      "client-unfinished-instances",
    ),
    messageType: MessageTypeRef,
    threshold: level,
    ...cascade,
  }),
);

type SignatureSetting = typeof signatureSetting.Type;

const SignatureName = Schema.NonEmptyTrimmedString.pipe(
  Schema.brand("SignatureName"),
);

/**
 * The name a deployment assigns to a signature.
 *
 * @category Alert event
 */
export type SignatureName = typeof SignatureName.Type;

/** Each signature under the name its alerts carry. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The settings loader decodes the signatures directory with this schema.
export const signatureSettings = Schema.Record({
  key: SignatureName,
  value: signatureSetting,
});

/** The decoded signatures of a deployment. */
export type SignatureSettings = typeof signatureSettings.Type;

/** A finding with the name of the signature that made it. */
interface SignatureFinding extends MonitoringFinding {
  readonly signature: SignatureName;
}

/**
 * Builds the signatures of the settings. The function it returns takes each
 * observation in append order and returns what each signature found: it passes
 * the observation once to each feature, then evaluates each signature on what
 * its features returned.
 */
export function signatureRunner(settings: SignatureSettings) {
  // Signatures that name the same feature share it.
  const builtFeatures = new Map<FeatureName, MonitoringFeature>();
  const signatures = new Map<SignatureName, MonitoringSignature>();
  for (const [name, signature] of Records.toEntries(settings)) {
    const featureName = signature.feature;
    const feature = builtFeatures.get(featureName) ?? features[featureName]();
    builtFeatures.set(featureName, feature);
    signatures.set(name, thresholdSignature(feature, signature));
  }
  const usedFeatures = new Set(builtFeatures.values());
  return (observation: MonitoringObservation) =>
    findingsAt(signatures, usedFeatures, observation);
}

function findingsAt(
  signatures: ReadonlyMap<SignatureName, MonitoringSignature>,
  usedFeatures: ReadonlySet<MonitoringFeature>,
  observation: MonitoringObservation,
) {
  const values = new Map<MonitoringFeature, readonly MonitoringValue[]>();
  for (const feature of usedFeatures) {
    const changed = feature.observe(observation);
    values.set(feature, changed);
  }

  const found: SignatureFinding[] = [];
  for (const [name, signature] of signatures) {
    const findings = signature.evaluate(values, observation.timestamp);
    for (const finding of findings) {
      found.push({ signature: name, ...finding });
    }
  }
  return found;
}

/**
 * Raises an alert when a value reaches the setting's threshold, and again
 * only after the value has been below it. A setting that names a message type
 * reads only the values about it.
 */
function thresholdSignature(
  feature: MonitoringFeature,
  setting: SignatureSetting,
): MonitoringSignature {
  return {
    features: [feature],
    evaluate: (values) => {
      const changed = values.get(feature) ?? [];
      return thresholdFindings(setting, changed);
    },
  };
}

function thresholdFindings(
  setting: SignatureSetting,
  changed: readonly MonitoringValue[],
) {
  const { threshold } = setting;
  const findings: MonitoringFinding[] = [];
  for (const { subject, previous, value } of changed) {
    const reachedThreshold = previous < threshold && value >= threshold;
    if (reachedThreshold && readsSubject(setting, subject)) {
      const reason = `${value} reached the threshold of ${threshold}.`;
      findings.push({ ...subject, reason });
    }
  }
  return findings;
}

/** Whether a signature with this setting reads the values about the subject. */
function readsSubject(
  setting: SignatureSetting,
  { messageType }: MonitoringSubject,
) {
  if (!("messageType" in setting)) {
    return true;
  }
  const { norm, type } = setting.messageType;
  return messageType?.norm === norm && messageType.type === type;
}
