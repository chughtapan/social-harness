/**
 * @file Client reputation, the Threshold Random Walk of port-scan detection
 * over the instances a client abandons. Start at {@link clientReputation}.
 */

import { Duration } from "effect";
import type { AgentCard } from "../messages.js";
import { counter, type MonitoringValue, subjectText } from "./features.js";
import { instanceText, type MonitoringObservation } from "./observations.js";

/**
 * Each client's score over its whole history: 0 for a clean record, higher
 * with each instance it abandons and lower with each it completes.
 *
 * `usualAbandonment` is the share of instances legitimate clients abandon.
 */
export function clientReputation(usualAbandonment: number) {
  const abandonedStep = Math.log(ABUSER_ABANDONMENT / usualAbandonment);
  const completedStep = Math.log(
    (1 - ABUSER_ABANDONMENT) / (1 - usualAbandonment),
  );
  const scores: Scores = new Map();
  return {
    scoreOf: (client: AgentCard) => scores.get(subjectText({ client })) ?? 0,
    update: (
      abandoned: readonly MonitoringValue[] = [],
      completed: readonly MonitoringValue[] = [],
    ) => {
      moveScores(scores, abandoned, abandonedStep);
      moveScores(scores, completed, completedStep);
    },
  };
}

/**
 * The instances each client abandoned. A client abandons an instance when the
 * server sent the instance's last message and the client then stays silent for
 * 30 minutes or starts another conversation.
 */
export function abandonedInstances() {
  const outcomesOf = outcomeTracker();
  return counter((observation) => {
    const { abandoned } = outcomesOf(observation);
    return { subject: { client: observation.client }, by: abandoned };
  });
}

/**
 * The instances of each client that ended before the client abandoned them. A
 * message that both starts and ends its instance does not count.
 */
export function completedInstances() {
  const outcomesOf = outcomeTracker();
  return counter((observation) => {
    const { completed } = outcomesOf(observation);
    return { subject: { client: observation.client }, by: completed };
  });
}

/** Moves the score of each value's client by the step, once for each rise of one. */
function moveScores(
  scores: Scores,
  values: readonly MonitoringValue[],
  step: number,
) {
  for (const { subject, previous, value } of values) {
    const text = subjectText({ client: subject.client });
    const moved = (scores.get(text) ?? 0) + step * (value - previous);
    scores.set(text, Math.min(HIGHEST_SCORE, Math.max(0, moved)));
  }
}

/** The scores of clients, by the client's text. */
type Scores = Map<string, number>;

/** Counts the instances each observation shows are abandoned or completed. */
function outcomeTracker() {
  const instancesByClient = new Map<string, OpenInstances>();
  return (observation: MonitoringObservation) => {
    const text = subjectText({ client: observation.client });
    const open = instancesByClient.get(text) ?? new Map<string, LastMessage>();
    instancesByClient.set(text, open);
    const abandoned = abandonInstances(open, observation);
    const completed = updateInstance(open, observation) ? 1 : 0;
    return { abandoned, completed };
  };
}

/** A client's instances that are neither ended nor abandoned, by their text. */
type OpenInstances = Map<string, LastMessage>;

/** The last message of an instance that is neither ended nor abandoned. */
interface LastMessage {
  readonly timestamp: number;
  readonly fromServer: boolean;
}

/** Removes the instances that this message shows the client has abandoned, and counts them. */
function abandonInstances(
  open: OpenInstances,
  { startsConversation, timestamp }: MonitoringObservation,
) {
  let abandoned = 0;
  for (const [text, last] of open) {
    const isSilent = timestamp - last.timestamp > SILENCE;
    if (last.fromServer && (isSilent || startsConversation)) {
      open.delete(text);
      abandoned += 1;
    }
  }
  return abandoned;
}

/** Starts, continues or ends the instance of an allowed message. Returns whether it completed one. */
function updateInstance(
  open: OpenInstances,
  observation: MonitoringObservation,
) {
  if (observation.result === "blocked" || !observation.messageType) {
    return false;
  }
  const { conversationId, messageType, message, timestamp } = observation;
  const { startsInstance, endsInstance } = observation;
  const text = instanceText(conversationId, messageType.norm);
  if (endsInstance) {
    return open.delete(text);
  }
  // An abandoned instance stays abandoned when its messages resume.
  if (startsInstance || open.has(text)) {
    open.set(text, { timestamp, fromServer: message.sender === "server" });
  }
  return false;
}

/** How long a client can leave the server's last message of an instance unanswered. */
const SILENCE = Duration.toMillis("30 minutes");
/** The share of instances an abuser is assumed to abandon. */
export const ABUSER_ABANDONMENT = 0.8;
/** The score at which the walk is 99% sure of an abuser, at a 5% chance of a false one. It rises no further. */
export const HIGHEST_SCORE = Math.log(0.99 / 0.05);
