/** @file The norms a server publishes, from the texts of its norm files. */

import { Config, Effect, Either, Predicate } from "effect";
import type { Norm } from "./norm.js";
import { MESSAGE_NORM } from "./message-norm.js";
import { parseNorm } from "./parser.js";

const normEnvironment = Config.all({
  /** Default true. Whether the server publishes the built-in `message` norm. */
  SHARNESS_PLAIN_TEXT: Config.boolean("SHARNESS_PLAIN_TEXT").pipe(
    Config.withDefault(true),
  ),
});

/**
 * Which norms the server publishes beside those in its directory.
 *
 * @category Norm variables
 */
type NormVariables = Config.Config.Success<typeof normEnvironment>;

/**
 * The norms a server publishes: each text parsed as a norm, and the built-in
 * norm if `SHARNESS_PLAIN_TEXT` is on. Fails with what is wrong if a text is
 * not a well-formed norm, two norms have one name or there is no norm.
 */
export const serverNorms = Effect.fn("serverNorms")(
  function* (texts: readonly string[]) {
    const variables: NormVariables = yield* normEnvironment;
    const builtIn = variables.SHARNESS_PLAIN_TEXT ? [MESSAGE_NORM] : [];
    const parsed = yield* Either.all(texts.map(parseNorm));
    const norms: readonly Norm[] = [...builtIn, ...parsed];
    if (norms.length === 0) {
      return yield* Effect.fail("there is no norm");
    }
    const names = norms.map((norm) => norm.name);
    const repeated = names.find((name, index) => names.indexOf(name) !== index);
    if (repeated !== undefined) {
      return yield* Effect.fail(`two norms are named ${repeated}`);
    }
    return norms;
  },
  Effect.mapError((reason) =>
    Predicate.isString(reason) ? `The norms are invalid: ${reason}` : reason,
  ),
);
