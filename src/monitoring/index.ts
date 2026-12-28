/**
 * @file Monitoring reads conversation events and records alerts without
 * blocking messages.
 */

import {
  Clock,
  Config,
  Context,
  Effect,
  Fiber,
  Layer,
  Metric,
  MetricBoundaries,
  Record as Records,
  Schedule,
  Schema,
  Stream,
} from "effect";
import type { DecisionConfig } from "../decision-provider.js";
import { findMessageType, type Norm } from "../norms/index.js";
import { type Cursor, EventStore, type StoredEvent } from "../storage.js";
import { createObservationReader, OBSERVED_EVENTS } from "./observations.js";
import { createSignatureRunner, MonitoringAlertEvent } from "./runner.js";
import { type SignatureConfig, signatureConfig } from "./signatures.js";
import {
  MonitoringTypeInferenceRunEvent,
  type TypeInferenceConfig,
} from "./type-inference.js";

/** Each signature file supplies one entry under the name its alerts carry. */
export { type SignatureConfig, signatureConfig } from "./signatures.js";
/** Monitoring uses the decision provider to classify plain text. */
export type { TypeInferenceConfig } from "./type-inference.js";

const PAUSE = "1 second";

const monitoringDelay = Metric.histogram(
  "sharness.monitoring.delay",
  MetricBoundaries.exponential({ start: 0.001, factor: 2, count: 16 }),
  "Time from an event's timestamp until monitoring has observed it",
).pipe(Metric.tagged("unit", "s"));

const monitoringEnvironment = Config.all({
  /**
   * Infer message types for `say` messages. Defaults to false.
   * Enabling inference requires a decision provider even without signatures.
   */
  SHARNESS_INFER_MESSAGE_TYPES: Config.boolean(
    "SHARNESS_INFER_MESSAGE_TYPES",
  ).pipe(Config.withDefault(false)),
});

/** @category Monitoring variables */
type MonitoringVariables = Config.Config.Success<typeof monitoringEnvironment>;

const decodeSignatures = Schema.decodeUnknown(
  Schema.Record({
    key: signatureConfig.key,
    value: Schema.parseJson(signatureConfig.value),
  }),
);

/** The schemas of the monitoring events. */
export const monitoringEventSchemas = {
  "monitoring.alert": Schema.typeSchema(MonitoringAlertEvent),
  "monitoring.type-inference-run": Schema.typeSchema(
    MonitoringTypeInferenceRunEvent,
  ),
};

/** Monitoring shares one inference configuration across all signatures. */
export interface MonitoringConfig {
  readonly signatures: SignatureConfig;
  readonly typeInference?: TypeInferenceConfig;
}

/** Records an alert each time a signature raises one. */
export interface Monitoring {
  /** Waits until monitoring stops, which happens only if it fails. */
  readonly join: Effect.Effect<void>;
  /** Waits for pending observations and their writes while delivery is paused. */
  readonly drain: Effect.Effect<void>;
}
/** The server's monitoring. */
export const Monitoring = Context.GenericTag<Monitoring>("Monitoring");

/**
 * Reads signature files by signature name. Rejects invalid signatures and
 * unknown norms or message types. Enabling `SHARNESS_INFER_MESSAGE_TYPES`
 * requires a decision provider even if no signatures exist.
 */
export const monitoringConfig = Effect.fn("monitoringConfig")(function* (
  norms: readonly Norm[],
  signatureTexts: ReadonlyMap<string, string>,
  decisions?: DecisionConfig,
) {
  const variables: MonitoringVariables = yield* monitoringEnvironment;
  const infers = variables.SHARNESS_INFER_MESSAGE_TYPES;
  if (infers && decisions === undefined) {
    return yield* Effect.fail(
      "SHARNESS_INFER_MESSAGE_TYPES is on, but no decision provider infers message types. Set the decision provider variables or turn it off.",
    );
  }
  const signatures = yield* Effect.mapError(
    decodeSignatures(Object.fromEntries(signatureTexts)),
    ({ message }) => `The signatures are invalid: ${message}`,
  );
  yield* checkSignatures(norms, signatures);
  const config: MonitoringConfig = {
    signatures,
    typeInference: infers ? decisions : undefined,
  };
  return config;
});

