/** @file Loads the norms a server offers to both agents. */

import { Config, Effect, Either } from "effect";
import type { Norm } from "./norm.js";
import { MESSAGE_NORM } from "./message-norm.js";
import { parseNorm } from "./parser.js";

const normEnvironment = Config.all({
  /** Defaults to true. Set to false to disable the built-in `message` norm. */
  SHARNESS_PLAIN_TEXT: Config.boolean("SHARNESS_PLAIN_TEXT").pipe(
    Config.withDefault(true),
  ),
});

/**
 * The server requires at least one norm.
 *
 * @category Norm variables
 */
type NormVariables = Config.Config.Success<typeof normEnvironment>;

/**
 * Parses the supplied texts and includes the built-in norm when
 * `SHARNESS_PLAIN_TEXT` is on. Rejects invalid norms, duplicate names
 * and an empty set of norms.
 */
export const serverNorms = Effect.fn("serverNorms")(function* (
  texts: ReadonlyMap<string, string>,
) {
  const variables: NormVariables = yield* normEnvironment;
  const builtIn = variables.SHARNESS_PLAIN_TEXT ? [MESSAGE_NORM] : [];
  const checked = Either.gen(function* () {
    const parsed = yield* Either.all([...texts].map(parseFile));
    const norms: readonly Norm[] = [...builtIn, ...parsed];
    if (norms.length === 0) {
      return yield* Either.left("there is no norm");
    }
    const names = norms.map((norm) => norm.name);
    const repeated = names.find((name, index) => names.indexOf(name) !== index);
    if (repeated !== undefined) {
      return yield* Either.left(`two norms are named ${repeated}`);
    }
    return norms;
  });
  return yield* Either.mapLeft(
    checked,
    (reason) => `The norms are invalid: ${reason}`,
  );
});

function parseFile([file, text]: readonly [string, string]) {
  return Either.mapLeft(parseNorm(text), (reason) => `${file}: ${reason}`);
}
