/** @file What the signatures find over days. */

import { Duration, FastCheck as fc, flow, Schema } from "effect";
import { expect, it } from "vitest";
import {
  AgentId,
  ClientId,
  externalConversationId,
  externalMsgId,
  UserId,
} from "../messages.js";
import { messageTypeRef } from "../norms.js";
import { monitoringSetting, observer } from "./signatures.js";

const messageType = Schema.decodeSync(messageTypeRef);
const configuredObserver = flow(Schema.decodeSync(monitoringSetting), observer);
const request = messageType({ norm: "booking", type: "request" });

const client = {
  clientId: ClientId.make("app"),
  userId: UserId.make("user"),
  agentId: AgentId.make("agent"),
};

/** An allowed message of `client` that starts a conversation on `day`. */
const allowed = (day: number, type = request) => ({
  type: "message" as const,
  conversationId: externalConversationId.make(String(day)),
  timestamp: Duration.toMillis(Duration.days(day)),
  message: {
    id: externalMsgId.make(String(day)),
    sender: client,
    fields: {},
  },
  client,
  result: "allowed" as const,
  messageTypes: [type],
  startsConversation: true,
});

/** Observes with a threshold of 2 on the client's `request` messages in the `booking` norm. */
const requestObserver = () =>
  configuredObserver({
    signatures: {
      "client-requests": {
        type: "threshold",
        feature: "client-message-type-load",
        messageType: request,
        threshold: 2,
      },
    },
  });

/** The days on which a threshold of 2 raises an alert, for a client that starts a conversation on each of `days`. */
function alertDays(days: readonly number[]) {
  const observe = configuredObserver({
    signatures: {
      "busy-client": {
        type: "threshold",
        feature: "client-conversation-load",
        threshold: 2,
      },
    },
  });
  return days.filter((day) => observe(allowed(day)).length > 0);
}

it("forgets a conversation after 7 days", () => {
  expect(alertDays([0, 7, 14])).toEqual([]);
  expect(alertDays([0, 6.9])).toEqual([6.9]);
});

it("alerts again only after the value was below the threshold", () => {
  expect(alertDays([0, 1, 2, 20, 21])).toEqual([1, 21]);
});

it("alerts about the client and the message type that reached the threshold", () => {
  const observe = requestObserver();

  expect(observe(allowed(0))).toEqual([]);
  expect(observe(allowed(1))).toEqual([
    {
      signature: "client-requests",
      client,
      messageType: request,
      reason: "2 reached the threshold of 2.",
    },
  ]);
});

it("counts only the message type the settings name", () => {
  const observe = requestObserver();
  observe(allowed(0));

  expect(
    observe(allowed(1, messageType({ norm: "booking", type: "cancel" }))),
  ).toEqual([]);
  expect(
    observe(allowed(2, messageType({ norm: "refund", type: "request" }))),
  ).toEqual([]);
  expect(observe(allowed(3))).toHaveLength(1);
});

it("never alerts about messages at least 7 days apart", () => {
  fc.assert(
    fc.property(fc.array(fc.integer({ min: 7, max: 30 })), (gaps) => {
      const observe = requestObserver();
      let day = 0;
      expect(
        gaps.flatMap((gap) => {
          day += gap;
          return observe(allowed(day));
        }),
      ).toEqual([]);
    }),
  );
});
