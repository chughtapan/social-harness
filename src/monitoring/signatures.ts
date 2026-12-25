/**
 * @file The signatures monitoring runs, and the settings that choose them and
 * their features. Start at {@link createSignatureRunner}; {@link signatureSettings}
 * is the schema of the settings.
 */

import { Duration, Number as Num, Record as Records, Schema } from "effect";
import type { AgentCard } from "../messages.js";
import type { MonitoringObservation } from "./observations.js";
import { MessageTypeRef } from "../norms/index.js";
import {
  allowedMessages,
  endedInstances,
  type MonitoringFeature,
  type MonitoringValue,
  startedConversations,
  startedInstances,
  subjectKey,
} from "./features.js";
import {
  abandonedInstances,
  ABUSER_ABANDONMENT,
  completedInstances,
  createReputation,
} from "./reputation.js";
import { addIncrease, createRunningSum, drain } from "./usual-rate.js";

const SignatureName = Schema.NonEmptyTrimmedString.pipe(
  Schema.brand("SignatureName"),
);

/**
 * The name a deployment assigns to a signature.
 *
 * @category Alert event
 */
export type SignatureName = typeof SignatureName.Type;

const wholeNumber = Schema.Int.pipe(Schema.positive());

/** The threshold from each value of a feature up to the next, starting at 0. */
const thresholdLevels = Schema.NonEmptyArray(
  Schema.Struct({ from: Schema.NonNegative, threshold: wholeNumber }),
).pipe(
  Schema.filter((levels) =>
    levels.every(({ from }, index) => {
      const before = levels[index - 1];
      return before === undefined ? from === 0 : from > before.from;
    }),
  ),
);

/** A threshold that depends on the client's reputation. */
const reputationThreshold = Schema.Struct({
  /** The share of instances legitimate clients abandon. */
  usualAbandonment: Schema.Number.pipe(
    Schema.greaterThan(0),
    Schema.lessThan(ABUSER_ABANDONMENT),
  ),
  levels: thresholdLevels,
});

/** A threshold that depends on the usual number of conversations clients start in an hour. */
const loadThreshold = Schema.Struct({ levels: thresholdLevels });

/** A threshold for the running sum (CUSUM) of a count's increases. */
const runningSumThreshold = Schema.Struct({
  runningSum: wholeNumber,
  /** The count below which the signature raises nothing. */
  baseThreshold: wholeNumber,
});

/** What every signature that counts for each client takes. */
const clientSetting = {
  /** The signature counts what happened in this many hours before an observation. */
  windowHours: Schema.Positive,
  threshold: Schema.Union(wholeNumber, reputationThreshold),
};

/** One signature in the settings. */
const signatureSetting = Schema.Union(
  Schema.Struct({
    type: Schema.Literal("client-conversation-load"),
    ...clientSetting,
  }),
  Schema.Struct({
    type: Schema.Literal("client-message-type-load"),
    messageType: MessageTypeRef,
    ...clientSetting,
  }),
  Schema.Struct({
    type: Schema.Literal("client-unfinished-instances"),
    norm: MessageTypeRef.fields.norm,
    ...clientSetting,
  }),
  Schema.Struct({
    type: Schema.Literal("message-type-clients", "message-type-load"),
    messageType: MessageTypeRef,
    windowHours: clientSetting.windowHours,
    threshold: Schema.Union(wholeNumber, loadThreshold, runningSumThreshold),
  }),
);

type SignatureSetting = typeof signatureSetting.Type;
type RunningSumThreshold = typeof runningSumThreshold.Type;
type CountThreshold = Exclude<
  SignatureSetting["threshold"],
  RunningSumThreshold
>;
type ThresholdLevels = typeof thresholdLevels.Type;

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
  /** Why the signature raised the alert. */
  readonly reason: string;
}

/**
 * Builds the signatures of the settings. The function it returns takes each
 * observation in append order and returns what each signature found: it passes
 * the observation once to each feature in use, then evaluates each signature on
 * what its features returned.
 */
export function createSignatureRunner(settings: SignatureSettings) {
  const features: Features = {
    startedConversations: startedConversations(),
    allowedMessages: allowedMessages(),
    startedInstances: startedInstances(),
    endedInstances: endedInstances(),
    abandonedInstances: abandonedInstances(),
    completedInstances: completedInstances(),
  };
  const signatures = new Map<SignatureName, MonitoringSignature>();
  for (const [name, setting] of Records.toEntries(settings)) {
    signatures.set(name, createSignature(setting, features));
  }
  const usedFeatures = new Set(
    [...signatures.values()].flatMap((signature) => signature.features),
  );
  return (observation: MonitoringObservation) =>
    evaluateSignatures(signatures, usedFeatures, observation);
}

