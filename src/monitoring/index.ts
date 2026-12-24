/**
 * @file Monitoring, which reads the messages the firewall checked and appends
 * an alert for each finding of the signatures the settings name. It never
 * blocks a message.
 */

import { Clock, Effect, Schedule } from "effect";
import type { EventStore } from "../database.js";
import type { BaseEvent } from "../events.js";
import type { MsgId } from "../messages.js";
import type { Norm } from "../norms.js";
import { observationBuilder } from "./observations.js";
import {
  type MonitoringFinding,
  type monitoringSetting,
  type SignatureName,
  signatureRunner,
} from "./signatures.js";

/** The `monitoring` setting. */
export { monitoringSetting } from "./signatures.js";

/** How long to wait for new events after reading them all, and before a failed query is tried again. */
const PAUSE = "1 second";

/**
 * An alert in the event store.
 *
 * @category Alert event
 */
interface MonitoringEvent extends BaseEvent, MonitoringFinding {
  readonly type: "alert";
  /** The signature that raised the alert. */
  readonly signature: SignatureName;
  /** The message at which it raised the alert. */
  readonly msgId: MsgId;
}

/** Tries again until the database answers, and logs each failure. */
function retried<A, E extends { readonly _tag: string }>(
  query: Effect.Effect<A, E>,
) {
  return query.pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Monitoring could not use its database", error),
    ),
    Effect.retry({
      schedule: Schedule.spaced(PAUSE),
      while: (error) => error._tag === "SqlError",
    }),
    Effect.orDie,
  );
}

/**
 * Runs the signatures on every event in the store. `readHistory` reads only the
 * events stored before the service accepted traffic. They update features, and
 * what the signatures find in them is dropped.
 */
export const monitor = Effect.fn("monitor")(function* (
  store: EventStore,
  readHistory: EventStore["read"],
  setting: typeof monitoringSetting.Type,
  norms: readonly Norm[],
) {
  const observationOf = observationBuilder(norms);
  const findingsAt = signatureRunner(setting);
  const processPage = Effect.fnUntraced(function* (
    events: readonly BaseEvent[],
    replaying: boolean,
  ) {
    const alerts: MonitoringEvent[] = [];
    for (const event of events) {
      const observation = yield* observationOf(event);
      if (observation === undefined) {
        continue;
      }
      const findings = findingsAt(observation);
      if (!replaying && findings.length > 0) {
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
  let replaying = true;
  for (;;) {
    const page = yield* retried(
      replaying ? readHistory({ cursor }) : store.read({ cursor }),
    );
    const alerts = yield* processPage(page.entries, replaying);
    if (alerts.length > 0) {
      yield* store.append(alerts).pipe(retried);
    }
    cursor = page.cursor;
    if (!page.hasMore) {
      if (!replaying) {
        yield* Effect.sleep(PAUSE);
      }
      replaying = false;
    }
  }
});
