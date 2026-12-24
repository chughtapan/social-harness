/** @file Monitoring observes each submission together with its firewall result. */

import { Effect } from "effect";
import type { AgentCard, ConversationId } from "../messages.js";
import {
  type BaseEvent,
  checkedMessages,
  type ConversationMessageEvent,
  type FirewallEvent,
} from "../events.js";

/**
 * A stored message with its firewall result.
 *
 * @category Monitoring
 */
export interface MonitoringObservation extends ConversationMessageEvent {
  /** The conversation's Client Agent, which sent its first message. */
  readonly client: AgentCard;
  readonly result: FirewallEvent["type"];
  /** Whether this is the conversation's first message. */
  readonly startsConversation: boolean;
}

/** Build one observation for each checked message in the stream. */
export function observations() {
  const clients = new Map<ConversationId, AgentCard>();
  const next = checkedMessages();
  return Effect.fnUntraced(function* (
    stored: BaseEvent,
  ): Effect.fn.Return<MonitoringObservation | undefined> {
    const pair = yield* next(stored);
    if (!pair) {
      return undefined;
    }
    const { sent, check } = pair;
    const known = clients.get(sent.conversationId);
    const client = known ?? sent.message.sender;
    if (client === "server") {
      return undefined;
    }
    clients.set(sent.conversationId, client);
    return {
      ...sent,
      client,
      startsConversation: known === undefined,
      result: check.type,
    };
  });
}
