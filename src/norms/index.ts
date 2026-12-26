/**
 * @file Published norms, the instances of a norm and the messages each
 * instance permits.
 */
// safer-arch-ignore no-inventory-barrel: Exports only the names other folders use; each sibling file has its own job.

/** The built-in `message` norm and its `say`. */
export {
  isSay,
  MESSAGE_NORM_DOCUMENT,
  MESSAGE_NORM_NAME,
  say,
} from "./message-norm.js";

/** A server compiles its norm documents once, at startup. */
export { compileNorms, type NormsSkill, normsSkill } from "./compiler.js";

/** What a norm document compiles into. */
export { MessageTypeRef, type Norm, type NormName } from "./norm.js";

/** What is wrong with the fields of a message. */
export { fieldViolations } from "./fields.js";

/** A message against the active instance of its norm. */
export {
  findMessageType,
  type Instance,
  type ParsedMessage,
  parseMessage,
  sequenceViolations,
  updateInstance,
} from "./instance.js";
