/**
 * @file Monitoring, which reads the messages the firewall checked and appends
 * an alert for each finding of the signatures the settings name. It never
 * blocks a message.
 */

import { Clock, Effect, Schedule } from "effect";
import type { EventStore, Store } from "../database.js";
import type { BaseEvent } from "../events.js";
import type { MsgId } from "../messages.js";
import type { Norms } from "../norms/index.js";
import type { TypeInferenceSettings } from "./type-inference.js";
import { observationReader } from "./observations.js";
import {
  type MonitoringFinding,
  type SignatureName,
  signatureRunner,
  type SignatureSettings,
} from "./signatures.js";

/** The schema of a deployment's signatures. */
export { signatureSettings } from "./signatures.js";
/** What monitoring needs to infer message types. */
export type { TypeInferenceSettings } from "./type-inference.js";

/**
 * Returns the monitoring to run once the server is listening. Its history
 * ends at the last event stored now. With `typeInference`, monitoring infers
 * and stores the message types of each new `say`, and counts it under them.
 */
export const openMonitoring = Effect.fn("openMonitoring")(function* (
  store: Store,
  norms: Norms["published"],
  signatures: SignatureSettings,
  typeInference?: TypeInferenceSettings,
) {
  const readHistory = yield* store.historyReader;
  const context: MonitorContext = {
    store,
    observationsOf: observationReader(store, { norms, typeInference }),
    findingsAt: signatureRunner(signatures),
  };
  return monitor(context, readHistory);
});

/** What `monitor` keeps between pages of events. */
interface MonitorContext {
  readonly store: Store;
  readonly observationsOf: ReturnType<typeof observationReader>;
  readonly findingsAt: ReturnType<typeof signatureRunner>;
}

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
    for (const event of page.entries) {
      yield* processEvent(context, event, replaying);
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

/** How long to wait for new events after reading them all, and before a failed query is tried again. */
const PAUSE = "1 second";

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

/** Updates the features with an event, and stores an alert for each finding. A replayed event raises none. */
function processEvent(
  { store, observationsOf, findingsAt }: MonitorContext,
  event: BaseEvent,
  replaying: boolean,
) {
  return Effect.gen(function* () {
    const observations = yield* retried(observationsOf(event, !replaying));
    const timestamp = yield* Clock.currentTimeMillis;
    const alerts = observations.flatMap((observation) =>
      findingsAt(observation).map(
        (finding): MonitoringEvent => ({
          type: "alert",
          conversationId: observation.conversationId,
          timestamp,
          msgId: observation.message.id,
          ...finding,
        }),
      ),
    );
    if (!replaying) {
      yield* retried(store.append(alerts));
    }
  });
}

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