/** Monitoring runs until the layer's scope closes. */
export function monitoringLayer(
  norms: readonly Norm[],
  config: MonitoringConfig,
) {
  return Layer.scoped(Monitoring, startMonitoring(norms, config));
}

/**
 * Starts a scoped background fiber. Monitoring replays stored events to
 * rebuild signature state. Only new events can trigger fresh inference or
 * append alerts.
 */
const startMonitoring = Effect.fn("startMonitoring")(function* (
  norms: readonly Norm[],
  { signatures, typeInference }: MonitoringConfig,
) {
  const hasSignatures = !Records.isEmptyRecord(signatures);
  if (!hasSignatures && !typeInference) {
    return Monitoring.of({ join: Effect.never, drain: Effect.void });
  }
  const store = yield* EventStore;
  const historyEnd = yield* retried(store.lastCursor);
  const readObservations = createObservationReader(norms, typeInference);
  const runners = Records.toEntries(signatures).map(([name, signature]) =>
    createSignatureRunner(name, signature),
  );

  const observe = Effect.fnUntraced(function* (
    event: StoredEvent<keyof typeof OBSERVED_EVENTS>,
    isNew: boolean,
  ) {
    const observations = yield* retried(readObservations(event, isNew));
    const timestamp = yield* Clock.currentTimeMillis;
    const alerts = runners.flatMap(
      (alertAt) => alertAt(observations, timestamp) ?? [],
    );
    if (!isNew) {
      return;
    }
    const delaySeconds = (timestamp - event.timestamp) / 1000;
    yield* Metric.update(monitoringDelay, delaySeconds);
    yield* retried(store.append(alerts));
  });
  const progress = yield* Effect.makeLatch();
  const filter = OBSERVED_EVENTS;
  let cursor: Cursor | undefined = hasSignatures ? undefined : historyEnd;
  const monitoring = Effect.gen(function* () {
    let page;
    do {
      page = yield* retried(
        store.readPage({ filter, cursor, through: historyEnd }),
      );
      for (const event of page.entries) {
        yield* observe(event, false);
      }
      cursor = page.cursor;
    } while (page.hasMore);
    yield* progress.open;

    // A failed subscription resumes after the last event fully processed.
    const events = Stream.suspend(() => store.subscribe({ filter, cursor }));
    const observeLive = Effect.fnUntraced(function* (
      event: StoredEvent<keyof typeof OBSERVED_EVENTS>,
    ) {
      yield* observe(event, true);
      cursor = event.cursor;
      yield* progress.open;
    });
    const live = Stream.runForEach(events, observeLive);
    yield* retried(live);
  });
  const fiber = yield* Effect.forkScoped(monitoring);
  const drain = Effect.gen(function* () {
    for (;;) {
      // Arm the latch before reading so progress during the query wakes us.
      yield* progress.close;
      const page = yield* retried(store.readPage({ filter, cursor }));
      if (page.entries.length === 0) {
        return;
      }
      yield* progress.await;
    }
  });
  const join = Fiber.join(fiber);
  return Monitoring.of({ join, drain: Effect.raceFirst(drain, join) });
});

function checkSignatures(norms: readonly Norm[], signatures: SignatureConfig) {
  return Effect.gen(function* () {
    for (const [signature, config] of Records.toEntries(signatures)) {
      const { norm, messageType } = config;
      const isKnown =
        messageType === undefined
          ? norm === undefined || norms.some(({ name }) => name === norm)
          : findMessageType(norms, messageType) !== undefined;
      if (!isKnown) {
        const named = messageType
          ? `${messageType.norm}.${messageType.type}`
          : norm;
        return yield* Effect.fail(
          `The signature ${signature} names ${named}, which the server does not have. Add the norm or correct the signature.`,
        );
      }
    }
  });
}

/** Retries SQL failures indefinitely. Other errors terminate the fiber. */
function retried<A, E extends { readonly _tag: string }, R>(
  query: Effect.Effect<A, E, R>,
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
