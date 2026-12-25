/** @file The features a signature can read. */

import type { AgentCard } from "../messages.js";
import type { MessageTypeRef } from "../norms/index.js";
import type { MonitoringObservation } from "./observations.js";

/**
 * A count kept up to date from observations. It never falls.
 *
 * @category Features and signatures
 */
export interface MonitoringFeature {
  /**
   * Adds an observation. Returns the values it raised. Monitoring MUST pass
   * each observation once, in append order, to each feature a signature reads.
   */
  readonly observe: (
    observation: MonitoringObservation,
  ) => readonly MonitoringValue[];
}

/**
 * One value of a feature.
 *
 * @category Features and signatures
 */
export interface MonitoringValue {
  /** What the value is about. */
  readonly subject: MonitoringSubject;
  /** The value just before this observation. */
  readonly previous: number;
  readonly value: number;
}

/**
 * What a feature’s value is about.
 *
 * @category Features and signatures
 */
export interface MonitoringSubject {
  readonly client: AgentCard;
  readonly messageType?: MessageTypeRef;
  /** The name of a norm. */
  readonly norm?: MessageTypeRef["norm"];
}

/**
 * The conversations each client started, whether or not the firewall allowed
 * their first messages.
 */
export function startedConversations() {
  return createCounter(({ client, startsConversation }) =>
    startsConversation ? { subject: { client }, amount: 1 } : undefined,
  );
}

/** The allowed messages of each type in each client's conversations, whichever side sent them. */
export function allowedMessages() {
  return createCounter((observation) => {
    if (observation.result === "blocked" || !observation.messageType) {
      return undefined;
    }
    const { client, messageType } = observation;
    return { subject: { client, messageType }, amount: 1 };
  });
}

/** The instances of each norm that started in each client's conversations. */
export function startedInstances() {
  return instancesThat("startsInstance");
}

/** The instances of each norm that ended in each client's conversations. */
export function endedInstances() {
  return instancesThat("endsInstance");
}

function instancesThat(change: "startsInstance" | "endsInstance") {
  return createCounter((observation) => {
    if (observation.result === "blocked" || !observation[change]) {
      return undefined;
    }
    const { client, messageType } = observation;
    return { subject: { client, norm: messageType?.norm }, amount: 1 };
  });
}

/** A feature that counts what `increaseOf` finds in each observation. */
export function createCounter(
  increaseOf: (observation: MonitoringObservation) => Increase | undefined,
): MonitoringFeature {
  /** The values, by the key of their subject. */
  const values = new Map<string, number>();
  return {
    observe: (observation) => {
      const increase = increaseOf(observation);
      if (increase === undefined || increase.amount === 0) {
        return [];
      }
      const { subject, amount } = increase;
      const key = subjectKey(subject);
      const previous = values.get(key) ?? 0;
      const value = previous + amount;
      values.set(key, value);
      return [{ subject, previous, value }];
    },
  };
}

/** The subject an observation counts for, and by how much. */
interface Increase {
  readonly subject: MonitoringSubject;
  readonly amount: number;
}

/** A string that is the same for two equal subjects. */
export function subjectKey({
  client,
  messageType,
  norm,
}: Partial<MonitoringSubject>): string {
  return JSON.stringify([
    client?.clientId,
    client?.userId,
    client?.agentId,
    messageType?.norm,
    messageType?.type,
    norm,
  ]);
}
