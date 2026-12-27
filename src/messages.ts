/** @file Defines message formats and issues message and conversation IDs. */
import { Effect, Schema } from "effect";
import { randomBytes } from "node:crypto";
import { AgentCard } from "./identity.js";

/** Accepts any nonempty message ID. */
export const MsgId = Schema.NonEmptyString.pipe(Schema.brand("MsgId"));
/**
 * Social Harness assigns the ID over MCP. Over PAP, the caller supplies the
 * request or reply ID.
 *
 * @category Messages
 */
export type MsgId = typeof MsgId.Type;

/** A Client Agent’s card distinguishes it from the Server Agent. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- MCP decodes the caller of an event subscription.
export const Participant = Schema.Union(AgentCard, Schema.Literal("server"));
/**
 * Either agent in a conversation.
 *
 * @category Messages
 */
export type Participant = typeof Participant.Type;

/** The fields of a message before a norm checks them. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- The MCP and PAP adapters accept message fields.
export const MessageFields = Schema.Record({
  key: Schema.String,
  value: Schema.Unknown,
});

/** The sender’s identity comes from authentication. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- Stored events and MCP results carry whole messages.
export const Message = Schema.Struct({
  id: MsgId,
  /** Use "server" for messages sent by or on behalf of the Server Agent. */
  sender: Participant,
  /** The message type’s schema applies to all fields except `norm` and `type`. */
  fields: MessageFields,
});
/**
 * A message from either participant.
 *
 * @category Messages
 */
export type Message = typeof Message.Type;

/** Accepts both locally issued IDs and IDs from PAP servers. */
export const ConversationId = Schema.NonEmptyString.pipe(
  Schema.brand("ConversationId"),
);
/**
 * Social Harness assigns the ID unless a PAP server supplies its own through
 * `POST /pap/messages`.
 *
 * @category Conversation events
 */
export type ConversationId = typeof ConversationId.Type;

/** The last base64url character encodes only four bits of the 32 random bytes. */
export const IssuedConversationId = ConversationId.pipe(
  Schema.pattern(/^cnv_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u),
  Schema.annotations({
    identifier: "ConversationId",
    description: "ConversationId: cnv_ then 43 base64url characters",
  }),
);

/** Allocate a message ID when the sender’s protocol supplies none. */
export const newMsgId = Effect.sync(() => MsgId.make(`msg_${randomPart()}`));

/** Assigns a random ID with the local `cnv_` prefix. */
export const newConversationId = Effect.sync(() =>
  Schema.decodeSync(IssuedConversationId)(`cnv_${randomPart()}`),
);

function randomPart(): string {
  return randomBytes(32).toString("base64url");
}
