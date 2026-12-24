/** @file Norm documents, compiled into message types that a message can be checked against. */

/** A server compiles its norm documents once, at startup. */
export {
  compileDefinitions,
  type Norm,
  type Norms,
  type TextRule,
} from "./compiler.js";
/** What a message type requires of a message and changes in its instance. */
export {
  type Context,
  type Facts,
  fieldErrors,
  type MessageType,
  MessageTypeName,
  nextFacts,
  NormName,
  unmet,
} from "./message-type.js";
