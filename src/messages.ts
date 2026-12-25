/** @file Authenticated participants and the messages they exchange. */
import { Effect, Schema } from "effect";
import { randomBytes } from "node:crypto";

/** The application the Client Agent uses. */
export const ClientId = Schema.NonEmptyString.pipe(Schema.brand("ClientId"));
/**
 * The application the Client Agent uses.
 *
 * @category Agent identity
 */
export type ClientId = typeof ClientId.Type;

/** Identifies a user of the application. */
export const UserId = Schema.NonEmptyString.pipe(Schema.brand("UserId"));
/**
 * Identifies a user of the application.
 *
 * @category Agent identity
 */
export type UserId = typeof UserId.Type;

/** Distinguishes agents acting for the same user. */
export const AgentId = Schema.NonEmptyString.pipe(Schema.brand("AgentId"));
/**
 * Distinguishes agents acting for the same user.
 *
 * @category Agent identity
 */
export type AgentId = typeof AgentId.Type;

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
export type AgentCard = typeof AgentCard.Type;

/** Identifies a message. */
export const MsgId = Schema.NonEmptyString.pipe(Schema.brand("MsgId"));
/**
 * Identifies a message. Over MCP, Social Harness makes it. Over PAP, it is the
 * ID of the request or reply, as the caller gives it.
 *
 * @category Messages
 */
export type MsgId = typeof MsgId.Type;

/** Identifies a conversation. */
export const ConversationId = Schema.NonEmptyString.pipe(
  Schema.brand("ConversationId"),
);
/**
 * Identifies a conversation. Social Harness makes it, except for a PAP server
 * that uses `POST /pap/messages`, which supplies its own.
 *
 * @category Conversation events
 */
export type ConversationId = typeof ConversationId.Type;

/**
 * A locally issued conversation id: `cnv_` followed by 32 random bytes in base64url, which
 * is 43 characters. The last character encodes only four bits, which limits which
 * characters it can be.
 */
export const IssuedConversationId = ConversationId.pipe(
  Schema.pattern(/^cnv_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u),
  Schema.annotations({
    identifier: "ConversationId",
    description: "ConversationId: cnv_ then 43 base64url characters",
  }),
);

/** Either agent in a conversation. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- MCP decodes the caller of an event subscription.
export const Participant = Schema.Union(AgentCard, Schema.Literal("server"));
/**
 * Either agent in a conversation.
 *
 * @category Messages
 */
export type Participant = typeof Participant.Type;

/** The sender role that a message type permits. */
export function senderRole(sender: Participant) {
  return sender === "server" ? "server" : "client";
}

/** The fields of a message before a norm checks them. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The MCP and PAP adapters accept message fields.
export const MessageFields = Schema.Record({
  key: Schema.String,
  value: Schema.Unknown,
});

/** A message from either participant. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- Stored events and MCP results carry whole messages.
export const Message = Schema.Struct({
  id: MsgId,
  /** Use "server" for messages sent by or on behalf of the Server Agent. */
  sender: Participant,
  /** The fields MUST conform to the message type's schema. */
  fields: MessageFields,
});
/**
 * A message from either participant.
 *
 * @category Messages
 */
export type Message = typeof Message.Type;

/** Makes the id of a new conversation. */
export const newConversationId = Effect.sync(() =>
  Schema.decodeSync(IssuedConversationId)(`cnv_${randomPart()}`),
);

/** The random part of an issued id: 32 bytes, as the id patterns require. */
function randomPart(): string {
  return randomBytes(32).toString("base64url");
}

/** The largest size of a message's text, measured in bytes of its JSON encoding. */
const MAXIMUM_TEXT_BYTES = 32_768;

/** A string with no unpaired surrogates, which UTF-8 cannot encode. */
const wellFormedString = Schema.String.pipe(
  Schema.filter((value) => !/\p{Surrogate}/u.test(value), {
    identifier: "WellFormedUnicodeString",
  }),
);

/** Text must fit its JSON representation before the adapter maps it to a message. */
export const messageText = wellFormedString.pipe(
  Schema.filter(
    (text) => Buffer.byteLength(JSON.stringify(text)) <= MAXIMUM_TEXT_BYTES,
  ),
);

/** Allocate a message ID when the sender’s protocol supplies none. */
export const newMsgId = Effect.sync(() => MsgId.make(`msg_${randomPart()}`));
