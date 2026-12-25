/**
 * @file Monitoring, which reads the messages the firewall checked and appends
 * an alert for each finding of the signatures the settings name. It never
 * blocks a message.
 */

import { Clock, Effect, Schedule } from "effect";
import type { EventStore, Store } from "../database.js";
import type { BaseEvent } from "../events.js";
import type { MsgId } from "../messages.js";
import type { Norm } from "../norms/index.js";
import { observationBuilder } from "./observations.js";
import {
  type MonitoringFinding,
  type SignatureName,
  signatureRunner,
  type SignatureSettings,
} from "./signatures.js";
import {
  inferMessageTypes,
  type TypeInferenceSettings,
} from "./type-inference.js";

/** The schema of a deployment's signatures. */
export { signatureSettings } from "./signatures.js";
/** What monitoring needs to infer message types. */
export type { TypeInferenceSettings } from "./type-inference.js";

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

/** What `monitor` keeps between pages of events. */
interface MonitorContext {
  readonly store: EventStore;
  readonly typeInference?: TypeInferenceSettings;
  readonly observationOf: ReturnType<typeof observationBuilder>;
  readonly findingsAt: ReturnType<typeof signatureRunner>;
}

/**
 * Returns the monitoring to run once the server is listening. Its history
 * ends at the last event stored now. With `typeInference`, monitoring stores the
 * message types inferred from each new `say`, and reads them as later events.
 */
export const openMonitoring = Effect.fn("openMonitoring")(function* (
  store: Store,
  norms: readonly Norm[],
  signatures: SignatureSettings,
  typeInference?: TypeInferenceSettings,
) {
  const readHistory = yield* store.historyReader;
  const context: MonitorContext = {
    store,
    typeInference,
    observationOf: observationBuilder(norms, typeInference?.norms),
    findingsAt: signatureRunner(signatures),
  };
  return monitor(context, readHistory);
});

/**
 * Runs the signatures on every event in the store. The events of the history
 * update features, and what the signatures find in them is dropped.
 */
const monitor = Effect.fn("monitor")(function* (
  context: MonitorContext,
  readHistory: EventStore["read"],
) {
  const { store } = context;
  let cursor: string | undefined;
  let replaying = true;
  for (;;) {
    const reading = replaying
      ? readHistory({ cursor })
      : store.read({ cursor });
    const page = yield* retried(reading);
    const alerts = yield* processPage(context, page.entries, replaying);
    if (alerts.length > 0) {
      yield* retried(store.append(alerts));
    }
    cursor = page.cursor;
    if (page.hasMore) {
      continue;
    }
    if (replaying) {
      replaying = false;
    } else {
      yield* Effect.sleep(PAUSE);
    }
  }
});

/** Updates the features with each event, and returns the alerts to store. Replayed events raise none. */
const processPage = Effect.fnUntraced(function* (
  { store, typeInference, observationOf, findingsAt }: MonitorContext,
  events: readonly BaseEvent[],
  replaying: boolean,
) {
  const alerts: MonitoringEvent[] = [];
  for (const event of events) {
    const observation = observationOf(event);
    if (observation === undefined) {
      continue;
    }
    if (
      typeInference !== undefined &&
      !replaying &&
      observation.result === "allowed" &&
      observation.messageTypes.length === 0
    ) {
      yield* retried(inferMessageTypes(store, typeInference, observation));
    }
    const findings = findingsAt(observation);
    if (replaying || findings.length === 0) {
      continue;
    }
    const { conversationId, message } = observation;
    const timestamp = yield* Clock.currentTimeMillis;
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
  return alerts;
});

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
