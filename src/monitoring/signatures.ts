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
  subjectText,
} from "./features.js";
import {
  abandonedInstances,
  ABUSER_ABANDONMENT,
  clientReputation,
  completedInstances,
} from "./reputation.js";
import { addRise, drain, newRunningSum } from "./usual-rate.js";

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
    const signature =
      setting.type === "cusum"
        ? cusumSignature(setting, features)
        : thresholdSignature(setting, features);
    signatures.set(name, signature);
  }
  const usedFeatures = new Set(
    [...signatures.values()].flatMap((signature) => signature.features),
  );
  return (observation: MonitoringObservation) =>
    findingsAt(signatures, usedFeatures, observation);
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

/**
 * Raises an alert when the count reaches the setting's threshold, and again
 * only after the count has been below it.
 */
function thresholdSignature(
  setting: ThresholdSetting,
  features: Features,
): MonitoringSignature {
  const count = windowCount(setting, features);
  const threshold = thresholdOf(setting, features);
  /** The subjects whose last count was at its threshold. */
  const reached = new Set<string>();
  return {
    features: [...count.features, ...threshold.features],
    evaluate: (values, timestamp) => {
      const change = count.changeAt(values, timestamp);
      const current = threshold.at(values, timestamp, change?.subject.client);
      return change === undefined
        ? []
        : thresholdFindings(reached, current, change);
    },
  };
}

/**
 * Follows what a signature with this setting counts in its window. The
 * function `changeAt` returns the change at an observation, or nothing if the
 * observation raised none of the features about the setting's message type or
 * norm.
 */
function windowCount(setting: SignatureSetting, features: Features) {
  const window = Duration.toMillis(Duration.hours(setting.windowHours));
  const { rising, falling, isPerClient, total, ...about } = countedBy(
    setting,
    features,
  );
  const recentRises = new Map<string, readonly CountedRise[]>();
  const aboutText = subjectText(about);
  const isCounted = ({ subject }: MonitoringValue) =>
    subjectText({ ...subject, client: undefined }) === aboutText;
  return {
    features: [...rising, ...falling],
    changeAt: (
      values: FeatureValues,
      timestamp: number,
    ): CountChange | undefined => {
      const valuesOf = (counted: readonly MonitoringFeature[]) =>
        counted.flatMap((each) => values.get(each) ?? []).filter(isCounted);
      const rose = valuesOf(rising);
      const fell = valuesOf(falling);
      const client = [...rose, ...fell].at(0)?.subject.client;
      if (client === undefined) {
        return undefined;
      }
      const clientText = subjectText({ client });
      const text = isPerClient ? clientText : "";
      const recent = (recentRises.get(text) ?? []).filter(
        (rise) => timestamp - rise.timestamp < window,
      );
      const by = riseOf(rose) - riseOf(fell);
      const rises = [...recent, { client: clientText, timestamp, by }];
      recentRises.set(text, rises);
      const { messageType } = about;
      const subject = isPerClient ? { client, messageType } : { messageType };
      return { subject, previous: total(recent), value: total(rises) };
    },
  };
}

/** A count before and after an observation, without what is no longer in the window. */
interface CountChange {
  /** What a finding about the count names. */
  readonly subject: Pick<MonitoringFinding, "client" | "messageType">;
  readonly previous: number;
  readonly value: number;
}

/** What one observation added to a count, or took from it when negative. */
interface CountedRise {
  readonly client: string;
  readonly timestamp: number;
  readonly by: number;
}

/** What a setting counts: the rises of some features less those of others, for each client or for all together. */
function countedBy(setting: SignatureSetting, features: Features) {
  if (setting.type === "unfinished-instances") {
    return {
      rising: [features.startedInstances],
      falling: [features.endedInstances],
      isPerClient: true,
      total: sumOf,
      norm: setting.norm,
    };
  }
  const { feature } = setting;
  if (feature === "client-conversation-load") {
    const rising = [features.startedConversations];
    return { rising, falling: [], isPerClient: true, total: sumOf };
  }
  return {
    rising: [features.allowedMessages],
    falling: [],
    isPerClient: feature === "client-message-type-load",
    total: feature === "message-type-clients" ? clientsOf : sumOf,
    messageType: setting.messageType,
  };
}

function riseOf(values: readonly MonitoringValue[]) {
  return Num.sumAll(values.map(({ previous, value }) => value - previous));
}

function sumOf(rises: readonly CountedRise[]) {
  return Num.sumAll(rises.map(({ by }) => by));
}

function clientsOf(rises: readonly CountedRise[]) {
  return new Set(rises.map(({ client }) => client)).size;
}

function thresholdOf(
  { threshold }: ThresholdSetting,
  features: Features,
): CurrentThreshold {
  if (typeof threshold === "number") {
    return { features: [], at: () => threshold };
  }
  const { levels: steps } = threshold;
  return threshold.feature === "conversation-load"
    ? thresholdForLoad(steps, features)
    : thresholdForReputation(steps, threshold.usualAbandonment, features);
}

/** A threshold, and the features it depends on. */
interface CurrentThreshold {
  readonly features: readonly MonitoringFeature[];
  /** Returns the threshold for the client, or for the server. The signature calls it once for each observation. */
  readonly at: (
    values: FeatureValues,
    timestamp: number,
    client?: AgentCard,
  ) => number;
}

