/** @file The signatures monitoring runs, and the settings that choose them. */

import {
  absurd,
  Duration,
  Number as Num,
  Record as Records,
  Schema,
} from "effect";
import type { AgentCard } from "../messages.js";
import type { MonitoringObservation } from "./observations.js";
import { MessageTypeRef } from "../norms/index.js";
import {
  abandonedInstances,
  allowedMessages,
  clientKey,
  completedInstances,
  endedInstances,
  startedConversations,
  startedInstances,
} from "./features.js";

/** One hour, in milliseconds. */
const HOUR = Duration.toMillis("1 hour");
/** How much weight an hour keeps in the usual rate an hour later. It halves in a day. */
const HOURLY_DECAY = 2 ** (-1 / 24);
/** How many times faster than the usual rate a surge drains. */
const DRAIN = 2;

/** The share of instances an abuser is assumed to abandon. */
const ABUSER_ABANDONMENT = 0.8;
/** The score at which the random walk is 99% sure of an abuser, at a 5% chance of a false one. */
const ABUSER_SCORE = Math.log(0.99 / 0.05);

const SignatureName = Schema.NonEmptyTrimmedString.pipe(
  Schema.brand("SignatureName"),
);

/**
 * The name a deployment assigns to a signature.
 *
 * @category Alert event
 */
export type SignatureName = typeof SignatureName.Type;

const threshold = Schema.Int.pipe(Schema.positive());
/** A signature counts what happened in this many hours before an observation. */
const windowHours = Schema.Positive;

/** One signature in the settings. */
const signatureSetting = Schema.Union(
  Schema.Struct({
    type: Schema.Literal("client-conversation-load"),
    windowHours,
    threshold,
  }),
  Schema.Struct({
    type: Schema.Literal(
      "client-message-type-load",
      "message-type-load",
      "message-type-clients",
    ),
    messageType: MessageTypeRef,
    windowHours,
    threshold,
  }),
  Schema.Struct({
    type: Schema.Literal("client-unfinished-instances"),
    norm: MessageTypeRef.fields.norm,
    windowHours,
    threshold,
  }),
  Schema.Struct({
    type: Schema.Literal(
      "message-type-load-surge",
      "message-type-clients-surge",
    ),
    messageType: MessageTypeRef,
    windowHours,
    threshold,
    /** The count below which the signature raises nothing. */
    baseThreshold: threshold,
  }),
  Schema.Struct({
    type: Schema.Literal("client-reputation"),
    /** The share of instances legitimate clients abandon. */
    usualAbandonment: Schema.Number.pipe(
      Schema.greaterThan(0),
      Schema.lessThan(ABUSER_ABANDONMENT),
    ),
  }),
);

type SignatureSetting = typeof signatureSetting.Type;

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
 * observation in append order and returns what the signatures found.
 */
export function createSignatureRunner(settings: SignatureSettings) {
  const signatures = Records.toEntries(settings).map(
    ([name, setting]) => [name, createSignature(setting)] as const,
  );
  return (observation: MonitoringObservation): readonly SignatureFinding[] => {
    const found: SignatureFinding[] = [];
    for (const [name, signature] of signatures) {
      const finding = signature(observation);
      if (finding !== undefined) {
        found.push({ signature: name, ...finding });
      }
    }
    return found;
  };
}

/** A finding with the name of the signature that made it. */
export interface SignatureFinding extends MonitoringFinding {
  readonly signature: SignatureName;
}

/**
 * Reads features and decides when to raise an alert. Given an observation, it
 * returns a finding if the observation raises one. Monitoring MUST give it
 * each observation once, in append order.
 *
 * @category Features and signatures
 */
type MonitoringSignature = (
  observation: MonitoringObservation,
) => MonitoringFinding | undefined;

function createSignature(setting: SignatureSetting): MonitoringSignature {
  switch (setting.type) {
    case "client-conversation-load": {
      const count = createCount(setting, "client", startedConversations());
      return thresholdSignature(setting, count);
    }
    case "client-message-type-load": {
      const messages = allowedMessages(setting.messageType);
      const count = createCount(setting, "client", messages);
      return thresholdSignature(setting, count);
    }
    case "client-unfinished-instances": {
      const started = startedInstances(setting.norm);
      const ended = endedInstances(setting.norm);
      const count = createCount(
        setting,
        "client",
        (observation) => started(observation) - ended(observation),
      );
      return thresholdSignature(setting, count);
    }
    case "client-reputation":
      return reputationSignature(setting);
    case "message-type-load":
    case "message-type-clients": {
      const messages = allowedMessages(setting.messageType);
      const total = setting.type === "message-type-load" ? sumOf : clientsOf;
      const count = createCount(setting, "server", messages, total);
      return thresholdSignature(setting, count);
    }
    case "message-type-load-surge":
    case "message-type-clients-surge": {
      const messages = allowedMessages(setting.messageType);
      const total =
        setting.type === "message-type-load-surge" ? sumOf : clientsOf;
      const count = createCount(setting, "server", messages, total);
      return surgeSignature(setting, count);
    }
    default:
      return absurd(setting);
  }
}

