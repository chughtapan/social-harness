/** @file What the signatures find over days. */

import { Duration } from "effect";
import { expect, it } from "vitest";
import {
  AgentId,
  ClientId,
  externalConversationId,
  externalMsgId,
  UserId,
} from "../messages.js";
import { observer } from "./signatures.js";

/** The days on which a threshold of 2 raises an alert, for a client that starts a conversation on each of `days`. */
function alertDays(days: readonly number[]) {
  const observe = observer({
    signatures: {
      "busy-client": {
        type: "threshold",
        feature: "client-conversation-load",
        threshold: 2,
      },
    },
  });
  const client = {
    clientId: ClientId.make("app"),
    userId: UserId.make("user"),
    agentId: AgentId.make("agent"),
  };
  return days.filter((day, index) => {
    const id = String(index);
    const findings = observe({
      position: BigInt(index),
      conversationId: externalConversationId.make(id),
      timestamp: Duration.toMillis(Duration.days(day)),
      message: { id: externalMsgId.make(id), sender: client, fields: {} },
      client,
      result: "allowed",
      startsConversation: true,
    });
    return findings.length > 0;
  });
}

it("forgets a conversation after 7 days", () => {
  expect(alertDays([0, 7, 14])).toEqual([]);
  expect(alertDays([0, 6.9])).toEqual([6.9]);
});

it("alerts again only after the value was below the threshold", () => {
  expect(alertDays([0, 1, 2, 20, 21])).toEqual([1, 21]);
});
