/** @file The norms a server publishes, from the texts of its norm files. */

import { Config, Context, Effect, Either, Layer } from "effect";
import type { Norm } from "./norm.js";
import { MESSAGE_NORM } from "./message-norm.js";
import { parseNorm } from "./parser.js";
import { type NormsSkill, normsSkill } from "./skill.js";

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

/** The norms the server publishes, and the skill that describes them. */
export class ServerNorms extends Context.Tag("ServerNorms")<
  ServerNorms,
  { readonly norms: readonly Norm[]; readonly skill: NormsSkill }
>() {}

/**
 * Parses each text as a norm and adds the built-in norm if
 * `SHARNESS_PLAIN_TEXT` is on. Fails with what is wrong if a text is not a
 * well-formed norm, two norms have one name or there is no norm.
 */
export function normsLayer(texts: readonly string[]) {
  const loading = Effect.gen(function* () {
    const variables: NormVariables = yield* normEnvironment;
    const builtIn = variables.SHARNESS_PLAIN_TEXT ? [MESSAGE_NORM] : [];
    const parsed = yield* Effect.mapError(
      Either.all(texts.map(parseNorm)),
      (reason) => `The norms are invalid: ${reason}`,
    );
    const norms = [...builtIn, ...parsed];
    if (norms.length === 0) {
      return yield* Effect.fail("The norms are invalid: there is no norm");
    }
    const names = norms.map((norm) => norm.name);
    const repeated = names.find((name, index) => names.indexOf(name) !== index);
    if (repeated !== undefined) {
      return yield* Effect.fail(
        `The norms are invalid: two norms are named ${repeated}`,
      );
    }
    return { norms, skill: normsSkill(norms) };
  });
  return Layer.effect(ServerNorms, Effect.withSpan(loading, "normsLayer"));
}
