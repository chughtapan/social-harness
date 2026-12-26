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

import {
  Clock,
  Config,
  Effect,
  Record as Records,
  Schedule,
  Schema,
} from "effect";
import type { BaseEvent, EventStore } from "../database.js";
import type { DecisionSettings } from "../decision-provider.js";
import type { TypeInferenceSettings } from "./type-inference.js";
import { findMessageType, type Norm } from "../norms/index.js";
import { createObservationReader } from "./observations.js";
import { createSignatureRunner, type MonitoringFinding } from "./runner.js";
import {
  type SignatureName,
  type SignatureSettings,
  signatureSettings,
} from "./signatures.js";

/** The schema of a deployment's signatures, and what it decodes to. */
export { type SignatureSettings, signatureSettings } from "./signatures.js";
/** What monitoring needs to infer message types. */
export type { TypeInferenceSettings } from "./type-inference.js";

/** How long to wait for new events after reading them all, and before a failed query is tried again. */
const PAUSE = "1 second";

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

const decodeSignatures = Schema.decodeUnknown(
  Schema.Record({
    key: signatureSettings.key,
    value: Schema.parseJson(signatureSettings.value),
  }),
);

/** What monitoring runs. */
export interface MonitoringSettings {
  readonly signatures: SignatureSettings;
  /** Set if monitoring infers the message types of each new `say`. */
  readonly typeInference?: TypeInferenceSettings;
}

/**
 * What monitoring runs: the signatures in `signatureTexts`, the text of each
 * signature file under the signature's name, and type inference if
 * `SHARNESS_INFER_MESSAGE_TYPES` is on. Returns nothing if there are no
 * signature files. Fails with what is wrong if a text is not a signature, a
 * signature names a norm or message type that is not in `norms`, or type
 * inference is on without a decision provider.
 */
export const monitoringSettings = Effect.fn("monitoringSettings")(function* (
  norms: readonly Norm[],
  signatureTexts: ReadonlyMap<string, string>,
  decisions?: DecisionSettings,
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
  const settings: MonitoringSettings = {
    signatures,
    typeInference: infers ? decisions : undefined,
  };
  return settings;
});

/**
 * Starts monitoring in the background, and returns its fiber. Its history ends
 * at the last event stored now. The events of the history are observed too, and
 * what the signatures find in them is dropped. With `settings.typeInference`,
 * monitoring infers and stores the message types of each new `say`, and counts
 * it under them.
 */
export const startMonitoring = Effect.fn("startMonitoring")(function* (
  store: EventStore,
  norms: readonly Norm[],
  { signatures, typeInference }: MonitoringSettings,
) {
  const historyEnd = BigInt(yield* retried(store.lastCursor));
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
function checkSignatures(
  norms: readonly Norm[],
  signatures: SignatureSettings,
) {
  return Effect.gen(function* () {
    for (const [signature, setting] of Records.toEntries(signatures)) {
      const { norm, messageType } = setting;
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

/**
 * An alert in the event store.
 *
 * @category Alert event
 */
interface AlertEvent extends BaseEvent, MonitoringFinding {
  readonly type: "alert";
  /** The signature that raised the alert. */
  readonly signature: SignatureName;
}
