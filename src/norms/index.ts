/**
 * @file Published norms, the instances of a norm and the messages each
 * instance allows.
 */
// safer-arch-ignore no-inventory-barrel: The definition, the compiler, the instance check and the built-in norm each have users in other folders.

/** The built-in `message` norm and its `say`. */
export { isSay, MESSAGE_NORM_DOCUMENT, say } from "./message-norm.js";

/** A server compiles its norm documents once, at startup. */
export {
  type CompiledNorm,
  compileNorms,
  type NormsSkill,
  normsSkill,
} from "./compiler.js";

/** What a norm document compiles into. */
export { MessageTypeRef, type Norm } from "./norm.js";

/** A message against the active instance of its norm. */
export {
  checkNorm,
  type Instance,
  type ParsedMessage,
  parseMessage,
  updateInstance,
} from "./instance.js";
