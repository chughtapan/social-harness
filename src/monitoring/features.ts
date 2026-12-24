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
  "client-unfinished-instances": clientUnfinishedInstances,
};

/**
 * The number of conversations a client started in the past 7 days, whether
 * or not the firewall allowed their first messages.
 */
function clientConversationLoad(): MonitoringFeature {
  const count = recentCount();
  return {
    observe: ({ client, startsConversation, timestamp }) =>
      startsConversation ? [count.add({ client }, timestamp)] : [],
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
            count.add(
              { client: observation.client, messageType },
              observation.timestamp,
            ),
          ),
  };
}

/**
 * The number of instances in a client's conversations that a message of each
 * type started in the past 7 days and no message has ended. A conversation
 * has at most one active instance of a norm.
 */
function clientUnfinishedInstances(): MonitoringFeature {
  const count = recentCount();
  const active = new Map<string, [MonitoringSubject, number]>();
  return {
    observe: (observation) => {
      if (
        observation.result === "blocked" ||
        observation.startsInstance === observation.endsInstance
      ) {
        return [];
      }
      const { client, conversationId, timestamp } = observation;
      return observation.messageTypes.flatMap((messageType) => {
        const instance = JSON.stringify([conversationId, messageType.norm]);
        if (observation.startsInstance) {
          active.set(instance, [{ client, messageType }, timestamp]);
          return [count.add({ client, messageType }, timestamp)];
        }
        const started = active.get(instance);
        active.delete(instance);
        return started ? [count.remove(started[0], timestamp, started[1])] : [];
      });
    },
  };
}

/**
 * Counts what happened for each subject in the past 7 days, in append order.
 * `remove` takes back the entry added at a time, once the subject no longer
 * counts it.
 */
function recentCount() {
  const times = new Map<string, number[]>();
  const change =
    (apply: (recent: number[], entry: number) => void) =>
    (subject: MonitoringSubject, timestamp: number, entry = timestamp) => {
      const text = subjectText(subject);
      const recent = times.get(text) ?? [];
      times.set(text, recent);
      const oldest = recent.findIndex((at) => timestamp - at < WINDOW);
      recent.splice(0, oldest === -1 ? recent.length : oldest);
      const previous = recent.length;
      apply(recent, entry);
      return { subject, previous, value: recent.length };
    };
  return {
    add: change((recent, timestamp) => {
      const last = recent.at(-1);
      recent.push(timestamp);
      // Concurrent conversations can commit out of timestamp order.
      if (last !== undefined && timestamp < last) {
        recent.sort((a, b) => a - b);
      }
    }),
    remove: change((recent, added) => {
      const at = recent.indexOf(added);
      recent.splice(at, at === -1 ? 0 : 1);
    }),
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
