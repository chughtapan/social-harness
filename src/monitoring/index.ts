/**
 * @file Monitoring, which reads the messages the firewall checked and appends
 * an alert for each finding of the signatures the settings name. It never
 * blocks a message.
 */

import { Clock, Effect, type Redacted, Schedule } from "effect";
import { type Alert, openEvents } from "../database.js";
import { type monitoringSetting, observer } from "./signatures.js";

/** The `monitoring` setting. */
export { monitoringSetting } from "./signatures.js";

/** The largest number of messages read at once. */
const PAGE_SIZE = 500;

/** How long to wait for new messages after reading them all, and before a failed query is tried again. */
const PAUSE = "1 second";

/** Tries a failed query again until it succeeds, and logs each failure. */
const retried = <A, E>(query: Effect.Effect<A, E>) =>
  query.pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Monitoring could not reach its database", error),
    ),
    Effect.retry(Schedule.spaced(PAUSE)),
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
  const observe = observer(setting);
  const opened = yield* store.newest;
  let after = 0n;
  return Effect.gen(function* () {
    const observations = yield* store.checked(after, PAGE_SIZE).pipe(retried);
    const now = yield* Clock.currentTimeMillis;
    const alerts: Alert[] = [];
    for (const observation of observations) {
      const { position, conversationId, message } = observation;
      const findings = observe(observation);
      if (position > opened) {
        for (const finding of findings) {
          alerts.push({
            ...finding,
            conversationId,
            timestamp: now,
            msgId: message.id,
          });
        }
      }
      after = position;
    }
    if (alerts.length > 0) {
      yield* store.raise(alerts).pipe(retried);
    }
    if (observations.length < PAGE_SIZE) {
      yield* Effect.sleep(PAUSE);
    }
  }).pipe(Effect.forever);
});
