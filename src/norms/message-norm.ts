/**
 * @file The built-in `message` norm. Its one message type, `say`, carries
 * plain text. This file declares the norm, so it also gives the fields of a
 * `say` a TypeScript type, which a norm read from a document cannot have.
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

/** Whether the fields are exactly those of a `say`, with no others. */
export const isSay = Schema.is(Say, { onExcessProperty: "error" });

/** The fields of a `say` with this text. */
export function say(text: string): Say {
  return { norm: "message", type: "say", text };
}
