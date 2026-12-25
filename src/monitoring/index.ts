/**
 * @file Monitoring, which reads the messages the firewall checked and appends
 * an alert for each finding of the signatures the settings name. It never
 * blocks a message.
 */

import { Clock, Effect, Schedule } from "effect";
import type { EventStore } from "../database.js";
import type { BaseEvent, WithCursor } from "../events.js";
import type { AgentCard, MsgId } from "../messages.js";
import type { Norm } from "../norms/index.js";
import { observationBuilder } from "./observations.js";
import {
  type MonitoringFinding,
  type SignatureName,
  signatureRunner,
  type SignatureSettings,
} from "./signatures.js";

/** The schema of a deployment's signatures. */
export { signatureSettings } from "./signatures.js";

/** How long to wait for new events after reading them all, and before a failed query is tried again. */
const PAUSE = "1 second";

/**
 * Runs the signatures on every event in the store. `historyEnd` is the cursor
 * of the last event stored before the service accepted traffic. The events up
 * to it update features, and what the signatures find in them is dropped.
 */
export const monitor = Effect.fn("monitor")(function* (
  store: EventStore,
  historyEnd: string,
  signatures: SignatureSettings,
  norms: readonly Norm[],
) {
  const context: MonitorContext = {
    observationOf: observationBuilder(norms),
    findingsAt: signatureRunner(signatures),
  };
  let after: string | undefined;
  for (;;) {
    const page = yield* retried(store.readPage({ after }));
    const alerts = yield* processPage(context, page.entries, historyEnd);
    if (alerts.length > 0) {
      yield* retried(store.append(alerts));
    }
    after = page.cursor;
    if (page.entries.length === 0) {
      yield* Effect.sleep(PAUSE);
    }
  }
});

/** What `monitor` keeps between pages of events. */
interface MonitorContext {
  readonly observationOf: ReturnType<typeof observationBuilder>;
  readonly findingsAt: ReturnType<typeof signatureRunner>;
}

/** Tries again until the database answers, and logs each failure. */
function retried<A, E extends { readonly _tag: string }>(
  query: Effect.Effect<A, E>,
) {
  const logged = Effect.tapError(query, (error) =>
    Effect.logWarning("Monitoring could not use its database", error),
  );
  return logged.pipe(
    Effect.retry({
      schedule: Schedule.spaced(PAUSE),
      while: (error) => error._tag === "SqlError",
    }),
    Effect.orDie,
  );
}

/** Updates the features with each event, and returns the alerts to store. The events of the history raise none. */
function processPage(
  { observationOf, findingsAt }: MonitorContext,
  events: ReadonlyArray<WithCursor<BaseEvent>>,
  historyEnd: string,
) {
  return Effect.gen(function* () {
    const alerts: MonitoringEvent[] = [];
    for (const event of events) {
      const observation = observationOf(event);
      if (observation === undefined) {
        continue;
      }
      const findings = findingsAt(observation);
      if (isHistory(event, historyEnd) || findings.length === 0) {
        continue;
      }
      const { conversationId, client, message } = observation;
      const timestamp = yield* Clock.currentTimeMillis;
      for (const finding of findings) {
        alerts.push({
          ...finding,
          type: "alert",
          conversationId,
          client,
          timestamp,
          msgId: message.id,
        });
      }
    }
    return alerts;
  });
}

/** Whether the event was stored at or before the end of the history. Cursors compare as numbers. */
function isHistory({ cursor }: WithCursor<BaseEvent>, historyEnd: string) {
  return BigInt(cursor) <= BigInt(historyEnd);
}

/**
 * An alert in the event store.
 *
 * @category Alert event
 */
interface MonitoringEvent extends BaseEvent, MonitoringFinding {
  readonly type: "alert";
  /** The Client Agent of the conversation the alert was raised in. */
  readonly client: AgentCard;
  /** The signature that raised the alert. */
  readonly signature: SignatureName;
  /** The message at which it raised the alert. */
  readonly msgId: MsgId;
}
