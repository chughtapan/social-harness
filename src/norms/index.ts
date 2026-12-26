/**
 * @file Published norms, the instances of a norm and the messages each
 * instance permits.
 */
// safer-arch-ignore no-inventory-barrel: Exports only the names other folders use; each sibling file has its own job.

/** The built-in `message` norm and its `say`. */
export { isSay, MESSAGE_NORM_DOCUMENT, say } from "./message-norm.js";

/** A server parses its norm documents once, at startup. */
export { parseNorms } from "./parser.js";

/** The norms skill both adapters publish. */
export { type NormsSkill, normsSkill } from "./skill.js";

/** What a norm document parses into. */
export { MessageTypeRef, type Norm } from "./norm.js";

/** What is wrong with the fields of a message. */
export { fieldViolations } from "./fields.js";

/** A message against the active instance of its norm. */
export {
  type Instance,
  type ParsedMessage,
  parseMessage,
  sequenceViolations,
  updateInstance,
} from "./instance.js";
