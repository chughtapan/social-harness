/**
 * @file Monitoring, which reads the messages the firewall checked and appends
 * an alert for each finding of the signatures in its configuration. It never
 * blocks a message.
 *
 * Each event gives observations, and each observation adds one to a feature. A
 * signature is a query: it reads features, filters and groups their
 * observations, and aggregates each group over time. A group that reaches the
 * thresholds is a finding, which is stored as one alert.
 * In this folder, a function whose name starts with `create` returns something
 * that keeps state from one observation to the next.
 */

import {
  Clock,
  Config,
  Effect,
  Metric,
  MetricBoundaries,
  Record as Records,
  Schedule,
  Schema,
} from "effect";
import type { DecisionConfig } from "../decision-provider.js";
import type { EventStore } from "../storage.js";
import type { TypeInferenceConfig } from "./type-inference.js";
import { BaseEvent, type EventRegistry } from "../events.js";
import { AgentCard } from "../identity.js";
import { MsgId } from "../messages.js";
import { findMessageType, MessageTypeRef, type Norm } from "../norms/index.js";
import { createObservationReader } from "./observations.js";
import { createSignatureRunner } from "./runner.js";
import { type SignatureConfig, signatureConfig } from "./signatures.js";

/** The schema of a deployment's signatures, and what it decodes to. */
export { type SignatureConfig, signatureConfig } from "./signatures.js";
/** What monitoring needs to infer message types. */
export type { TypeInferenceConfig } from "./type-inference.js";

/** How long to wait for new events after reading them all, and before a failed query is tried again. */
const PAUSE = "1 second";

const monitoringDelay = Metric.histogram(
  "sharness.monitoring.delay",
  MetricBoundaries.exponential({ start: 0.001, factor: 2, count: 16 }),
  "Time from an event's timestamp until monitoring has observed it",
).pipe(Metric.tagged("unit", "s"));

const monitoringEnvironment = Config.all({
  /** Default false. Whether monitoring infers the message types of a `say`. */
  SHARNESS_INFER_MESSAGE_TYPES: Config.boolean(
    "SHARNESS_INFER_MESSAGE_TYPES",
  ).pipe(Config.withDefault(false)),
});

/**
 * What monitoring does beside running the signatures in the directory.
 *
 * @category Monitoring variables
 */
type MonitoringVariables = Config.Config.Success<typeof monitoringEnvironment>;

const AlertEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("alert"),
  /** The signature that raised the alert. */
  signature: signatureConfig.key,
  /** The message at which the signature raised the alert. */
  msgId: MsgId,
  /** The Client Agent the alert names, if one. */
  client: Schema.optional(AgentCard),
  /** The message type the alert names, if one. */
  messageType: Schema.optional(MessageTypeRef),
  /** The norm the alert names, if one. */
  norm: Schema.optional(MessageTypeRef.fields.norm),
  /** Why the signature raised the alert. */
  reason: Schema.String,
});
/**
 * An alert in the event store.
 *
 * @category Alert event
 */
type AlertEvent = typeof AlertEvent.Type;

declare module "../events.js" {
  interface EventTypes {
    readonly alert: AlertEvent;
  }
}

const decodeSignatures = Schema.decodeUnknown(
  Schema.Record({
    key: signatureConfig.key,
    value: Schema.parseJson(signatureConfig.value),
  }),
);

/** What monitoring runs. */
export interface MonitoringConfig {
  readonly signatures: SignatureConfig;
  /** Set if monitoring infers the message types of each new `say`. */
  readonly typeInference?: TypeInferenceConfig;
}

/**
 * What monitoring runs: the signatures in `signatureTexts`, the text of each
 * signature file under the signature's name, and type inference if
 * `SHARNESS_INFER_MESSAGE_TYPES` is on. Returns nothing if there are no
 * signature files. Fails with what is wrong if a text is not a signature, a
 * signature names a norm or message type that is not in `norms`, or type
 * inference is on without a decision provider.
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
  if (signatureTexts.size === 0) {
    return undefined;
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

/** Registers the alert event. */
export function registerMonitoringEvents(registry: EventRegistry) {
  return registry.register("alert", AlertEvent);
}

/**
 * Starts monitoring in the background, and returns its fiber. Its history ends
 * at the last event stored now. The events of the history are observed too, and
 * what the signatures find in them is dropped. With `config.typeInference`,
 * monitoring infers and stores the message types of each new `say`, and counts
 * it under them.
 */
export const startMonitoring = Effect.fn("startMonitoring")(function* (
  store: EventStore,
  registry: EventRegistry,
  norms: readonly Norm[],
  { signatures, typeInference }: MonitoringConfig,
) {
  const allowed = yield* registry.lookup("allowed");
  const blocked = yield* registry.lookup("blocked");
  const historyEnd = BigInt(yield* retried(store.lastCursor));
  const readObservations = createObservationReader(store, {
    norms,
    typeInference,
    isFirewallEvent: Schema.is(Schema.Union(allowed, blocked)),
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
        const delaySeconds = (timestamp - event.timestamp) / 1000;
        yield* Metric.update(monitoringDelay, delaySeconds);
        const alerts = found.map(
          (finding): AlertEvent => ({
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

/** Fails if a signature names a norm or message type that is not published. */
function checkSignatures(norms: readonly Norm[], signatures: SignatureConfig) {
  return Effect.gen(function* () {
    for (const [signature, config] of Records.toEntries(signatures)) {
      const { norm, messageType } = config;
      const isPublished =
        messageType === undefined
          ? norm === undefined || norms.some(({ name }) => name === norm)
          : findMessageType(norms, messageType) !== undefined;
      if (!isPublished) {
        const named = messageType
          ? `${messageType.norm}.${messageType.type}`
          : norm;
        return yield* Effect.fail(
          `The signature ${signature} names ${named}, which is not published. Publish the norm or correct the signature.`,
        );
      }
    }
  });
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
