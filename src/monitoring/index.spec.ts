/** @file What docs/concepts/monitoring.md says of signatures and alerts, over an event store. */

import { SqlClient } from "@effect/sql";
import { scopedLive as it } from "@effect/vitest";
import {
  Duration,
  Effect,
  Either,
  FastCheck as fc,
  Schedule,
  Schema,
} from "effect";
import { expect } from "vitest";
import { openTestDatabase } from "../../tests/support/database.js";
import { agent, messageFrom, say } from "../../tests/support/host.js";
import { createEventStore } from "../database.js";
import { type AgentCard, ConversationId, type Message } from "../messages.js";
import { compileNorms, type Norm } from "../norms/index.js";
import { monitor, signatureSettings } from "./index.js";

const agentIds = ["one", "two"] as const;
const request = { norm: "booking", type: "request" };

const submission = fc.record({
  /** The Client Agent of the conversation, and which of its conversations. */
  client: fc.constantFrom(...agentIds),
  conversation: fc.nat({ max: 5 }),
  fromServer: fc.boolean(),
  allowed: fc.boolean(),
  fields: fc.constantFrom(request, request, say("Hello")),
  /** How long after the submission before it. */
  days: fc.constantFrom(0, 0, 0.5, 3, 7),
});

/** One submitted message and the firewall's result, as the store holds them. */
function checked(
  id: string,
  client: AgentCard,
  day: number,
  message: Message,
  allowed = true,
) {
  const conversationId = ConversationId.make(id);
  const timestamp = Duration.toMillis(Duration.days(day));
  return [
    { type: "message", conversationId, client, timestamp, message },
    {
      type: allowed ? "allowed" : "blocked",
      conversationId,
      client,
      timestamp,
      msgId: message.id,
      ...(allowed ? {} : { feedback: [] }),
    },
  ];
}

/** Stores the first batches, starts monitoring, stores the rest, and expects exactly these alerts. */
const expectAlerts = Effect.fn(function* ({
  batches,
  stored,
  signatures,
  norms,
  alerts,
}: {
  batches: ReadonlyArray<ReturnType<typeof checked>>;
  stored: number;
  signatures: unknown;
  norms: readonly Norm[];
  alerts: readonly object[];
}) {
  const { sql } = yield* openTestDatabase();
  const store = yield* createEventStore().pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
  );
  const settings = Schema.decodeUnknownSync(signatureSettings)(signatures);
  yield* Effect.forEach(batches.slice(0, stored), store.append, {
    concurrency: 1,
  });
  yield* Effect.forkScoped(
    monitor(store, yield* store.lastCursor, settings, norms),
  );
  yield* Effect.forEach(batches.slice(stored), store.append, {
    concurrency: 1,
  });
  const appended = sql<{ alert: object }>`
    SELECT payload || jsonb_build_object('conversationId', conversation_id, 'client', client) AS alert
    FROM events WHERE payload ->> 'type' = 'alert' ORDER BY position`;
  const settled = Effect.gen(function* () {
    yield* Effect.repeat(appended, {
      until: (found) => found.length >= alerts.length,
      schedule: Schedule.spaced("50 millis"),
    });
    yield* Effect.sleep("100 millis");
    return yield* appended;
  });
  const rows = yield* Effect.timeout(settled, "10 seconds");
  expect(rows.map(({ alert }) => alert)).toEqual(alerts);
});

/** The documentation leaves the wording to the signature. */
const reason: unknown = expect.any(String);

/** Whether the client's last 7 days reach the threshold at the last of these days, and did not without it. */
const reaches = (threshold: number, days: readonly number[]) =>
  days.filter((day) => day > (days.at(-1) ?? 0) - 7).length === threshold;

