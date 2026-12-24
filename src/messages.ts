/** @file Authenticated participants and the messages they exchange. */
import { type Brand, Effect, Schema } from "effect";
import { randomBytes } from "node:crypto";

/** The application the Client Agent uses. */
export const ClientId = Schema.NonEmptyString.pipe(Schema.brand("ClientId"));
/** Identifies a user of the application. */
export const UserId = Schema.NonEmptyString.pipe(Schema.brand("UserId"));
/** Distinguishes agents acting for the same user. */
export const AgentId = Schema.NonEmptyString.pipe(Schema.brand("AgentId"));

/**
 * The application the Client Agent uses.
 *
 * @category Agent identity
 */
export type ClientId = Brand.Branded<string, "ClientId">;
/**
 * Identifies a user of the application.
 *
 * @category Agent identity
 */
export type UserId = Brand.Branded<string, "UserId">;
/**
 * Distinguishes agents acting for the same user.
 *
 * @category Agent identity
 */
export type AgentId = Brand.Branded<string, "AgentId">;

/** The verified identity of one Client Agent. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- This schema is shared by message and adapter boundaries.
export const AgentCard = Schema.Struct({
  clientId: ClientId,
  userId: UserId,
  agentId: AgentId,
});

/**
 * The three IDs together identify one Client Agent.
 *
 * @category Agent identity
 */
export interface AgentCard {
  readonly clientId: ClientId;
  readonly userId: UserId;
  readonly agentId: AgentId;
}

/** An existing server can assign its own message identifiers. */
export const externalMsgId = Schema.NonEmptyString.pipe(Schema.brand("MsgId"));
/** An existing server can assign its own conversation identifiers. */
export const externalConversationId = Schema.NonEmptyString.pipe(
  Schema.brand("ConversationId"),
);

/**
 * Identifies a message on either server.
 *
 * @category Messages
 */
export type MsgId = Brand.Branded<string, "MsgId">;

/**
 * A locally issued conversation id: `cnv_` followed by 32 random bytes in base64url, which
 * is 43 characters. The last character encodes only four bits, which limits which
 * characters it can be.
 */
export const ConversationId = externalConversationId.pipe(
  Schema.pattern(/^cnv_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u),
  Schema.annotations({
    identifier: "ConversationId",
    description: "ConversationId: cnv_ then 43 base64url characters",
  }),
);
/**
 * Identifies a conversation on either server.
 *
 * @category Conversation events
 */
export type ConversationId = Brand.Branded<string, "ConversationId">;

/**
 * Either agent in a conversation.
 *
 * @category Messages
 */
export type Participant = AgentCard | "server";

/** The sender role that a message type permits. */
export function senderRole(sender: Participant) {
  return sender === "server" ? "server" : "client";
}

/**
 * A message from either participant.
 *
 * @category Messages
 */
export interface Message {
  readonly id: MsgId;
  /** Use "server" for messages sent by or on behalf of the Server Agent. */
  readonly sender: Participant;
  /** The fields MUST conform to the message type's schema. */
  readonly fields: Readonly<Record<string, unknown>>;
}

/** Makes the id of a new conversation. */
export const newConversationId = Effect.sync(() =>
  Schema.decodeSync(ConversationId)(
    `cnv_${randomBytes(32).toString("base64url")}`,
  ),
);

/** The largest size of a message's text, measured in bytes of its JSON encoding. */
const maximumTextBytes = 32_768;

/** A string with no unpaired surrogates, which UTF-8 cannot encode. */
const wellFormedString = Schema.String.pipe(
  Schema.filter((value) => !/\p{Surrogate}/u.test(value), {
    identifier: "WellFormedUnicodeString",
  }),
);

/** Text must fit its JSON representation before the adapter maps it to a message. */
export const messageText = wellFormedString.pipe(
  Schema.filter(
    (text) => Buffer.byteLength(JSON.stringify(text)) <= maximumTextBytes,
  ),
);

/** Allocate a message ID when the sender’s protocol supplies none. */
export const newMsgId = Effect.sync(() =>
  externalMsgId.make(`msg_${randomBytes(32).toString("base64url")}`),
);
