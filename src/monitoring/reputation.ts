/** @file Client reputation, the Threshold Random Walk of port-scan detection over the instances a client abandons. */

import { Duration } from "effect";
import type { MonitoringObservation } from "./observations.js";
import { type MonitoringFeature, subjectText } from "./features.js";

/** How long a client can leave the server's last message of an instance unanswered. */
const SILENCE = Duration.toMillis("30 minutes");
/** The share of instances an abuser is assumed to abandon. */
export const ABUSER_ABANDONMENT = 0.8;
/** The score at which the walk is 99% sure of an abuser, at a 5% chance of a false one. It rises no further. */
export const HIGHEST_SCORE = Math.log(0.99 / 0.05);

/** The last message of an instance that is neither ended nor abandoned. */
interface LastMessage {
  readonly timestamp: number;
  readonly fromServer: boolean;
}

interface ClientRecord {
  score: number;
  /** By the text of the instance's conversation and norm. */
  readonly openInstances: Map<string, LastMessage>;
}

/** How far one instance moves the score. */
interface ScoreSteps {
  readonly abandoned: number;
  readonly completed: number;
}

/**
 * Each client's score over its whole history: 0 for a clean record, higher
 * with each instance it abandons and lower with each that ends. A client
 * abandons an instance when the server sent the instance's last message and
 * the client then stays silent for 30 minutes or starts another conversation.
 * A message that both starts and ends its instance does not count.
 *
 * `usualAbandonment` is the share of instances legitimate clients abandon.
 */
export function clientReputation(usualAbandonment: number): MonitoringFeature {
  const steps: ScoreSteps = {
    abandoned: Math.log(ABUSER_ABANDONMENT / usualAbandonment),
    completed: Math.log((1 - ABUSER_ABANDONMENT) / (1 - usualAbandonment)),
  };
  const records = new Map<string, ClientRecord>();
  return {
    observe: (observation) => {
      const subject = { client: observation.client };
      const text = subjectText(subject);
      const record = records.get(text) ?? {
        score: 0,
        openInstances: new Map(),
      };
      records.set(text, record);
      const previous = record.score;
      abandonInstances(record, steps, observation);
      updateInstances(record, steps, observation);
      return [{ subject, previous, value: record.score }];
    },
  };
}

/** Counts the open instances that this message shows the client has abandoned. */
function abandonInstances(
  record: ClientRecord,
  steps: ScoreSteps,
  { startsConversation, timestamp }: MonitoringObservation,
) {
  for (const [instanceText, last] of record.openInstances) {
    const isSilent = timestamp - last.timestamp > SILENCE;
    if (last.fromServer && (isSilent || startsConversation)) {
      record.openInstances.delete(instanceText);
      record.score = Math.min(HIGHEST_SCORE, record.score + steps.abandoned);
    }
  }
}

/** Starts, continues or ends the instances of an allowed message. */
function updateInstances(
  record: ClientRecord,
  steps: ScoreSteps,
  observation: MonitoringObservation,
) {
  if (observation.result === "blocked") {
    return;
  }
  const { startsInstance, endsInstance, timestamp, message } = observation;
  if (startsInstance && endsInstance) {
    return;
  }
  const { openInstances } = record;
  const fromServer = message.sender === "server";
  for (const { norm } of observation.messageTypes) {
    const instanceText = JSON.stringify([observation.conversationId, norm]);
    // An abandoned instance stays abandoned when its messages resume.
    if (!startsInstance && !openInstances.has(instanceText)) {
      continue;
    }
    if (endsInstance) {
      openInstances.delete(instanceText);
      record.score = Math.max(0, record.score + steps.completed);
      continue;
    }
    openInstances.set(instanceText, { timestamp, fromServer });
  }
}
