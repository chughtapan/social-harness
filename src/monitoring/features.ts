/** @file The features a signature can read. Each measures the conversations of a Client Agent. */

import { Duration } from "effect";
import type { AgentCard } from "../messages.js";
import type { MessageTypeRef } from "../norms/index.js";
import type { MonitoringObservation } from "./observations.js";

/**
 * What a feature’s value is about: one Client Agent, or its use of one message type.
 *
 * @category Features and signatures
 */
export interface MonitoringSubject {
  readonly client: AgentCard;
  readonly messageType?: MessageTypeRef;
}

/**
 * One value of a feature.
 *
 * @category Features and signatures
 */
export interface MonitoringValue {
  /** What the value is about. */
  readonly subject: MonitoringSubject;
  /** The value just before this observation, after older entries expired. */
  readonly previous: number;
  readonly value: number;
}

/**
 * A measurement kept up to date from observations.
 *
 * @category Features and signatures
 */
export interface MonitoringFeature {
  /**
   * Adds an observation. Returns the values it changed. Monitoring MUST pass
   * each observation once, in append order, to each feature a signature reads.
   */
  readonly observe: (
    observation: MonitoringObservation,
  ) => readonly MonitoringValue[];
}

const WINDOW = Duration.toMillis("7 days");

/** The features a signature can read, by the name the settings give them. */
export const features = {
  "client-conversation-load": clientConversationLoad,
  "client-message-type-load": clientMessageTypeLoad,
};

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

/** Counts what happened for each subject in the past 7 days, in append order. */
function recentCount() {
  const times = new Map<string, number[]>();
  return (subject: MonitoringSubject, timestamp: number): MonitoringValue => {
    const text = subjectText(subject);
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
    return { subject, previous, value: recent.length };
  };
}

/** A string that is the same for two equal subjects. */
function subjectText({ client, messageType }: MonitoringSubject): string {
  return JSON.stringify([
    client.clientId,
    client.userId,
    client.agentId,
    messageType?.norm,
    messageType?.type,
  ]);
}
