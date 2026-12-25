/**
 * @file Monitoring, which reads the messages the firewall checked and appends
 * an alert for each finding of the signatures the settings name. It never
 * blocks a message.
 *
 * Each event gives observations. A feature counts observations. A signature
 * reads features and returns findings. Each finding is stored as one alert.
 * In this folder, a function whose name starts with `create` returns something
 * that keeps state from one observation to the next.
 */

import { Clock, Effect, Schedule } from "effect";
import type { Store } from "../database.js";
import type { BaseEvent } from "../events.js";
import type { MsgId } from "../messages.js";
import type { Norms } from "../norms/index.js";
import type { TypeInferenceSettings } from "./type-inference.js";
import {
  createObservationReader,
  type MonitoringObservation,
} from "./observations.js";
import {
  createSignatureRunner,
  type MonitoringFinding,
  type SignatureName,
  type SignatureSettings,
} from "./signatures.js";

/** The schema of a deployment's signatures. */
export { signatureSettings } from "./signatures.js";
/** What monitoring needs to infer message types. */
export type { TypeInferenceSettings } from "./type-inference.js";

/** How long to wait for new events after reading them all, and before a failed query is tried again. */
const PAUSE = "1 second";

/**
 * Starts monitoring in the background, and returns its fiber. Its history ends
 * at the last event stored now. The events of the history update features, and
 * what the signatures find in them is dropped. With `typeInference`,
 * monitoring infers and stores the message types of each new `say`, and counts
 * it under them.
 */
export const startMonitoring = Effect.fn("startMonitoring")(function* (
  store: Store,
  norms: Norms["published"],
  signatures: SignatureSettings,
  typeInference?: TypeInferenceSettings,
) {
  const readHistory = yield* store.historyReader;
  const readObservations = createObservationReader(store, {
    norms,
    typeInference,
  });
  const runSignatures = createSignatureRunner(signatures);

  const monitoring = Effect.gen(function* () {
    let cursor: string | undefined;
    let inHistory = true;
    for (;;) {
      const read = inHistory ? readHistory : store.read;
      const page = yield* retried(read({ cursor }));
      for (const event of page.entries) {
        const observations = yield* retried(
          readObservations(event, !inHistory),
        );
        const timestamp = yield* Clock.currentTimeMillis;
        const alerts = observations.flatMap((observation) =>
          alertsFrom(observation, runSignatures(observation), timestamp),
        );
        if (!inHistory) {
          yield* retried(store.append(alerts));
        }
      }
      cursor = page.cursor;
      if (page.hasMore) {
        continue;
      }
      if (!inHistory) {
        yield* Effect.sleep(PAUSE);
      }
      inHistory = false;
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

/** The alerts for what the signatures found at an observation. */
function alertsFrom(
  { conversationId, message }: MonitoringObservation,
  findings: ReturnType<ReturnType<typeof createSignatureRunner>>,
  timestamp: number,
) {
  return findings.map(
    (finding): MonitoringEvent => ({
      type: "alert",
      conversationId,
      timestamp,
      msgId: message.id,
      ...finding,
    }),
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
  /** The message at which it raised the alert. */
  readonly msgId: MsgId;
}
