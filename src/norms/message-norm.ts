/**
 * @file The built-in `message` norm, whose one message type, `say`, carries
 * plain text. The code declares this norm itself, so a `say` is the only
 * message whose fields have a static type.
 */
import { Either, Schema } from "effect";
import { compileNorms } from "./compiler.js";

const MESSAGE_NORM_DOCUMENT = `(norm message :description "Either agent can send a text message.")
(message say :sender either
  (field text :type string)
  (effect (start-instance) (end-instance)))`;

/** The norms of a server that has only the built-in `message` norm, which it publishes when its directory has no `norms`. */
export const messageNorms = Either.getOrThrow(
  compileNorms([MESSAGE_NORM_DOCUMENT]),
);

const Say = Schema.Struct({
  norm: Schema.Literal("message"),
  type: Schema.Literal("say"),
  text: Schema.String,
});
/** The fields of a `say`. */
type Say = typeof Say.Type;

/** Whether the message fields are a `say` and nothing else. */
export const isSay = Schema.is(Say, { onExcessProperty: "error" });

/** The fields of a `say` with this text. */
export function say(text: string): Say {
  return { norm: "message", type: "say", text };
}