/** The threshold for the usual number of conversations clients start in an hour across the server. */
function thresholdForLoad(
  steps: ThresholdLevels,
  { startedConversations: started }: Features,
): CurrentThreshold {
  const running = newRunningSum();
  return {
    features: [started],
    at: (values, timestamp) => {
      drain(running, timestamp);
      addRise(running, riseOf(values.get(started) ?? []));
      return levelAt(steps, running.rises.average);
    },
  };
}

/** The threshold for the client's reputation. */
function thresholdForReputation(
  steps: ThresholdLevels,
  usualAbandonment: number,
  { abandonedInstances: abandoned, completedInstances: completed }: Features,
): CurrentThreshold {
  const reputation = clientReputation(usualAbandonment);
  return {
    features: [abandoned, completed],
    at: (values, ...[, client]) => {
      reputation.update(values.get(abandoned), values.get(completed));
      return levelAt(steps, client ? reputation.scoreOf(client) : 0);
    },
  };
}

/** The threshold from the last step that starts at or below the value. */
function levelAt(steps: ThresholdLevels, value: number) {
  const current = steps.filter(({ from }) => from <= value).at(-1) ?? steps[0];
  return current.threshold;
}

function thresholdFindings(
  reached: Set<string>,
  threshold: number,
  { subject, previous, value }: CountChange,
): readonly MonitoringFinding[] {
  const text = subjectText(subject);
  const wasReached = reached.has(text) && previous >= threshold;
  if (value < threshold) {
    reached.delete(text);
    return [];
  }
  reached.add(text);
  const reason = `${value} reached the threshold of ${threshold}.`;
  return wasReached ? [] : [{ ...subject, reason }];
}

/**
 * Raises an alert when the running sum (CUSUM) of a count's rises reaches the
 * setting's threshold while the count is at least its base threshold, and again
 * only after either has been below.
 */
function cusumSignature(
  setting: CusumSetting,
  features: Features,
): MonitoringSignature {
  const { threshold, baseThreshold } = setting;
  const count = windowCount(setting, features);
  const running = newRunningSum();
  return {
    features: count.features,
    evaluate: (values, timestamp) => {
      const change = count.changeAt(values, timestamp);
      if (change === undefined) {
        return [];
      }
      const { subject, previous, value } = change;
      drain(running, timestamp);
      const wasReached = running.sum >= threshold && previous >= baseThreshold;
      addRise(running, value - previous);
      const isReached = running.sum >= threshold && value >= baseThreshold;
      const reason = `The running sum reached the threshold of ${threshold}, with a count of ${value}.`;
      return isReached && !wasReached ? [{ ...subject, reason }] : [];
    },
  };
}

function findingsAt(
  signatures: ReadonlyMap<SignatureName, MonitoringSignature>,
  usedFeatures: ReadonlySet<MonitoringFeature>,
  observation: MonitoringObservation,
) {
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

const SignatureName = Schema.NonEmptyTrimmedString.pipe(
  Schema.brand("SignatureName"),
);

/**
 * The name a deployment assigns to a signature.
 *
 * @category Alert event
 */
export type SignatureName = typeof SignatureName.Type;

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

/** A signature counts what happened in this many hours before an observation. */
const windowHours = Schema.Positive;

/** One signature in the settings. The members differ in the properties their type and features take. */
const signatureSetting = Schema.Union(
  Schema.Struct({
    type: Schema.Literal("threshold"),
    feature: Schema.Literal("client-conversation-load"),
    windowHours,
    threshold: clientThreshold,
  }),
  Schema.Struct({
    type: Schema.Literal("threshold"),
    feature: Schema.Literal("client-message-type-load"),
    messageType: MessageTypeRef,
    windowHours,
    threshold: clientThreshold,
  }),
  Schema.Struct({
    type: Schema.Literal("unfinished-instances"),
    norm: MessageTypeRef.fields.norm,
    windowHours,
    threshold: clientThreshold,
  }),
  Schema.Struct({
    type: Schema.Literal("threshold"),
    feature: Schema.Literal("message-type-clients", "message-type-load"),
    messageType: MessageTypeRef,
    windowHours,
    threshold: serverThreshold,
  }),
  Schema.Struct({
    type: Schema.Literal("cusum"),
    feature: Schema.Literal("message-type-clients", "message-type-load"),
    messageType: MessageTypeRef,
    windowHours,
    threshold: level,
    /** The count below which the signature raises nothing. */
    baseThreshold: level,
  }),
);

type SignatureSetting = typeof signatureSetting.Type;
type CusumSetting = Extract<SignatureSetting, { readonly type: "cusum" }>;
type ThresholdSetting = Exclude<SignatureSetting, CusumSetting>;
type ThresholdLevels = Exclude<ThresholdSetting["threshold"], number>["levels"];

/** Each signature under the name its alerts carry. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The settings loader decodes the signatures directory with this schema.
export const signatureSettings = Schema.Record({
  key: SignatureName,
  value: signatureSetting,
});

/** The decoded signatures of a deployment. */
export type SignatureSettings = typeof signatureSettings.Type;
