/**
 * @file The built-in `message` norm. Its one message type, `say`, carries
 * plain text.
 */
import { Schema } from "effect";

/** The name of the built-in norm. */
export const MESSAGE_NORM_NAME = "message";

/** The document of the built-in `message` norm. */
export const MESSAGE_NORM_DOCUMENT = `(norm ${MESSAGE_NORM_NAME} :description "Either agent can send a text message.")
(message say :sender either
  (field text :type string)
  (effect (start-instance) (end-instance)))`;

const Say = Schema.Struct({
  norm: Schema.Literal(MESSAGE_NORM_NAME),
  type: Schema.Literal("say"),
  text: Schema.String,
});
/** The fields of a `say`. */
type Say = typeof Say.Type;

/** Whether the fields are exactly those of a `say`, with no others. */
export const isSay = Schema.is(Say, { onExcessProperty: "error" });

/** The fields of a `say` with this text. */
export function say(text: string): Say {
  return { norm: MESSAGE_NORM_NAME, type: "say", text };
}
