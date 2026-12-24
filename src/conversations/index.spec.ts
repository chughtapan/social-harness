/** @file The PAP deployment records submissions and decisions as ordered event pairs. */
import { scopedLive as it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";
import { openTestDatabase } from "../../tests/support/database.js";
import { messageService, openEvents } from "./index.js";

const client = { clientId: "client", userId: "user", agentId: "agent" };
const fields = { norm: "message", type: "say", text: "When are you free?" };

it("keeps the sender and decision for both allowed and blocked messages after restart", () =>
  Effect.gen(function* () {
    const { sql, url } = yield* openTestDatabase();
    const send = messageService(yield* openEvents(url));
    expect(yield* send("booking", { id: "1", sender: client, fields })).toEqual(
      {
        type: "allowed",
        conversationId: "booking",
      },
    );
    const resume = messageService(yield* openEvents(url));
    expect(
      yield* resume("booking", {
        id: "2",
        sender: "server",
        fields: { ...fields, norm: "unknown" },
      }),
    ).toMatchObject({
      type: "blocked",
      conversationId: "booking",
    });
    expect(
      yield* resume("booking", { id: "3", sender: "server", fields }),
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
    const send = messageService(yield* openEvents(url));
    expect(
      yield* send("booking", { id: "0", sender: "server", fields }),
    ).toEqual({ type: "unknown_conversation" });
    const results = yield* Effect.forEach(
      ["one", "two"],
      (agentId) =>
        send("booking", {
          id: agentId,
          sender: { ...client, agentId },
          fields,
        }),
      { concurrency: 2 },
    );
    expect(
      results.map(({ type }) => type).sort((a, b) => a.localeCompare(b)),
    ).toEqual(["allowed", "unknown_conversation"]);
  }));
