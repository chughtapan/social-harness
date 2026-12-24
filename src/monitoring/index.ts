/**
 * @file Monitoring, which reads the messages the firewall checked and appends
 * an alert for each finding of the signatures the settings name. It never
 * blocks a message.
 */

import { Clock, Effect, Schedule } from "effect";
import type { EventStore } from "../database.js";
import type { BaseEvent } from "../events.js";
import type { AgentCard, MsgId } from "../messages.js";
import type { messageTypeRef } from "../norms.js";
import { observations } from "./observations.js";
import { type monitoringSetting, observer } from "./signatures.js";

/** The `monitoring` setting. */
export { monitoringSetting } from "./signatures.js";

/** How long to wait for new events after reading them all, and before a failed query is tried again. */
const PAUSE = "1 second";

/**
 * An alert in the event store. `signature` names the signature that raised it
 * and `msgId` the message at which it did.
 */
interface MonitoringEvent extends BaseEvent {
  readonly type: "alert";
  readonly signature: string;
  readonly msgId: MsgId;
  readonly client: AgentCard;
  readonly messageType?: typeof messageTypeRef.Type;
  readonly reason: string;
}

/** Tries again until the database answers, and logs each failure. */
const retried = <A, E extends { readonly _tag: string }>(
  query: Effect.Effect<A, E>,
) =>
  query.pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Monitoring could not use its database", error),
    ),
    Effect.retry({
      schedule: Schedule.spaced(PAUSE),
      while: (error) => error._tag === "SqlError",
    }),
    Effect.orDie,
  );

/**
 * Replay committed events before accepting traffic, then monitor from that cursor.
 * Only new findings produce alerts, even if two messages have the same timestamp.
 */
export const openMonitoring = Effect.fn("openMonitoring")(function* (
  store: EventStore,
  setting: typeof monitoringSetting.Type,
) {
  const observationOf = observations();
  const observe = observer(setting);
  const processPage = Effect.fnUntraced(function* (
    events: readonly BaseEvent[],
    live: boolean,
  ) {
    const alerts: MonitoringEvent[] = [];
    for (const event of events) {
      const observation = yield* observationOf(event);
      if (observation === undefined) {
        continue;
      }
      const findings = observe(observation);
      if (live && findings.length > 0) {
        const timestamp = yield* Clock.currentTimeMillis;
        for (const finding of findings) {
          alerts.push({
            type: "alert",
            conversationId: observation.conversationId,
            timestamp,
            msgId: observation.message.id,
            ...finding,
          });
        }
      }
    }
    return alerts;
  });
  let cursor: string | undefined;
  for (;;) {
    const page = yield* store.read({ cursor });
    yield* processPage(page.entries, false);
    cursor = page.cursor;
    if (!page.hasMore) {
      break;
    }
  }
  return Effect.iterate(cursor, {
    while: () => true,
    body: (after) =>
      Effect.gen(function* () {
        const page = yield* store.read({ cursor: after }).pipe(retried);
        const alerts = yield* processPage(page.entries, true);
        if (alerts.length > 0) {
          yield* store.append(alerts).pipe(retried);
        }
        if (!page.hasMore) {
          yield* Effect.sleep(PAUSE);
        }
        return page.cursor;
      }),
  });
});
