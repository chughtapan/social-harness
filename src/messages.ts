/** @file The shared identity and message schemas. */

import { Data, Effect, Schema } from "effect";
import { createHash, randomBytes } from "node:crypto";

/** An agent's name. The server agent's name comes from the settings. A client's name is derived from its owner. */
export const AgentName = Schema.String.pipe(
  Schema.minLength(3),
  Schema.maxLength(32),
  Schema.pattern(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  Schema.brand("AgentName"),
  Schema.annotations({
    identifier: "AgentName",
    description:
      "an agent name: 3 to 32 lowercase letters, digits or single hyphens, starting and ending with a letter or digit",
  }),
);
/** A string that passed {@link AgentName}. */
export type AgentName = typeof AgentName.Type;

/**
 * The name of the client whose owner is `subject` at `issuer`: `agent-` and
 * the first 24 hexadecimal characters of the SHA-256 of the issuer, a zero
 * byte and the subject. An owner has the same name on every request.
 */
export function clientName(issuer: string, subject: string) {
  return AgentName.make(
    `agent-${createHash("sha256")
      .update(`${issuer}\0${subject}`)
      .digest("hex")
      .slice(0, 24)}`,
  );
}

/** A message could not be created, usually because its text is not valid Unicode or is too long. */
class CommunicationError extends Data.TaggedError("CommunicationError")<{
  readonly reason: "content-invalid";
}> {
  override get message(): string {
    return "send failed: the message content is invalid";
  }
}

/** The application the Client Agent uses. */
export const ClientId = Schema.NonEmptyString.pipe(Schema.brand("ClientId"));
/** Identifies a user of the application. */
export const UserId = Schema.NonEmptyString.pipe(Schema.brand("UserId"));
/** Distinguishes agents acting for the same user. */
export const AgentId = Schema.NonEmptyString.pipe(Schema.brand("AgentId"));

/** The verified identity of one Client Agent. */
export interface AgentCard {
  readonly clientId: typeof ClientId.Type;
  readonly userId: typeof UserId.Type;
  readonly agentId: typeof AgentId.Type;
}

/** An existing server can assign its own message identifiers. */
export const externalMsgId = Schema.NonEmptyString.pipe(Schema.brand("MsgId"));
/** An existing server can assign its own conversation identifiers. */
export const externalConversationId = Schema.NonEmptyString.pipe(
  Schema.brand("ConversationId"),
);

/**
 * A locally issued message id: `msg_` followed by 32 random bytes in base64url, which is 43
 * characters. The last character encodes only four bits, which limits which
 * characters it can be.
 */
export const MsgId = externalMsgId.pipe(
  Schema.pattern(/^msg_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u),
  Schema.annotations({
    identifier: "MsgId",
    description: "MsgId: msg_ then 43 base64url characters",
  }),
);
/**
 * Identifies a message on either server.
 * @useDeclaredType
 */
export type MsgId = typeof MsgId.Type;

/**
 * A locally issued conversation id: `cnv_` followed by 32 random bytes in base64url, which
 * is 43 characters, as in {@link MsgId}.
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
 * @useDeclaredType
 */
export type ConversationId = typeof ConversationId.Type;

/** Either agent in a conversation. */
type Participant = AgentCard | "server";

/** A message from either participant. */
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
export const wellFormedString = Schema.String.pipe(
  Schema.filter((value) => !/\p{Surrogate}/u.test(value), {
    identifier: "WellFormedUnicodeString",
  }),
);

/**
 * One message from its author to its recipient, in the conversation
 * `conversationId`. A message never changes after it is created.
 * `replyToMsgId` is the id of the message it replies to, if the sender gave
 * one.
 */
const messageSchema = Schema.Struct({
  author: AgentName,
  recipient: AgentName,
  conversationId: ConversationId,
  msgId: MsgId,
  replyToMsgId: Schema.optional(MsgId),
  text: wellFormedString.pipe(
    Schema.filter(
      (text) => Buffer.byteLength(JSON.stringify(text)) <= maximumTextBytes,
    ),
  ),
}).pipe(
  Schema.filter(({ author, recipient }) => recipient !== author),
  Schema.annotations({ identifier: "TextMessage" }),
);
/**
 * A value that passed the message schema.
 * @useDeclaredType
 */
export type TextMessage = typeof messageSchema.Type;

/** The message schema, with `create` to make a new message. */
export const TextMessage = Object.assign(messageSchema, {
  /** Makes a message with a new id. Fails if the message is not valid, for example when its text is too long. */
  create: (input: Omit<TextMessage, "msgId">) =>
    Effect.suspend(() =>
      Schema.decode(messageSchema)({
        ...input,
        msgId: `msg_${randomBytes(32).toString("base64url")}`,
      }),
    ).pipe(
      Effect.catchTag(
        "ParseError",
        () => new CommunicationError({ reason: "content-invalid" }),
      ),
      Effect.withSpan("TextMessage.create"),
    ),
});

/** Shared by every event in the append-only store. */
export interface BaseEvent {
  readonly type: string;
  readonly conversationId: ConversationId;
  /** Unix milliseconds when the event occurred. */
  readonly timestamp: number;
}

/** The largest number of entries in a page. */
export const PAGE_SIZE = 50;

/** The cursor resumes after the last entry, including at the end of the stream. */
export interface Page<T> {
  entries: readonly T[];
  /** Pass to the next read to continue after these entries. */
  cursor: string;
  hasMore: boolean;
}

/** The conversation and position to read from. */
export interface ReadEventsParams {
  readonly conversationId?: ConversationId;
  /** Omit to start at the beginning. */
  readonly cursor?: string;
}
