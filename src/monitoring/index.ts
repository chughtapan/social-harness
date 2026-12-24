/**
 * @file Monitoring, which reads the messages the firewall checked and appends
 * an alert for each finding of the signatures the settings name. It never
 * blocks a message.
 */

import { Clock, Effect, type Redacted, Schedule } from "effect";
import type { AgentCard, BaseEvent, MsgId } from "../messages.js";
import { openEvents } from "../database.js";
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
 * Opens monitoring on the event store at `url`. The effect it returns
 * monitors until interrupted.
 *
 * Features and signatures keep their state in memory. Messages stored before
 * monitoring opened rebuild that state and raise no alerts.
 */
export const openMonitoring = Effect.fn("openMonitoring")(function* (
  url: Redacted.Redacted,
  setting: typeof monitoringSetting.Type,
) {
  const store = yield* openEvents(url);
  const opened = yield* Clock.currentTimeMillis;
  const observationOf = observations();
  const observe = observer(setting);
  const readPage = Effect.fnUntraced(function* (from: { cursor?: string }) {
    const { entries, cursor, hasMore } = yield* store.read(from).pipe(retried);
    const timestamp = yield* Clock.currentTimeMillis;
    const alerts: MonitoringEvent[] = [];
    for (const event of entries) {
      const observation = yield* observationOf(event);
      if (observation === undefined) {
        continue;
      }
      const { conversationId, message } = observation;
      const findings = observe(observation);
      if (observation.timestamp >= opened) {
        for (const finding of findings) {
          alerts.push({
            type: "alert",
            conversationId,
            timestamp,
            msgId: message.id,
            ...finding,
          });
        }
      }
    }
    yield* store.append(alerts).pipe(retried);
    if (!hasMore) {
      yield* Effect.sleep(PAUSE);
    }
    return { cursor };
  });
  return Effect.iterate({}, { while: () => true, body: readPage });
});
