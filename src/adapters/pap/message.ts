/** @file The Client Agent and content of a PAP message, as either PAP deployment reads them. */
import { Schema } from "effect";
import {
  type AgentCard,
  AgentId,
  ClientId,
  type Message,
  MessageFields,
  messageText,
  UserId,
} from "../../messages.js";

/** The same verified claims identify the sender in either PAP deployment. */
export const agentClaims = {
  iss: ClientId,
  sub: UserId,
  agent_id: AgentId,
} as const;

/** The Client Agent’s identity from its verified Session: `iss` is its Client ID, `sub` its User ID and `agent_id` its Agent ID. */
export function agentCard(
  claims: Schema.Struct.Type<typeof agentClaims>,
): AgentCard {
  return { clientId: claims.iss, userId: claims.sub, agentId: claims.agent_id };
}

/** A PAP message contains text or structured data. */
export const content = {
  text: Schema.optional(messageText),
  data: Schema.optional(MessageFields),
} as const;

/** Map PAP text to the built-in norm and pass structured fields through. */
export function fieldsOf({
  text,
  data,
}: Schema.Struct.Type<typeof content>): Message["fields"] | undefined {
  if (text === undefined) {
    return data;
  }
  return data === undefined
    ? { norm: "message", type: "say", text }
    : undefined;
}