/** Returns a function that gives the count in the window at an observation, or nothing if `changeAt` gives 0. */
function createCount(
  setting: {
    readonly windowHours: number;
    readonly messageType?: MessageTypeRef;
  },
  /** Whether each client has its own count or the whole server has one. */
  scope: "client" | "server",
  changeAt: (observation: MonitoringObservation) => number,
  total: (changes: readonly Change[]) => number = sumOf,
) {
  const { windowHours: hours, messageType } = setting;
  const changesByScope = new Map<string, readonly Change[]>();
  return (observation: MonitoringObservation): Count | undefined => {
    const amount = changeAt(observation);
    if (amount === 0) {
      return undefined;
    }
    const { client, timestamp } = observation;
    const change = { client: clientKey(client), timestamp, amount };
    const key = scope === "client" ? change.client : scope;
    const earlier = (changesByScope.get(key) ?? []).filter(
      (each) => timestamp - each.timestamp < hours * HOUR,
    );
    const changes = [...earlier, change];
    changesByScope.set(key, changes);
    const about =
      scope === "client" ? { client, messageType } : { messageType };
    return { key, about, previous: total(earlier), value: total(changes) };
  };
}

/** A count just before and after an observation. */
interface Count {
  /** The same for two counts of the same client, or of the server. */
  readonly key: string;
  /** What a finding about the count names. */
  readonly about: Pick<MonitoringFinding, "client" | "messageType">;
  readonly previous: number;
  readonly value: number;
}

/** What one observation added to a count, or took from it when negative. */
interface Change {
  readonly client: string;
  readonly timestamp: number;
  readonly amount: number;
}

function sumOf(changes: readonly Change[]) {
  return Num.sumAll(changes.map(({ amount }) => amount));
}

function clientsOf(changes: readonly Change[]) {
  return new Set(changes.map(({ client }) => client)).size;
}

/** Raises an alert when a count reaches the threshold, and again only after the count has been below it. */
function thresholdSignature(
  { threshold: limit }: { readonly threshold: number },
  countAt: ReturnType<typeof createCount>,
): MonitoringSignature {
  /** The counts that were at the threshold when they last changed. */
  const reached = new Set<string>();
  return (observation) => {
    const count = countAt(observation);
    if (count === undefined) {
      return undefined;
    }
    const { key, about, previous, value } = count;
    const wasReached = reached.has(key) && previous >= limit;
    if (value < limit) {
      reached.delete(key);
      return undefined;
    }
    reached.add(key);
    const reason = `${value} reached the threshold of ${limit}.`;
    return wasReached ? undefined : { ...about, reason };
  };
}

/**
 * Raises an alert when a count rises much faster than usual (CUSUM). A sum
 * rises with the count and drains at twice the count's usual rate. The alert
 * is raised when the sum reaches the threshold while the count is at least
 * the base threshold, and again only after either has been below.
 */
function surgeSignature(
  {
    threshold: limit,
    baseThreshold,
  }: { readonly threshold: number; readonly baseThreshold: number },
  countAt: ReturnType<typeof createCount>,
): MonitoringSignature {
  const surge: Surge = { sum: 0, drainedTo: 0, usual: 0, recent: [0, 0, 0] };
  return (observation) => {
    const count = countAt(observation);
    if (count === undefined) {
      return undefined;
    }
    const { about, previous, value } = count;
    drain(surge, observation.timestamp);
    const wasReached = surge.sum >= limit && previous >= baseThreshold;
    surge.sum += value - previous;
    surge.recent[2] += value - previous;
    const isReached = surge.sum >= limit && value >= baseThreshold;
    const reason = `The count rose to ${value}, much faster than usual.`;
    return isReached && !wasReached ? { ...about, reason } : undefined;
  };
}

/** How far a count has risen above its usual rate. */
interface Surge {
  sum: number;
  /** The time up to which the sum has drained. */
  drainedTo: number;
  /** The usual rise in an hour: a moving average that leaves out the hours in `recent`. */
  usual: number;
  /** The rises of the current hour and the two before it, oldest first. */
  recent: [number, number, number];
}

/** Drains the sum up to `timestamp`, hour by hour, because the usual rise changes with each hour. */
function drain(surge: Surge, timestamp: number) {
  while (surge.drainedTo < timestamp) {
    const hourEnd = (Math.floor(surge.drainedTo / HOUR) + 1) * HOUR;
    const until = Math.min(hourEnd, timestamp);
    const hours = (until - surge.drainedTo) / HOUR;
    surge.sum = Math.max(0, surge.sum - DRAIN * surge.usual * hours);
    surge.drainedTo = until;
    if (until === hourEnd) {
      const [oldest, middle, latest] = surge.recent;
      surge.usual = surge.usual * HOURLY_DECAY + oldest * (1 - HOURLY_DECAY);
      surge.recent = [middle, latest, 0];
    }
  }
}

/**
 * Raises an alert when a client abandons far more instances than usual, the
 * Threshold Random Walk of port-scan detection. A client's score rises with
 * each instance it abandons and falls with each it completes. The alert is
 * raised when the score reaches that of an abuser, and again only after the
 * score has been below it.
 */
function reputationSignature({
  usualAbandonment,
}: {
  readonly usualAbandonment: number;
}): MonitoringSignature {
  const abandonedStep = Math.log(ABUSER_ABANDONMENT / usualAbandonment);
  const completedStep = Math.log(
    (1 - ABUSER_ABANDONMENT) / (1 - usualAbandonment),
  );
  const abandoned = abandonedInstances();
  const completed = completedInstances();
  const scores = new Map<string, number>();
  return (observation) => {
    const { client } = observation;
    const key = clientKey(client);
    const previous = scores.get(key) ?? 0;
    const raised = previous + abandonedStep * abandoned(observation);
    const highest = Math.min(ABUSER_SCORE, raised);
    const score = highest + completedStep * completed(observation);
    scores.set(key, Math.max(0, score));
    const reason = "The client abandons far more instances than usual.";
    return previous < ABUSER_SCORE && highest === ABUSER_SCORE
      ? { client, reason }
      : undefined;
  };
}
