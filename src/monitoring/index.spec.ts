/** @file What docs/concepts/monitoring.md says of signatures and alerts, over an event store. */

import { scopedLive as it } from "@effect/vitest";
import { Duration, Effect, FastCheck as fc, Schedule, Schema } from "effect";
import { expect } from "vitest";
import { openTestDatabase } from "../../tests/support/database.js";
import { agent, messageFrom, say } from "../../tests/support/host.js";
import { openEvents } from "../database.js";
import { ConversationId } from "../messages.js";
import { monitor, monitoringSetting } from "./index.js";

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
      const { sql, url } = yield* openTestDatabase();
      const store = yield* openEvents(url);
      const settings = Schema.decodeSync(monitoringSetting)({
        signatures: {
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
        },
      });

      const started = new Set<string>();
      const seen = new Map<string, number[]>();
      const alerts: object[] = [];
      const batches = [];
      let day = 0;
      for (const [index, each] of submissions.entries()) {
        day += each.days;
        const client = agent(each.client);
        const id = `${each.client}-${each.conversation}`;
        const conversationId = ConversationId.make(id);
        const starts = !started.has(id);
        started.add(id);
        const message = messageFrom(
          each.fromServer && !starts ? "server" : client,
          each.fields,
          `message-${index}`,
        );
        const timestamp = Duration.toMillis(Duration.days(day));
        batches.push([
          { type: "message", conversationId, timestamp, message },
          {
            type: each.allowed ? "allowed" : "blocked",
            conversationId,
            timestamp,
            msgId: message.id,
            ...(each.allowed ? {} : { feedback: [] }),
          },
        ]);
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

      yield* Effect.forEach(batches.slice(0, stored), store.append, {
        concurrency: 1,
      });
      yield* Effect.forkScoped(
        monitor(store, yield* store.historyReader, settings),
      );
      yield* Effect.forEach(batches.slice(stored), store.append, {
        concurrency: 1,
      });
      const appended = sql<{ alert: object }>`
        SELECT payload || jsonb_build_object('conversationId', conversation_id) AS alert
        FROM events WHERE payload ->> 'type' = 'alert' ORDER BY position`;
      const rows = yield* appended.pipe(
        Effect.repeat({
          until: (found) => found.length >= alerts.length,
          schedule: Schedule.spaced("50 millis"),
        }),
        Effect.zipRight(Effect.sleep("100 millis")),
        Effect.zipRight(appended),
        Effect.timeout("10 seconds"),
      );
      expect(rows.map(({ alert }) => alert)).toEqual(alerts);
    }),
  { fastCheck: { numRuns: 8 } },
);