it.prop(
  "appends one alert each time a client's conversations or messages of a type in 7 days reach a signature's threshold, and none for what was stored before it started",
  [
    fc.array(submission, { minLength: 10, maxLength: 60 }),
    fc.integer({ min: 0, max: 10 }),
    fc.integer({ min: 1, max: 4 }),
    fc.integer({ min: 1, max: 4 }),
  ],
  ([submissions, stored, conversations, requests]) =>
    Effect.gen(function* () {
      const signatures = {
        "client-conversations": {
          type: "threshold",
          feature: "client-conversation-load",
          threshold: conversations,
        },
        "client-requests": {
          type: "threshold",
          feature: "client-message-type-load",
          messageType: request,
          threshold: requests,
        },
      };

      const started = new Set<string>();
      const seen = new Map<string, number[]>();
      const alerts: object[] = [];
      const batches = [];
      let day = 0;
      for (const [index, each] of submissions.entries()) {
        day += each.days;
        const client = agent(each.client);
        const id = `${each.client}-${each.conversation}`;
        const starts = !started.has(id);
        started.add(id);
        const message = messageFrom(
          each.fromServer && !starts ? "server" : client,
          each.fields,
          `message-${index}`,
        );
        batches.push(checked(id, client, day, message, each.allowed));
        const counted = [
          [starts, "client-conversations", conversations, {}],
          [
            each.allowed && each.fields === request,
            "client-requests",
            requests,
            { messageType: request },
          ],
        ] as const;
        for (const [counts, signature, threshold, about] of counted) {
          const key = `${signature} ${each.client}`;
          const days = [...(seen.get(key) ?? []), ...(counts ? [day] : [])];
          seen.set(key, days);
          if (counts && index >= stored && reaches(threshold, days)) {
            alerts.push({
              ...about,
              type: "alert",
              conversationId: id,
              msgId: message.id,
              signature,
              client,
              reason,
            });
          }
        }
      }

      yield* expectAlerts({ batches, stored, signatures, norms: [], alerts });
    }),
  { fastCheck: { numRuns: 8 } },
);

const booking = Either.getOrThrow(
  compileNorms([
    `(norm booking :description "The client requests and the server holds, then confirms.")
(message request :sender client (effect (start-instance)))
(message hold :sender server)
(message confirm :sender server (effect (end-instance)))`,
  ]),
).published;

it.prop(
  "appends one alert each time the instances a client's requests started in 7 days, and nothing has ended, reach a signature's threshold",
  [
    fc.array(
      fc.record({
        client: fc.constantFrom(...agentIds),
        conversation: fc.nat({ max: 5 }),
        /** What the server sends when the conversation has an active instance. */
        reply: fc.constantFrom("hold", "confirm"),
        days: fc.constantFrom(0, 0, 0.5, 3, 7),
      }),
      { minLength: 10, maxLength: 60 },
    ),
    fc.integer({ min: 1, max: 4 }),
  ],
  ([steps, threshold]) =>
    Effect.gen(function* () {
      /** The day each active instance started, by conversation. */
      const active = new Map<string, number>();
      const alerts: object[] = [];
      const batches = [];
      let day = 0;
      for (const [index, each] of steps.entries()) {
        day += each.days;
        const client = agent(each.client);
        const id = `${each.client}-${each.conversation}`;
        const type = active.has(id) ? each.reply : "request";
        const message = messageFrom(
          type === "request" ? client : "server",
          { norm: "booking", type },
          `message-${index}`,
        );
        batches.push(checked(id, client, day, message));
        if (type === "confirm") {
          active.delete(id);
        }
        if (type !== "request") {
          continue;
        }
        active.set(id, day);
        const today = day;
        const unfinished = [...active].filter(
          ([other, started]) =>
            other.startsWith(each.client) && started > today - 7,
        );
        if (unfinished.length === threshold) {
          alerts.push({
            type: "alert",
            conversationId: id,
            msgId: message.id,
            signature: "client-unfinished",
            client,
            messageType: request,
            reason,
          });
        }
      }
      const signatures = {
        "client-unfinished": {
          type: "threshold",
          feature: "client-unfinished-instances",
          messageType: request,
          threshold,
        },
      };
      yield* expectAlerts({
        batches,
        stored: 0,
        signatures,
        norms: booking,
        alerts,
      });
    }),
  { fastCheck: { numRuns: 8 } },
);
