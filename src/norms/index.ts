/** @file Exposes norm loading and message checks to the rest of the server. */
// safer-arch-ignore no-inventory-barrel: Exports only the names other folders use; each sibling file has its own job.

/** Either agent can send plain text with `message.say`. */
export { isSay, MESSAGE_NORM, say } from "./message-norm.js";

/** The server parses each norm when it loads the deployment directory. */
export { parseNorm } from "./parser.js";

/** Both adapters serve the same norms skill. */
export { type NormsSkill, normsSkill } from "./skill.js";

/** Agents identify a message type by its norm and its name within that norm. */
export { MessageTypeRef, type Norm, type NormName } from "./norm.js";

/** Checks the content after parsing has separated `norm` and `type`. */
export { fieldViolations } from "./fields.js";

/** Check the sequence before applying a message to the active instance. */
export {
  findMessageType,
  type Instance,
  type ParsedMessage,
  parseMessage,
  sequenceViolations,
  updateInstance,
} from "./instance.js";
/** Includes the built-in norm by default. */
export { serverNorms } from "./server-norms.js";
