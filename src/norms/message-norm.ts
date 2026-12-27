/** @file Either agent can send plain text with `message.say`. */
import { Schema } from "effect";
import { MessageTypeName, type Norm, NormName } from "./norm.js";

/** Each `say` starts and ends its own instance. */
export const MESSAGE_NORM: Norm = {
  name: NormName.make("message"),
  description: "Either agent can send a text message.",
  messageTypes: [
    {
      name: MessageTypeName.make("say"),
      sender: "either",
      fieldsSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      effect: { startInstance: true, endInstance: true },
    },
  ],
};

const Say = Schema.Struct({
  norm: Schema.Literal("message"),
  type: Schema.Literal("say"),
  text: Schema.String,
});
type Say = typeof Say.Type;

/** Rejects extra fields even when the message includes `text`. */
export const isSay = Schema.is(Say, { onExcessProperty: "error" });

/** Wraps plain text in the fields of the built-in `message` norm. */
export function say(text: string): Say {
  return { norm: "message", type: "say", text };
}
