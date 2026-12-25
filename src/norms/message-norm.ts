/**
 * @file The built-in `message` norm. Its one message type, `say`, carries
 * plain text.
 */
import { Schema } from "effect";

/** The document of the built-in `message` norm. A server publishes it when its directory has no `norms`. */
export const MESSAGE_NORM_DOCUMENT = `(norm message :description "Either agent can send a text message.")
(message say :sender either
  (field text :type string)
  (effect (start-instance) (end-instance)))`;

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
