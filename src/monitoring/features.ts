/** @file The features signatures read. */

import { Duration } from "effect";
import type { AgentCard } from "../messages.js";
import type { MessageTypeRef } from "../norms/index.js";
import { instanceKey, type MonitoringObservation } from "./observations.js";

/** How long a client can leave the server's last message of an instance unanswered. */
const SILENCE = Duration.toMillis("30 minutes");

/**
 * A count that never falls, for each Client Agent and for the whole server.
 * Given an observation, it returns how much the observation raises the count
 * of its Client Agent and of the server. It MUST be given each observation
 * once, in append order.
 *
 * @category Features and signatures
 */
export type MonitoringFeature = (observation: MonitoringObservation) => number;

/** The conversations a client started, whether or not the firewall allowed their first messages. */
export function startedConversations(): MonitoringFeature {
  return ({ startsConversation }) => (startsConversation ? 1 : 0);
}

/** The allowed messages of one type in a client's conversations, whichever side sent them. */
export function allowedMessages({
  norm,
  type,
}: MessageTypeRef): MonitoringFeature {
  return (observation) => {
    if (observation.result === "blocked") {
      return 0;
    }
    const { messageType } = observation;
    return messageType?.norm === norm && messageType.type === type ? 1 : 0;
  };
}

/** The instances of one norm that started in a client's conversations. */
export function startedInstances(norm: string): MonitoringFeature {
  return (observation) => {
    if (observation.result === "blocked" || !observation.startsInstance) {
      return 0;
    }
    return observation.messageType?.norm === norm ? 1 : 0;
  };
}

/** The instances of one norm that ended in a client's conversations. */
export function endedInstances(norm: string): MonitoringFeature {
  return (observation) => {
    if (observation.result === "blocked" || !observation.endsInstance) {
      return 0;
    }
    return observation.messageType?.norm === norm ? 1 : 0;
  };
}

/**
 * The instances a client abandoned. A client abandons an instance when the
 * server sent the instance's last message and the client then stays silent for
 * 30 minutes or starts another conversation.
 */
export function abandonedInstances(): MonitoringFeature {
  const settleInstances = createInstanceSettler();
  return (observation) => settleInstances(observation).abandoned;
}

/**
 * The instances that ended before the client abandoned them. A message that
 * both starts and ends its instance does not count.
 */
export function completedInstances(): MonitoringFeature {
  const settleInstances = createInstanceSettler();
  return (observation) => settleInstances(observation).completed;
}

/** Counts the instances that each observation shows are abandoned or completed. */
function createInstanceSettler() {
  const openByClient = new Map<string, OpenInstances>();
  return (observation: MonitoringObservation) => {
    const key = clientKey(observation.client);
    const open = openByClient.get(key) ?? new Map<string, LastMessage>();
    openByClient.set(key, open);
    const abandoned = abandonInstances(open, observation);
    const completed = updateOpenInstance(open, observation) ? 1 : 0;
    return { abandoned, completed };
  };
}

/** A string that is the same for two equal clients. */
export function clientKey({ clientId, userId, agentId }: AgentCard): string {
  return JSON.stringify([clientId, userId, agentId]);
}

/** A client's instances that are neither ended nor abandoned, by their key. */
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
  for (const [key, last] of open) {
    const isSilent = timestamp - last.timestamp > SILENCE;
    if (last.fromServer && (isSilent || startsConversation)) {
      open.delete(key);
      abandoned += 1;
    }
  }
  return abandoned;
}

/** Starts, continues or ends the instance of an allowed message. Returns whether it completed one. */
function updateOpenInstance(
  open: OpenInstances,
  observation: MonitoringObservation,
) {
  if (observation.result === "blocked" || !observation.messageType) {
    return false;
  }
  const { conversationId, messageType, message, timestamp } = observation;
  const { startsInstance, endsInstance } = observation;
  const key = instanceKey(conversationId, messageType.norm);
  if (endsInstance) {
    return open.delete(key);
  }
  // An abandoned instance stays abandoned when its messages resume.
  if (startsInstance || open.has(key)) {
    open.set(key, { timestamp, fromServer: message.sender === "server" });
  }
  return false;
}
