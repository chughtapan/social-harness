/** @file The features and signatures monitoring runs, and the settings that choose them. */

import { Duration, Schema } from "effect";
import type { CheckedSubmission } from "../database.js";
import type { AgentCard } from "../messages.js";

/**
 * A stored message with its firewall result.
 *
 * @category Monitoring
 */
type MonitoringObservation = CheckedSubmission;

/**
 * One value of a feature.
 *
 * @category Monitoring
 */
interface MonitoringValue {
  /** The Client Agent the value is about. */
  readonly client: AgentCard;
  readonly value: number;
}

/**
 * A measurement kept up to date from observations.
 *
 * @category Monitoring
 */
interface MonitoringFeature {
  /** Adds an observation. Returns the values it changed. */
  readonly observe: (
    observation: MonitoringObservation,
  ) => readonly MonitoringValue[];
}

/**
 * The part of an alert a signature decides.
 *
 * @category Monitoring
 */
interface MonitoringFinding {
  /** The Client Agent the alert names. */
  readonly client: AgentCard;
  /** Why the signature raised the alert. */
  readonly reason: string;
}

/**
 * Reads features and decides when to raise an alert.
 *
 * @category Monitoring
 */
interface MonitoringSignature {
  /** The features it reads. */
  readonly features: readonly MonitoringFeature[];
  /** Returns a finding for each alert it raises, given what each of its features returned for one observation. */
  readonly evaluate: (
    values: ReadonlyMap<MonitoringFeature, readonly MonitoringValue[]>,
  ) => readonly MonitoringFinding[];
}

const WINDOW = Duration.toMillis("7 days");

/** The features a signature can read, by the name the settings give them. */
const features = {
  "client-conversation-load": clientConversationLoad,
};

/** The `monitoring` settings: each signature under the name its alerts carry. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The settings file nests this schema.
export const monitoringSetting = Schema.Struct({
  signatures: Schema.Record({
    key: Schema.NonEmptyTrimmedString,
    value: Schema.Struct({
      type: Schema.Literal("threshold"),
      feature: Schema.Literal("client-conversation-load"),
      threshold: Schema.Int.pipe(Schema.positive()),
    }),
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
      evaluate(values).map((finding) => ({ signature, ...finding })),
    );
  };
}

/** Builds the signatures of the settings. Signatures that name the same feature share it. */
function signaturesOf({ signatures }: typeof monitoringSetting.Type) {
  const built = new Map<keyof typeof features, MonitoringFeature>();
  return new Map(
    Object.entries(signatures).map(([name, setting]) => {
      const feature = built.get(setting.feature) ?? features[setting.feature]();
      built.set(setting.feature, feature);
      return [name, threshold(feature, setting.threshold)];
    }),
  );
}

/** A string that is the same for two cards that name the same Client Agent. */
function clientKey({ clientId, userId, agentId }: AgentCard): string {
  return JSON.stringify([clientId, userId, agentId]);
}

/**
 * The number of conversations a client started in the past 7 days, whether
 * or not the firewall allowed their first messages.
 */
function clientConversationLoad(): MonitoringFeature {
  const starts = new Map<string, readonly number[]>();
  return {
    observe: ({ client, startsConversation, timestamp }) => {
      if (!startsConversation) {
        return [];
      }
      const key = clientKey(client);
      const recent = [
        ...(starts.get(key) ?? []).filter((at) => timestamp - at < WINDOW),
        timestamp,
      ];
      starts.set(key, recent);
      return [{ client, value: recent.length }];
    },
  };
}

/**
 * Raises an alert when a client's value reaches `threshold`, and again only
 * after the value has been below it.
 */
function threshold(
  feature: MonitoringFeature,
  threshold: number,
): MonitoringSignature {
  const reached = new Set<string>();
  return {
    features: [feature],
    evaluate: (values) =>
      (values.get(feature) ?? []).flatMap(({ client, value }) => {
        const key = clientKey(client);
        if (value < threshold) {
          reached.delete(key);
          return [];
        }
        if (reached.has(key)) {
          return [];
        }
        reached.add(key);
        return [
          { client, reason: `${value} reached the threshold of ${threshold}.` },
        ];
      }),
  };
}
