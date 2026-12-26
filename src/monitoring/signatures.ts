/**
 * @file The signature types a deployment can use. A signature type is a class:
 * its fields are what a signature file holds, and its other members are its
 * query.
 */

import { Schema } from "effect";
import type { MonitoringConditions, MonitoringSignature } from "./runner.js";
import { MessageTypeRef } from "../norms/index.js";
import {
  createClientCount,
  createCount,
  createIncrease,
  createScore,
  type MonitoringAggregate,
} from "./aggregates.js";

/** The share of instances an abuser is assumed to abandon. */
const ABUSER_ABANDONMENT = 0.8;
/** The score at which the random walk is 99% sure of an abuser, at a 5% chance of a false one. */
const ABUSER_SCORE = Math.log(0.99 / 0.05);

const SignatureName = Schema.NonEmptyTrimmedString.pipe(
  Schema.brand("SignatureName"),
);

/**
 * The name a deployment assigns to a signature.
 *
 * @category Alert event
 */
export type SignatureName = typeof SignatureName.Type;

const threshold = Schema.Int.pipe(Schema.positive());

/**
 * A signature that counts over a window.
 *
 * @category Signatures
 */
class CountSignature extends Schema.Class<CountSignature>("CountSignature")({
  /** How many hours before each message the count covers. */
  windowHours: Schema.Positive,
  /** The count at which the signature raises an alert. */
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

  /** Creates the aggregate that counts one group. */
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
 * At least `threshold` messages of the message type were delivered in a Client
 * Agent’s
 * conversations.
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
 * At least `threshold` messages of the message type were delivered on the whole
 * server.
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
 * At least `threshold` Client Agents had a message of the message type delivered
 * in their
 * conversations.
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
 * A signature that raises an alert when a count of one message type increases
 * much faster than usual. The excess gains each increase of the count and
 * drains at twice the usual hourly rate (CUSUM). The signature raises an alert
 * when the excess reaches `increaseThreshold` and the count is at least
 * `threshold`. The usual rate is what the count increased by in an hour,
 * averaged over every hour but the current one and the two before it. An hour's
 * weight in the average halves each day. The usual rate is zero on a new server.
 *
 * @category Signatures
 */
class IncreaseSignature extends CountSignature.extend<IncreaseSignature>(
  "IncreaseSignature",
)({
  messageType: MessageTypeRef,
  /** The excess at which the signature raises an alert. */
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

/** The signature types a deployment can use. A signature file's `type` picks one. */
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

/** Each signature under the name its alerts carry. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The settings loader decodes the signatures directory with this schema.
export const signatureSettings = Schema.Record({
  key: SignatureName,
  value: Schema.Union(...SIGNATURE_TYPES),
});

/** The decoded signatures of a deployment, each under its name. */
export type SignatureSettings = Readonly<
  Record<SignatureName, MonitoringSignature>
>;
