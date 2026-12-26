/**
 * @file The signature types a deployment can use. A signature type is a class:
 * its fields are what a signature file holds, and its other members are its
 * query.
 */

import { Schema } from "effect";
import type {
  MessageTypeSignature,
  MonitoringConditions,
  MonitoringSignature,
  NormSignature,
  UnfilteredSignature,
} from "./runner.js";
import { MessageTypeRef } from "../norms/index.js";
import {
  createClientCount,
  createIncrease,
  createScore,
  createSum,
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
  /** A whole number of one or more. */
  threshold,
}) {
  createConditions(): MonitoringConditions {
    return [
      {
        name: "count",
        aggregate: this.createCount(),
        threshold: this.threshold,
      },
    ];
  }

  /** Creates the aggregate that counts one group. */
  createCount(): MonitoringAggregate {
    return createSum(this.windowHours);
  }
}

/**
 * A Client Agent started `threshold` conversations.
 *
 * @category Signatures
 */
class ClientConversationLoad
  extends CountSignature.extend<ClientConversationLoad>(
    "ClientConversationLoad",
  )({
    type: Schema.Literal("client-conversation-load"),
  })
  implements UnfilteredSignature
{
  readonly features = { "conversations-started": 1 };
  readonly isPerClient = true;
}

/**
 * A Client Agent’s conversations had `threshold` allowed messages of the
 * message type.
 *
 * @category Signatures
 */
class ClientMessageTypeLoad
  extends CountSignature.extend<ClientMessageTypeLoad>("ClientMessageTypeLoad")(
    {
      type: Schema.Literal("client-message-type-load"),
      messageType: MessageTypeRef,
    },
  )
  implements MessageTypeSignature
{
  readonly features = { "messages-allowed": 1 };
  readonly isPerClient = true;
}

/**
 * In a Client Agent’s conversations, `threshold` more instances of the norm
 * started than ended.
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
  implements NormSignature
{
  readonly features = { "instances-started": 1, "instances-ended": -1 };
  readonly isPerClient = true;
}

/**
 * A Client Agent abandons far more instances than usual, over all time. Its
 * score goes up with each instance it abandons and down with each it completes
 * (a threshold random walk).
 *
 * @category Signatures
 */
class ClientReputation
  extends Schema.Class<ClientReputation>("ClientReputation")({
    type: Schema.Literal("client-reputation"),
    /** The share of instances that legitimate Client Agents abandon, above 0 and below 0.8. */
    usualAbandonment: Schema.Number.pipe(
      Schema.greaterThan(0),
      Schema.lessThan(ABUSER_ABANDONMENT),
    ),
  })
  implements UnfilteredSignature
{
  readonly isPerClient = true;
  readonly createConditions = (): MonitoringConditions => [
    {
      name: "abandonment score",
      aggregate: createScore(ABUSER_SCORE),
      threshold: ABUSER_SCORE,
    },
  ];

  get features() {
    const usual = this.usualAbandonment;
    return {
      "instances-abandoned": Math.log(ABUSER_ABANDONMENT / usual),
      "instances-completed": Math.log((1 - ABUSER_ABANDONMENT) / (1 - usual)),
    };
  }
}

/**
 * All conversations together had `threshold` allowed messages of the message
 * type.
 *
 * @category Signatures
 */
class MessageTypeLoad
  extends CountSignature.extend<MessageTypeLoad>("MessageTypeLoad")({
    type: Schema.Literal("message-type-load"),
    messageType: MessageTypeRef,
  })
  implements MessageTypeSignature
{
  readonly features = { "messages-allowed": 1 };
  readonly isPerClient = false;
}

/**
 * `threshold` Client Agents had an allowed message of the message type in their
 * conversations.
 *
 * @category Signatures
 */
class MessageTypeClients
  extends CountSignature.extend<MessageTypeClients>("MessageTypeClients")({
    type: Schema.Literal("message-type-clients"),
    messageType: MessageTypeRef,
  })
  implements MessageTypeSignature
{
  readonly features = { "messages-allowed": 1 };
  readonly isPerClient = false;

  override createCount() {
    return createClientCount(this.windowHours);
  }
}

/**
 * A signature that raises an alert when a count of one message type increases
 * much faster than usual: a sum that gains each increase of the count, and
 * drains toward zero at twice the usual hourly rate, reaches
 * `increaseThreshold` (CUSUM), while the count is at least `threshold`. The
 * usual rate is an average of past hours, and is zero on a new server.
 *
 * @category Signatures
 */
class IncreaseSignature extends CountSignature.extend<IncreaseSignature>(
  "IncreaseSignature",
)({
  messageType: MessageTypeRef,
  /** A whole number of one or more. */
  increaseThreshold: threshold,
}) {
  readonly features = { "messages-allowed": 1 };
  readonly isPerClient = false;

  override createConditions(): MonitoringConditions {
    return [
      {
        name: "increase above the usual rate",
        aggregate: createIncrease(this.createCount()),
        threshold: this.increaseThreshold,
      },
      ...super.createConditions(),
    ];
  }
}

/**
 * The count of `message-type-load` increases much faster than usual.
 *
 * @category Signatures
 */
class MessageTypeLoadIncrease
  extends IncreaseSignature.extend<MessageTypeLoadIncrease>(
    "MessageTypeLoadIncrease",
  )({
    type: Schema.Literal("message-type-load-increase"),
  })
  implements MessageTypeSignature {}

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
  implements MessageTypeSignature
{
  override createCount() {
    return createClientCount(this.windowHours);
  }
}

/** The signature types a deployment can use. A signature file's `type` picks one. */
const SIGNATURE_TYPES = [
  ClientConversationLoad,
  ClientMessageTypeLoad,
  ClientUnfinishedInstances,
  ClientReputation,
  MessageTypeLoad,
  MessageTypeClients,
  MessageTypeLoadIncrease,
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
