/** @file The PAP deployment records submissions and decisions as ordered event pairs. */
import { scopedLive as it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";
import { openTestDatabase } from "../tests/support/database.js";
import { openEvents } from "./database.js";
import {
  AgentId,
  ClientId,
  externalConversationId,
  externalMsgId,
  UserId,
} from "./messages.js";
import { messageNorm } from "./norms.js";
import { openConversations } from "./server.js";

const client = {
  clientId: ClientId.make("client"),
  userId: UserId.make("user"),
  agentId: AgentId.make("agent"),
};
const booking = externalConversationId.make("booking");
const fields = { norm: "message", type: "say", text: "When are you free?" };

it("keeps the sender and decision for both allowed and blocked messages after restart", () =>
  Effect.gen(function* () {
    const { sql, url } = yield* openTestDatabase();
    const send = (yield* openConversations(
      yield* openEvents(url),
      messageNorm.published,
      [],
    )).submit;
    expect(
      yield* send(booking, {
        id: externalMsgId.make("1"),
        sender: client,
        fields,
      }),
    ).toEqual({
      type: "allowed",
      conversationId: "booking",
    });
    const resume = (yield* openConversations(
      yield* openEvents(url),
      messageNorm.published,
      [],
    )).submit;
    expect(
      yield* resume(booking, {
        id: externalMsgId.make("2"),
        sender: "server",
        fields: { ...fields, norm: "unknown" },
      }),
    ).toMatchObject({
      type: "blocked",
      conversationId: "booking",
    });
    expect(
      yield* resume(booking, {
        id: externalMsgId.make("3"),
        sender: "server",
        fields,
      }),
    ).toMatchObject({ type: "allowed" });
    const rows = yield* sql<{
      payload: { type: string };
    }>`SELECT payload FROM events ORDER BY position`;
    expect(rows.map(({ payload }) => payload.type)).toEqual([
      "message",
      "allowed",
      "message",
      "blocked",
      "message",
      "allowed",
    ]);
    expect(rows[0]?.payload).toMatchObject({
      message: { id: "1", sender: client, fields },
    });
    expect(rows[3]?.payload).toMatchObject({ msgId: "2" });
  }));

it("only one agent can open a conversation, even on simultaneous submissions", () =>
  Effect.gen(function* () {
    const { url } = yield* openTestDatabase();
    const store = yield* openEvents(url);
    yield* store.append([
      { type: "custom", conversationId: booking, timestamp: 1 },
    ]);
    const send = (yield* openConversations(store, messageNorm.published, []))
      .submit;
    expect(
      yield* send(booking, {
        id: externalMsgId.make("0"),
        sender: "server",
        fields,
      }),
    ).toEqual({ type: "unknown_conversation" });
    const other = (yield* openConversations(
      yield* openEvents(url),
      messageNorm.published,
      [],
    )).submit;
    const results = yield* Effect.forEach(
      [send, other],
      (submit, index) =>
        submit(booking, {
          id: externalMsgId.make(String(index)),
          sender: { ...client, agentId: AgentId.make(String(index)) },
          fields,
        }),
      { concurrency: 2 },
    );
    expect(
      results.map(({ type }) => type).sort((a, b) => a.localeCompare(b)),
    ).toEqual(["allowed", "unknown_conversation"]);
  }));