/** The features signatures read. */
interface Features {
  readonly startedConversations: MonitoringFeature;
  readonly allowedMessages: MonitoringFeature;
  readonly startedInstances: MonitoringFeature;
  readonly endedInstances: MonitoringFeature;
  readonly abandonedInstances: MonitoringFeature;
  readonly completedInstances: MonitoringFeature;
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

type FeatureValues = Parameters<MonitoringSignature["evaluate"]>[0];

function createSignature(
  setting: SignatureSetting,
  features: Features,
): MonitoringSignature {
  const { threshold } = setting;
  const count = createWindowCount(setting, features);
  if (typeof threshold === "object" && "runningSum" in threshold) {
    return createRunningSumSignature(count, threshold);
  }
  return createThresholdSignature(count, createThreshold(threshold, features));
}

/**
 * Follows what a signature with this setting counts in its window. The
 * function `update` returns the count at an observation, or nothing if the
 * observation raised none of the features about the setting's message type or
 * norm.
 */
function createWindowCount(setting: SignatureSetting, features: Features) {
  const window = Duration.toMillis(Duration.hours(setting.windowHours));
  const { added, subtracted, isPerClient, total, ...about } = countedFeatures(
    setting,
    features,
  );
  const recentIncreases = new Map<string, readonly TimedIncrease[]>();
  const aboutKey = subjectKey(about);
  const isCounted = ({ subject }: MonitoringValue) =>
    subjectKey({ ...subject, client: undefined }) === aboutKey;
  return {
    features: [...added, ...subtracted],
    update: (
      values: FeatureValues,
      timestamp: number,
    ): WindowCount | undefined => {
      const valuesOf = (counted: readonly MonitoringFeature[]) =>
        counted.flatMap((each) => values.get(each) ?? []).filter(isCounted);
      const rose = valuesOf(added);
      const fell = valuesOf(subtracted);
      const client = [...rose, ...fell].at(0)?.subject.client;
      if (client === undefined) {
        return undefined;
      }
      const clientKey = subjectKey({ client });
      const key = isPerClient ? clientKey : "";
      const recent = (recentIncreases.get(key) ?? []).filter(
        (increase) => timestamp - increase.timestamp < window,
      );
      const amount = increaseOf(rose) - increaseOf(fell);
      const increases = [...recent, { client: clientKey, timestamp, amount }];
      recentIncreases.set(key, increases);
      const { messageType } = about;
      const subject = isPerClient ? { client, messageType } : { messageType };
      return { subject, previous: total(recent), value: total(increases) };
    },
  };
}

/** What a signature counts, and the features it reads for that. */
type SignatureCount = ReturnType<typeof createWindowCount>;

/** A count before and after an observation, without what is no longer in the window. */
interface WindowCount {
  /** What a finding about the count names. */
  readonly subject: Pick<MonitoringFinding, "client" | "messageType">;
  readonly previous: number;
  readonly value: number;
}

/** What one observation added to a count, or took from it when negative. */
interface TimedIncrease {
  readonly client: string;
  readonly timestamp: number;
  readonly amount: number;
}

/** What a setting counts: the increases of some features less those of others, for each client or for all together. */
function countedFeatures(setting: SignatureSetting, features: Features) {
  if (setting.type === "client-unfinished-instances") {
    return {
      added: [features.startedInstances],
      subtracted: [features.endedInstances],
      isPerClient: true,
      total: sumOf,
      norm: setting.norm,
    };
  }
  if (setting.type === "client-conversation-load") {
    const added = [features.startedConversations];
    return { added, subtracted: [], isPerClient: true, total: sumOf };
  }
  return {
    added: [features.allowedMessages],
    subtracted: [],
    isPerClient: setting.type === "client-message-type-load",
    total: setting.type === "message-type-clients" ? clientsOf : sumOf,
    messageType: setting.messageType,
  };
}

function increaseOf(values: readonly MonitoringValue[]) {
  return Num.sumAll(values.map(({ previous, value }) => value - previous));
}

function sumOf(increases: readonly TimedIncrease[]) {
  return Num.sumAll(increases.map(({ amount }) => amount));
}

function clientsOf(increases: readonly TimedIncrease[]) {
  return new Set(increases.map(({ client }) => client)).size;
}

/** Raises an alert when the count reaches the threshold, and again only after the count has been below it. */
function createThresholdSignature(
  count: SignatureCount,
  threshold: Threshold,
): MonitoringSignature {
  /** The subjects whose last count was at its threshold. */
  const reached = new Set<string>();
  return {
    features: [...count.features, ...threshold.features],
    evaluate: (values, timestamp) => {
      const counted = count.update(values, timestamp);
      const current = threshold.update(
        values,
        timestamp,
        counted?.subject.client,
      );
      return counted === undefined
        ? []
        : thresholdFindings(reached, current, counted);
    },
  };
}

function createThreshold(
  threshold: CountThreshold,
  features: Features,
): Threshold {
  if (typeof threshold === "number") {
    return { features: [], update: () => threshold };
  }
  return "usualAbandonment" in threshold
    ? createReputationThreshold(threshold, features)
    : createLoadThreshold(threshold.levels, features);
}

/** A threshold, and the features it depends on. */
interface Threshold {
  readonly features: readonly MonitoringFeature[];
  /** Returns the threshold for the client, or for the server. The signature calls it once for each observation. */
  readonly update: (
    values: FeatureValues,
    timestamp: number,
    client?: AgentCard,
  ) => number;
}

/** The threshold for the usual number of conversations clients start in an hour across the server. */
function createLoadThreshold(
  levels: ThresholdLevels,
  { startedConversations: started }: Features,
): Threshold {
  const running = createRunningSum();
  return {
    features: [started],
    update: (values, timestamp) => {
      drain(running, timestamp);
      addIncrease(running, increaseOf(values.get(started) ?? []));
      return thresholdAt(levels, running.usualRate.average);
    },
  };
}

/** The threshold for the client's reputation. */
function createReputationThreshold(
  { usualAbandonment, levels }: typeof reputationThreshold.Type,
  { abandonedInstances: abandoned, completedInstances: completed }: Features,
): Threshold {
  const reputation = createReputation(usualAbandonment);
  return {
    features: [abandoned, completed],
    update: (values, ...[, client]) => {
      reputation.update(values.get(abandoned), values.get(completed));
      return thresholdAt(levels, client ? reputation.scoreOf(client) : 0);
    },
  };
}

/** The threshold from the last step that starts at or below the value. */
function thresholdAt(levels: ThresholdLevels, value: number) {
  const current =
    levels.filter(({ from }) => from <= value).at(-1) ?? levels[0];
  return current.threshold;
}

function thresholdFindings(
  reached: Set<string>,
  threshold: number,
  { subject, previous, value }: WindowCount,
): readonly MonitoringFinding[] {
  const key = subjectKey(subject);
  const wasReached = reached.has(key) && previous >= threshold;
  if (value < threshold) {
    reached.delete(key);
    return [];
  }
  reached.add(key);
  const reason = `${value} reached the threshold of ${threshold}.`;
  return wasReached ? [] : [{ ...subject, reason }];
}

/**
 * Raises an alert when the running sum of the count's increases reaches its
 * threshold while the count is at least its base threshold, and again only
 * after either has been below.
 */
function createRunningSumSignature(
  count: SignatureCount,
  { runningSum: threshold, baseThreshold }: RunningSumThreshold,
): MonitoringSignature {
  const running = createRunningSum();
  return {
    features: count.features,
    evaluate: (values, timestamp) => {
      const counted = count.update(values, timestamp);
      if (counted === undefined) {
        return [];
      }
      const { subject, previous, value } = counted;
      drain(running, timestamp);
      const wasReached = running.sum >= threshold && previous >= baseThreshold;
      addIncrease(running, value - previous);
      const isReached = running.sum >= threshold && value >= baseThreshold;
      const reason = `The running sum reached the threshold of ${threshold}, with a count of ${value}.`;
      return isReached && !wasReached ? [{ ...subject, reason }] : [];
    },
  };
}

function evaluateSignatures(
  signatures: ReadonlyMap<SignatureName, MonitoringSignature>,
  usedFeatures: ReadonlySet<MonitoringFeature>,
  observation: MonitoringObservation,
): readonly SignatureFinding[] {
  const values = new Map<MonitoringFeature, readonly MonitoringValue[]>();
  for (const feature of usedFeatures) {
    const raised = feature.observe(observation);
    values.set(feature, raised);
  }
  return [...signatures].flatMap(([signature, { evaluate }]) =>
    evaluate(values, observation.timestamp).map((finding) => ({
      signature,
      ...finding,
    })),
  );
}

/** A finding with the name of the signature that made it. */
export interface SignatureFinding extends MonitoringFinding {
  readonly signature: SignatureName;
}
