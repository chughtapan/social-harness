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
import {
  createSignatureRunner,
  MonitoringAlertEvent,
  MonitoringSignatureActivityEvent,
} from "./runner.js";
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

/**
 * A deployment can enable type inference for plain text.
 *
 * @category Monitoring variables
 */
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
  "monitoring.signature-activity": Schema.typeSchema(
    MonitoringSignatureActivityEvent,
  ),
  "monitoring.type-inference-run": Schema.typeSchema(
    MonitoringTypeInferenceRunEvent,
  ),
};

/** Monitoring shares one inference configuration across all signatures. */
export interface MonitoringConfig {
  readonly signatures: SignatureConfig;
  /** These signatures also report activity while their conditions hold. */
  readonly recordActivityFor: ReadonlySet<string>;
  readonly typeInference?: TypeInferenceConfig;
}

/** Records an alert each time a signature raises one. */
export interface Monitoring {
  /** Waits until monitoring stops, which happens only if it fails. */
  readonly join: Effect.Effect<void>;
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
  recordActivityFor: ReadonlySet<string>,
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
    recordActivityFor,
    typeInference: infers ? decisions : undefined,
  };
  return config;
});

/** Monitoring runs until the layer's scope closes. Without signatures, it observes nothing. */
export function monitoringLayer(
  norms: readonly Norm[],
  config: MonitoringConfig,
) {
  return Layer.scoped(Monitoring, startMonitoring(norms, config));
}

/**
 * Starts a scoped background fiber. Monitoring replays stored events to
 * rebuild signature state. Only new events can trigger fresh inference or
 * append alerts or further activity.
 */
const startMonitoring = Effect.fn("startMonitoring")(function* (
  norms: readonly Norm[],
  { signatures, typeInference, recordActivityFor }: MonitoringConfig,
) {
  if (Records.isEmptyRecord(signatures)) {
    return Monitoring.of({ join: Effect.never });
  }
  const store = yield* EventStore;
  const historyEnd = BigInt(yield* retried(store.lastCursor));
  const readObservations = createObservationReader(norms, typeInference);
  const runners = Records.toEntries(signatures).map(([name, signature]) =>
    createSignatureRunner(name, signature, recordActivityFor.has(name)),
  );

  let cursor: Cursor | undefined;
  const observe = Effect.fnUntraced(function* (
    event: StoredEvent<keyof typeof OBSERVED_EVENTS>,
  ) {
    cursor = event.cursor;
    const isNew = BigInt(event.cursor) > historyEnd;
    const observations = yield* retried(readObservations(event, isNew));
    const timestamp = isNew ? yield* Clock.currentTimeMillis : undefined;
    const signatureEvents = runners.flatMap(
      (run) => run(observations, timestamp) ?? [],
    );
    if (timestamp === undefined) {
      return;
    }
    const delaySeconds = (timestamp - event.timestamp) / 1000;
    yield* Metric.update(monitoringDelay, delaySeconds);
    yield* retried(store.append(signatureEvents));
  });
  // A subscription that failed starts again after the last event observed.
  const events = Stream.suspend(() =>
    store.subscribe({ filter: OBSERVED_EVENTS, cursor }),
  );
  const monitoring = retried(Stream.runForEach(events, observe));
  const fiber = yield* Effect.forkScoped(monitoring);
  return Monitoring.of({ join: Fiber.join(fiber) });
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
