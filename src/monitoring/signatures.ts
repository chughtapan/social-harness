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
  subjectText,
} from "./features.js";
import { ABUSER_ABANDONMENT, clientReputation } from "./reputation.js";
import {
  addRise,
  conversationLoad,
  drain,
  newRunningSum,
} from "./usual-rate.js";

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

/** The threshold from each value of a feature up to the next, starting at 0. */
const levels = Schema.NonEmptyArray(
  Schema.Struct({ from: Schema.NonNegative, threshold: level }),
).pipe(
  Schema.filter((steps) =>
    steps.every(({ from }, index) => {
      const before = steps[index - 1];
      return before === undefined ? from === 0 : from > before.from;
    }),
  ),
);

/** A threshold for one client, which can depend on the client's reputation. */
const clientThreshold = Schema.Union(
  level,
  Schema.Struct({
    feature: Schema.Literal("client-reputation"),
    /** The share of instances legitimate clients abandon. */
    usualAbandonment: Schema.Number.pipe(
      Schema.greaterThan(0),
      Schema.lessThan(ABUSER_ABANDONMENT),
    ),
    levels,
  }),
);

/** A threshold for the whole server, which can depend on its load. */
const serverThreshold = Schema.Union(
  level,
  Schema.Struct({ feature: Schema.Literal("conversation-load"), levels }),
);

/** One signature in the settings. The members differ in the properties their type and features take. */
const signatureSetting = Schema.Union(
  Schema.Struct({
    type: Schema.Literal("threshold"),
    feature: Schema.Literal("client-conversation-load"),
    threshold: clientThreshold,
  }),
  Schema.Struct({
    type: Schema.Literal("threshold"),
    feature: Schema.Literal(
      "client-message-type-load",
      "client-unfinished-instances",
    ),
    messageType: MessageTypeRef,
    threshold: clientThreshold,
  }),
  Schema.Struct({
    type: Schema.Literal("threshold"),
    feature: Schema.Literal("message-type-clients", "message-type-load"),
    messageType: MessageTypeRef,
    threshold: serverThreshold,
  }),
  Schema.Struct({
    type: Schema.Literal("cusum"),
    feature: Schema.Literal("message-type-clients", "message-type-load"),
    messageType: MessageTypeRef,
    threshold: level,
    /** The value of the feature below which the signature raises nothing. */
    baseThreshold: level,
  }),
);

type SignatureSetting = typeof signatureSetting.Type;
type ThresholdSetting = Extract<
  SignatureSetting,
  { readonly type: "threshold" }
>;
type VaryingThreshold = Exclude<ThresholdSetting["threshold"], number>;
type CusumSetting = Extract<SignatureSetting, { readonly type: "cusum" }>;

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
  // Signatures that read the same feature share it.
  const builtFeatures = new Map<string, MonitoringFeature>();
  const shared = (setting: FeatureSetting) => {
    const key = JSON.stringify([setting.feature, setting.usualAbandonment]);
    const feature = builtFeatures.get(key) ?? buildFeature(setting);
    builtFeatures.set(key, feature);
    return feature;
  };
  const signatures = new Map<SignatureName, MonitoringSignature>();
  for (const [name, setting] of Records.toEntries(settings)) {
    const signature =
      setting.type === "cusum"
        ? cusumSignature(shared(setting), setting)
        : thresholdSignature(setting, shared);
    signatures.set(name, signature);
  }
  const usedFeatures = new Set(builtFeatures.values());
  return (observation: MonitoringObservation) =>
    findingsAt(signatures, usedFeatures, observation);
}

/** What a setting says of a feature it names. */
type FeatureSetting = (SignatureSetting | VaryingThreshold) & {
  readonly usualAbandonment?: number;
};

function buildFeature(setting: FeatureSetting): MonitoringFeature {
  if (setting.feature === "client-reputation") {
    return clientReputation(setting.usualAbandonment);
  }
  if (setting.feature === "conversation-load") {
    return conversationLoad();
  }
  return features[setting.feature]();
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
  setting: ThresholdSetting,
  shared: (setting: FeatureSetting) => MonitoringFeature,
): MonitoringSignature {
  const feature = shared(setting);
  const followed =
    typeof setting.threshold === "number"
      ? undefined
      : shared(setting.threshold);
  /** The subjects whose last value was at its threshold. */
  const reached = new Set<string>();
  return {
    features: followed === undefined ? [feature] : [feature, followed],
    evaluate: (values) => {
      const changed = values.get(feature) ?? [];
      const [current] = (followed && values.get(followed)) ?? [];
      const threshold = thresholdAt(setting.threshold, current?.value ?? 0);
      return thresholdFindings(setting, threshold, reached, changed);
    },
  };
}

/** The threshold when the feature it depends on has this value. */
function thresholdAt(threshold: number | VaryingThreshold, value: number) {
  if (typeof threshold === "number") {
    return threshold;
  }
  const { levels: steps } = threshold;
  const current = steps.filter(({ from }) => from <= value).at(-1) ?? steps[0];
  return current.threshold;
}

function thresholdFindings(
  setting: ThresholdSetting,
  threshold: number,
  reached: Set<string>,
  changed: readonly MonitoringValue[],
) {
  const findings: MonitoringFinding[] = [];
  for (const { subject, previous, value } of changed) {
    if (!readsSubject(setting, subject)) {
      continue;
    }
    const text = subjectText(subject);
    const wasReached = reached.has(text) && previous >= threshold;
    if (value < threshold) {
      reached.delete(text);
      continue;
    }
    reached.add(text);
    if (!wasReached) {
      const reason = `${value} reached the threshold of ${threshold}.`;
      findings.push({ ...subject, reason });
    }
  }
  return findings;
}

/**
 * Raises an alert when the running sum (CUSUM) of a value's rises reaches the
 * setting's threshold while the value is at least its base threshold, and again
 * only after either has been below.
 */
function cusumSignature(
  feature: MonitoringFeature,
  setting: CusumSetting,
): MonitoringSignature {
  const running = newRunningSum();
  return {
    features: [feature],
    evaluate: (values, timestamp) => {
      const changed = values.get(feature) ?? [];
      return cusumFindings(running, setting, changed, timestamp);
    },
  };
}

function cusumFindings(
  running: ReturnType<typeof newRunningSum>,
  setting: CusumSetting,
  changed: readonly MonitoringValue[],
  timestamp: number,
) {
  const { threshold, baseThreshold } = setting;
  const findings: MonitoringFinding[] = [];
  for (const { subject, previous, value } of changed) {
    if (!readsSubject(setting, subject)) {
      continue;
    }
    drain(running, timestamp);
    const wasReached = running.sum >= threshold && previous >= baseThreshold;
    addRise(running, value - previous);
    const isReached = running.sum >= threshold && value >= baseThreshold;
    if (isReached && !wasReached) {
      const reason = `The running sum reached the threshold of ${threshold}, with ${value} in the last hour.`;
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
