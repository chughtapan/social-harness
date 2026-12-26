/**
 * @file Published norms, the instances of a norm and the messages each
 * instance permits.
 */
// safer-arch-ignore no-inventory-barrel: Exports only the names other folders use; each sibling file has its own job.

/** The built-in `message` norm and its `say`. */
export { isSay, MESSAGE_NORM, say } from "./message-norm.js";

/** A server parses the norms in its directory once, at startup. */
export { parseNorm } from "./parser.js";

/** The norms skill both adapters publish. */
export { type NormsSkill, normsSkill } from "./skill.js";

/** What the text of a norm parses into. */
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
/** The norms a server publishes, from the texts of its norm files. */
export { normsLayer, ServerNorms } from "./server-norms.js";
