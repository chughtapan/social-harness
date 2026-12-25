/**
 * @file The features a signature can read. Each measures the conversations of
 * a Client Agent. Start at {@link features}.
 */

import { Duration, Order } from "effect";
import type { AgentCard } from "../messages.js";
import type { MessageTypeRef } from "../norms/index.js";
import type { MonitoringObservation } from "./observations.js";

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

/** The features a signature can read, by the name the settings give them. */
export const features = {
  "client-conversation-load": clientConversationLoad,
  "client-message-type-load": clientMessageTypeLoad,
  "client-unfinished-instances": clientUnfinishedInstances,
};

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
 * What a feature’s value is about: one Client Agent, or its use of one message type.
 *
 * @category Features and signatures
 */
export interface MonitoringSubject {
  readonly client: AgentCard;
  readonly messageType?: MessageTypeRef;
}

/**
 * The number of conversations a client started in the past 7 days, whether
 * or not the firewall allowed their first messages.
 */
function clientConversationLoad(): MonitoringFeature {
  const countedTimes: CountedTimes = new Map();
  return {
    observe: ({ client, startsConversation, timestamp }) => {
      if (!startsConversation) {
        return [];
      }
      const changed = addTime(countedTimes, { client }, timestamp);
      return [changed];
    },
  };
}

/**
 * When each subject was counted, by the subject's text. The times of a subject
 * are in order, oldest first.
 */
type CountedTimes = Map<string, number[]>;

/**
 * The number of allowed messages of each type in a client's conversations in
 * the past 7 days, whichever side sent them.
 */
function clientMessageTypeLoad(): MonitoringFeature {
  const countedTimes: CountedTimes = new Map();
  return {
    observe: (observation) => {
      if (observation.result === "blocked") {
        return [];
      }
      const { client, messageTypes, timestamp } = observation;
      return messageTypes.map((messageType) =>
        addTime(countedTimes, { client, messageType }, timestamp),
      );
    },
  };
}

/**
 * The number of instances in a client's conversations that a message of each
 * type started in the past 7 days and no message has ended. A conversation
 * has at most one active instance of a norm, so a second start changes
 * nothing until the first has ended.
 */
function clientUnfinishedInstances(): MonitoringFeature {
  const context: UnfinishedInstancesContext = {
    countedTimes: new Map(),
    unfinished: new Map(),
  };
  return {
    observe: (observation) => countUnfinishedInstances(context, observation),
  };
}

/** What `clientUnfinishedInstances` keeps between observations. */
interface UnfinishedInstancesContext {
  readonly countedTimes: CountedTimes;
  /** The unfinished instances, by the text of their conversation and norm. */
  readonly unfinished: Map<string, UnfinishedInstance>;
}

/** An instance that no message has ended. */
interface UnfinishedInstance {
  readonly subject: MonitoringSubject;
  readonly startedAt: number;
}

function countUnfinishedInstances(
  { countedTimes, unfinished }: UnfinishedInstancesContext,
  observation: MonitoringObservation,
): readonly MonitoringValue[] {
  if (observation.result === "blocked") {
    return [];
  }
  const { client, conversationId, timestamp } = observation;
  const { messageTypes, startsInstance, endsInstance } = observation;
  // A message that starts and ends its instance leaves nothing unfinished.
  if (startsInstance === endsInstance) {
    return [];
  }

  const changed: MonitoringValue[] = [];
  for (const messageType of messageTypes) {
    const instanceText = JSON.stringify([conversationId, messageType.norm]);
    if (startsInstance) {
      if (unfinished.has(instanceText)) {
        continue;
      }
      const subject = { client, messageType };
      unfinished.set(instanceText, { subject, startedAt: timestamp });
      changed.push(addTime(countedTimes, subject, timestamp));
      continue;
    }
    const ended = unfinished.get(instanceText);
    unfinished.delete(instanceText);
    if (ended !== undefined) {
      const { subject, startedAt } = ended;
      changed.push(removeTime(countedTimes, subject, startedAt, timestamp));
    }
  }
  return changed;
}

/** Counts the subject once more, at `timestamp`. */
function addTime(
  countedTimes: CountedTimes,
  subject: MonitoringSubject,
  timestamp: number,
): MonitoringValue {
  const times = recentTimes(countedTimes, subject, timestamp);
  const previous = times.length;
  const last = times.at(-1);
  times.push(timestamp);
  // Concurrent conversations can commit out of timestamp order.
  if (last !== undefined && timestamp < last) {
    times.sort(Order.number);
  }
  return { subject, previous, value: times.length };
}

/** Takes back the count added at `addedAt`, unless it has expired by `timestamp`. */
function removeTime(
  countedTimes: CountedTimes,
  subject: MonitoringSubject,
  addedAt: number,
  timestamp: number,
): MonitoringValue {
  const times = recentTimes(countedTimes, subject, timestamp);
  const previous = times.length;
  const index = times.indexOf(addedAt);
  if (index !== -1) {
    times.splice(index, 1);
  }
  return { subject, previous, value: times.length };
}

/** The subject's own list of times, after dropping those 7 days or more before `timestamp`. */
function recentTimes(
  countedTimes: CountedTimes,
  subject: MonitoringSubject,
  timestamp: number,
) {
  const text = subjectText(subject);
  const times = countedTimes.get(text) ?? [];
  countedTimes.set(text, times);
  const firstRecent = times.findIndex((time) => timestamp - time < WINDOW);
  const expiredCount = firstRecent === -1 ? times.length : firstRecent;
  times.splice(0, expiredCount);
  return times;
}

const WINDOW = Duration.toMillis("7 days");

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
