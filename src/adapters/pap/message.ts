/** @file The content of a PAP message, as either PAP deployment reads it. */
import { Schema } from "effect";
import { type Message, MessageFields, messageText } from "../../messages.js";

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
