/**
 * @file A signature file supplies configuration fields. Each signature class
 * defines how monitoring counts matching observations.
 */

import { Schema } from "effect";
import { MessageTypeRef } from "../norms/index.js";
import {
  createClientCount,
  createCount,
  createIncrease,
  createScore,
  type MonitoringAggregate,
} from "./aggregates.js";
import {
  MonitoringAlertEvent,
  type MonitoringConditions,
  type MonitoringSignature,
} from "./runner.js";

const ABUSER_ABANDONMENT = 0.8;
/**
 * The likelihood ratio threshold uses a 99% detection target and a 5% false
 * positive target.
 */
const ABUSER_SCORE = Math.log(0.99 / 0.05);

const threshold = Schema.Int.pipe(Schema.positive());

/**
 * The signature compares a rolling count with a threshold at each matching
 * event.
 *
 * @category Signatures
 */
class CountSignature extends Schema.Class<CountSignature>("CountSignature")({
  /** The window excludes observations exactly this many hours old. */
  windowHours: Schema.Positive,
  /** The count must reach at least this value. */
  threshold,
}) {
  createConditions(): MonitoringConditions {
    return [
      {
        name: "count",
        aggregate: this.createAggregate(),
        threshold: this.threshold,
      },
    ];
  }

  createAggregate(): MonitoringAggregate {
    return createCount(this.windowHours);
  }
}

/**
 * A Client Agent started at least `threshold` conversations.
 *
 * @category Signatures
 */
class ClientConversationsStarted
  extends CountSignature.extend<ClientConversationsStarted>(
    "ClientConversationsStarted",
  )({
    type: Schema.Literal("client-conversations-started"),
  })
  implements MonitoringSignature
{
  readonly weights = { "conversations-started": 1 };
  readonly isPerClient = true;
}

/**
 * In one Client Agent’s conversations, the agents exchanged at least
 * `threshold` messages of this type.
 *
 * @category Signatures
 */
class ClientMessagesDelivered
  extends CountSignature.extend<ClientMessagesDelivered>(
    "ClientMessagesDelivered",
  )({
    type: Schema.Literal("client-messages-delivered"),
    messageType: MessageTypeRef,
  })
  implements MonitoringSignature
{
  readonly weights = { "messages-delivered": 1 };
  readonly isPerClient = true;
}

/**
 * In a Client Agent’s conversations, at least `threshold` more instances of the
 * norm started than ended.
 *
 * @category Signatures
 */
class ClientUnfinishedInstances
  extends CountSignature.extend<ClientUnfinishedInstances>(
    "ClientUnfinishedInstances",
  )({
    type: Schema.Literal("client-unfinished-instances"),
    norm: MessageTypeRef.fields.norm,
  })
  implements MonitoringSignature
{
  readonly weights = { "instances-started": 1, "instances-ended": -1 };
  readonly isPerClient = true;
}

/**
 * A Client Agent abandons far more instances than usual, over all time. Its
 * score goes up with each instance it abandons and down with each it completes
 * (a threshold random walk).
 *
 * @category Signatures
 */
class ClientAbandonment
  extends Schema.Class<ClientAbandonment>("ClientAbandonment")({
    type: Schema.Literal("client-abandonment"),
    /** The share of instances that legitimate Client Agents abandon, above 0 and below 0.8. */
    usualAbandonment: Schema.Number.pipe(
      Schema.greaterThan(0),
      Schema.lessThan(ABUSER_ABANDONMENT),
    ),
  })
  implements MonitoringSignature
{
  readonly isPerClient = true;
  readonly createConditions = (): MonitoringConditions => [
    {
      name: "abandonment score",
      aggregate: createScore(ABUSER_SCORE),
      threshold: ABUSER_SCORE,
    },
  ];

  get weights() {
    const usual = this.usualAbandonment;
    return {
      "instances-abandoned": Math.log(ABUSER_ABANDONMENT / usual),
      "instances-completed": Math.log((1 - ABUSER_ABANDONMENT) / (1 - usual)),
    };
  }
}

/**
 * Across all conversations, the agents exchanged at least `threshold`
 * messages of this type.
 *
 * @category Signatures
 */
class TotalMessagesDelivered
  extends CountSignature.extend<TotalMessagesDelivered>(
    "TotalMessagesDelivered",
  )({
    type: Schema.Literal("total-messages-delivered"),
    messageType: MessageTypeRef,
  })
  implements MonitoringSignature
{
  readonly weights = { "messages-delivered": 1 };
  readonly isPerClient = false;
}

/**
 * At least `threshold` distinct Client Agents sent or received a message of
 * this type.
 *
 * @category Signatures
 */
class MessageTypeClients
  extends CountSignature.extend<MessageTypeClients>("MessageTypeClients")({
    type: Schema.Literal("message-type-clients"),
    messageType: MessageTypeRef,
  })
  implements MonitoringSignature
{
  readonly weights = { "messages-delivered": 1 };
  readonly isPerClient = false;

  override createAggregate() {
    return createClientCount(this.windowHours);
  }
}

/**
 * A signature raises an alert when the count reaches `threshold` and the
 * excess reaches `increaseThreshold`. The excess grows with each increase in
 * the count and drains at twice the usual hourly rate (CUSUM). The usual rate
 * starts at zero. It tracks an exponentially weighted moving average of
 * hourly increases with a one-day half-life. It excludes the current hour and
 * the previous two hours.
 *
 * @category Signatures
 */
class IncreaseSignature extends CountSignature.extend<IncreaseSignature>(
  "IncreaseSignature",
)({
  messageType: MessageTypeRef,
  /** The minimum excess above the usual rate. */
  increaseThreshold: threshold,
}) {
  readonly weights = { "messages-delivered": 1 };
  readonly isPerClient = false;

  override createConditions(): MonitoringConditions {
    return [
      {
        name: "increase above the usual rate",
        aggregate: createIncrease(this.createAggregate()),
        threshold: this.increaseThreshold,
      },
      ...super.createConditions(),
    ];
  }
}

/**
 * The count of `total-messages-delivered` increases much faster than usual.
 *
 * @category Signatures
 */
class TotalMessagesDeliveredIncrease
  extends IncreaseSignature.extend<TotalMessagesDeliveredIncrease>(
    "TotalMessagesDeliveredIncrease",
  )({
    type: Schema.Literal("total-messages-delivered-increase"),
  })
  implements MonitoringSignature {}

/**
 * The count of `message-type-clients` increases much faster than usual.
 *
 * @category Signatures
 */
class MessageTypeClientsIncrease
  extends IncreaseSignature.extend<MessageTypeClientsIncrease>(
    "MessageTypeClientsIncrease",
  )({
    type: Schema.Literal("message-type-clients-increase"),
  })
  implements MonitoringSignature
{
  override createAggregate() {
    return createClientCount(this.windowHours);
  }
}

const SIGNATURE_TYPES = [
  ClientConversationsStarted,
  ClientMessagesDelivered,
  ClientUnfinishedInstances,
  ClientAbandonment,
  TotalMessagesDelivered,
  MessageTypeClients,
  TotalMessagesDeliveredIncrease,
  MessageTypeClientsIncrease,
] as const;

/** The `type` in each file selects the schema for that signature. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- Monitoring decodes its signature files with this schema.
export const signatureConfig = Schema.Record({
  key: MonitoringAlertEvent.fields.signature,
  value: Schema.Union(...SIGNATURE_TYPES),
});

/** Monitoring uses each signature’s configuration name in its alerts. */
export type SignatureConfig = Readonly<
  Record<MonitoringAlertEvent["signature"], MonitoringSignature>
>;
