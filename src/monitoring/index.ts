/**
 * @file Monitoring, which reads the messages the firewall checked and appends
 * an alert for each finding of the signatures the settings name. It never
 * blocks a message.
 *
 * Each event gives observations, and each observation adds one to a feature. A
 * signature is a query: it reads features, filters and groups their
 * observations, and aggregates each group over time. A group that reaches the
 * thresholds is a finding, which is stored as one alert.
 * In this folder, a function whose name starts with `create` returns something
 * that keeps state from one observation to the next.
 */

import { Clock, Effect, Record as Records, Schedule } from "effect";
import type { BaseEvent, EventStore } from "../database.js";
import type { CompiledNorm } from "../norms/index.js";
import type { SignatureName, SignatureSettings } from "./signatures.js";
import type { TypeInferenceSettings } from "./type-inference.js";
import { createObservationReader } from "./observations.js";
import { createSignatureRunner, type MonitoringFinding } from "./runner.js";

/** The schema of a deployment's signatures, and what it decodes to. */
export { type SignatureSettings, signatureSettings } from "./signatures.js";
/** What monitoring needs to infer message types. */
export type { TypeInferenceSettings } from "./type-inference.js";

/** How long to wait for new events after reading them all, and before a failed query is tried again. */
const PAUSE = "1 second";

/**
 * Starts monitoring in the background, and returns its fiber. Its history ends
 * at the last event stored now. The events of the history are observed too, and
 * what the signatures find in them is dropped. With `typeInference`,
 * monitoring infers and stores the message types of each new `say`, and counts
 * it under them.
 */
export const startMonitoring = Effect.fn("startMonitoring")(function* (
  store: EventStore,
  norms: readonly CompiledNorm[],
  signatures: SignatureSettings,
  typeInference?: TypeInferenceSettings,
) {
  const historyEnd = BigInt(yield* store.lastCursor);
  const readObservations = createObservationReader(store, {
    norms,
    typeInference,
  });
  const runners = Records.toEntries(signatures).map(([name, signature]) => ({
    name,
    findAt: createSignatureRunner(signature),
  }));

  const monitoring = Effect.gen(function* () {
    let cursor: string | undefined;
    for (;;) {
      const page = yield* retried(store.readPage({ cursor }));
      for (const event of page.entries) {
        const isNew = BigInt(event.cursor) > historyEnd;
        const observations = yield* retried(readObservations(event, isNew));
        // The history is run too, so that the signatures count it.
        const found = runners.flatMap(({ name, findAt }) => {
          const finding = findAt(observations);
          return finding === undefined ? [] : [{ ...finding, signature: name }];
        });
        if (!isNew) {
          continue;
        }
        const timestamp = yield* Clock.currentTimeMillis;
        const alerts = found.map(
          (finding): MonitoringEvent => ({
            ...finding,
            type: "alert",
            timestamp,
          }),
        );
        yield* retried(store.append(alerts));
      }
      cursor = page.cursor;
      if (page.entries.length === 0) {
        yield* Effect.sleep(PAUSE);
      }
    }
  });
  return yield* Effect.forkScoped(monitoring);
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

/**
 * An alert in the event store.
 *
 * @category Alert event
 */
interface MonitoringEvent extends BaseEvent, MonitoringFinding {
  readonly type: "alert";
  /** The signature that raised the alert. */
  readonly signature: SignatureName;
}
