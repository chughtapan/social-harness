/**
 * @file Monitoring, which reads the messages the firewall checked and appends
 * an alert for each finding of the signatures the settings name. It never
 * blocks a message.
 */

import { Clock, Effect, Schedule } from "effect";
import type { EventStore } from "../database.js";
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

/** The schema of a deployment's signatures. */
export { signatureSettings } from "./signatures.js";

/** How long to wait for new events after reading them all, and before a failed query is tried again. */
const PAUSE = "1 second";

/**
 * An alert in the event store.
 *
 * @category Alert event
 */
export interface MonitoringEvent extends BaseEvent, MonitoringFinding {
  readonly type: "alert";
  /** The signature that raised the alert. */
  readonly signature: SignatureName;
  /** The message at which it raised the alert. */
  readonly msgId: MsgId;
  /** SPIKE. The judge's answer to the signature's question, if it has one. */
  readonly judgment?: Judgment;
}

/** SPIKE. What the judge answered about an alert. */
export interface Judgment {
  readonly choice: "real" | "false-alarm";
  /** The probability the judge gave "real". */
  readonly probability: number;
  /** How long the judge took, in milliseconds. */
  readonly milliseconds: number;
}

/** SPIKE. The stages after a signature: the judge, then the repair agent. */
export interface Cascade {
  /** Answers the signature's question about the alert's client. Undefined if the judge gave no answer. */
  readonly judge: (
    alert: MonitoringEvent,
    question: string,
    minimumProbability: number,
  ) => Effect.Effect<Judgment | undefined>;
  /** Hands the alert to the repair agent and returns at once. */
  readonly repair: (alert: MonitoringEvent) => Effect.Effect<void>;
}

/** What `monitor` keeps between pages of events. */
interface MonitorContext {
  readonly observationOf: ReturnType<typeof observationBuilder>;
  readonly findingsAt: ReturnType<typeof signatureRunner>;
  readonly signatures: SignatureSettings;
  readonly cascade?: Cascade;
}

/**
 * Runs the signatures on every event in the store. `readHistory` reads only the
 * events stored before the service accepted traffic. They update features, and
 * what the signatures find in them is dropped.
 */
export const monitor = Effect.fn("monitor")(function* (
  store: EventStore,
  readHistory: EventStore["read"],
  signatures: SignatureSettings,
  norms: readonly Norm[],
  cascade?: Cascade,
) {
  const context: MonitorContext = {
    observationOf: observationBuilder(norms),
    findingsAt: signatureRunner(signatures),
    signatures,
    cascade,
  };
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
      for (const alert of alerts) {
        const wantsRepair = signatures[alert.signature]?.onReal?.repair;
        if (alert.judgment?.choice === "real" && wantsRepair && cascade) {
          yield* cascade.repair(alert);
        }
      }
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
  { observationOf, findingsAt, signatures, cascade }: MonitorContext,
  events: readonly BaseEvent[],
  replaying: boolean,
) {
  const alerts: MonitoringEvent[] = [];
  for (const event of events) {
    const observation = observationOf(event);
    if (observation === undefined) {
      continue;
    }
    const findings = findingsAt(observation);
    if (replaying || findings.length === 0) {
      continue;
    }
    const { conversationId, message } = observation;
    const timestamp = yield* Clock.currentTimeMillis;
    for (const finding of findings) {
      const alert: MonitoringEvent = {
        type: "alert",
        conversationId,
        timestamp,
        msgId: message.id,
        ...finding,
      };
      const judge = signatures[finding.signature]?.judge;
      if (judge === undefined || cascade === undefined) {
        alerts.push(alert);
        continue;
      }
      const judgment = yield* cascade.judge(
        alert,
        judge.question,
        judge.minimumProbability ?? 0.8,
      );
      alerts.push({ ...alert, judgment });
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
