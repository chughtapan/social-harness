/**
 * @file The built-in `message` norm. Its one message type, `say`, carries
 * plain text.
 */
import { Schema } from "effect";
import { MessageTypeName, type Norm, NormName } from "./norm.js";

/** The built-in `message` norm. */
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
/** The fields of a `say`. */
type Say = typeof Say.Type;

/** Whether the fields are exactly those of a `say`, with no others. */
export const isSay = Schema.is(Say, { onExcessProperty: "error" });

/** The fields of a `say` with this text. */
export function say(text: string): Say {
  return { norm: "message", type: "say", text };
}
