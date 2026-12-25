/**
 * @file Published norms, the instances of a norm and the messages each
 * instance allows.
 */
import { Array as Arrays, Either, Record as Records, Schema } from "effect";
import { fieldErrors } from "./fields.js";
import {
  type Context,
  type Facts,
  type MessageType,
  MessageTypeName,
  nextState,
  type Norm,
  NormName,
  sequenceErrors,
} from "./message-type.js";

/** The built-in `message` norm and its `say`. */
export { isSay, MESSAGE_NORM_DOCUMENT, say } from "./message-norm.js";

/** A server compiles its norm documents once, at startup. */
export { compileNorms } from "./compiler.js";

/** What a norm document compiles into. */
export type { Norm } from "./message-type.js";

/** The JSON Schema types of the fields whose text the decision provider can judge. */
const JUDGED: readonly string[] = ["string", "array", "object"];

const SKILL_NAME = "norms";
const SKILL_DESCRIPTION =
  "Read the server’s norms before sending your first message.";
const SKILL_INTRODUCTION = `---
name: ${SKILL_NAME}
description: ${SKILL_DESCRIPTION}
---

# Norms

For structured messages, specify the norm (\`norm\`) and message type (\`type\`) in the message fields. The message type’s JSON Schema defines the remaining fields.
`;

/** Names one message type of one norm. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- Monitoring decodes the message type of stored messages and of its settings.
export const MessageTypeRef = Schema.Struct({
  norm: NormName,
  type: MessageTypeName,
});
/**
 * Names one message type of one norm.
 *
 * @category Norm definition
 */
export type MessageTypeRef = typeof MessageTypeRef.Type;

/**
 * One execution of a norm that has started and not ended.
 *
 * @category Instances
 */
export interface Instance {
  readonly norm: Norm;
  readonly facts: Facts;
  /** How many messages of each type the instance has accepted. */
  readonly messageCounts: ReadonlyMap<MessageTypeName, number>;
}

/**
 * A message’s norm, message type and sender.
 *
 * @category Instances
 */
interface MessageHeader {
  readonly norm: Norm;
  readonly messageType: MessageType;
  readonly sender: "client" | "server";
}

/**
 * A message’s header and content.
 *
 * @category Instances
 */
export interface ParsedMessage {
  readonly header: MessageHeader;
  /** The message’s fields other than `norm` and `type`. */
  readonly content: Readonly<Record<string, unknown>>;
}

/**
 * Parses a message. Fails with feedback if its norm or message type is not
 * published.
 *
 * @category Instances
 */
export function parseMessage(
  norms: readonly Norm[],
  message: {
    readonly sender: unknown;
    readonly fields: Readonly<Record<string, unknown>>;
  },
): Either.Either<ParsedMessage, string> {
  const { norm: normName, type, ...content } = message.fields;
  const norm = norms.find(({ name }) => name === normName);
  if (norm === undefined) {
    return Either.left("Use a published norm.");
  }
  const messageType = norm.messageTypes.find(({ name }) => name === type);
  if (messageType === undefined) {
    return Either.left(`Use a published message type for ${norm.name}.`);
  }
  const sender = message.sender === "server" ? "server" : "client";
  const header: MessageHeader = { norm, messageType, sender };
  return Either.right({ header, content });
}

/**
 * Checks a message against the active instance of its norm, if there is one.
 * The timestamp is when the message is checked, in Unix milliseconds.
 * A starting message requires that there is none.
 * Returns feedback explaining what the norm requires, or nothing if it permits the message.
 *
 * @category Instances
 */
export function checkNorm(
  message: ParsedMessage,
  timestamp: number,
  instance?: Instance,
): readonly string[] {
  const { norm, messageType } = message.header;
  const feedback = fieldErrors(messageType.fieldsSchema, message.content);
  if (feedback.length > 0) {
    return feedback;
  }
  const context = contextOf(message, timestamp, instance);
  return sequenceErrors(norm.name, messageType, context);
}

/**
 * Starts, updates or ends the instance with an allowed message.
 * The timestamp is when the message was checked, in Unix milliseconds.
 * Returns the active instance, or nothing if the message ended it.
 *
 * @category Instances
 */
export function updateInstance(
  message: ParsedMessage,
  timestamp: number,
  instance?: Instance,
): Instance | undefined {
  const { norm, messageType } = message.header;
  const context = contextOf(message, timestamp, instance);
  const next = nextState(messageType, context);
  return next && { norm, ...next };
}

/** What one field may contain, from its description. The decision provider judges it. */
export interface TextRule {
  readonly field: string;
  readonly id: string;
  readonly text: string;
}

/**
 * One text rule for each top-level string, list or record field that the
 * message includes and whose declaration has a description. Numbers and
 * booleans are not judged.
 */
export function textRulesFor({
  header,
  content,
}: ParsedMessage): readonly TextRule[] {
  const { name, fieldsSchema } = header.messageType;
  const rules: TextRule[] = [];
  for (const [field, schema] of Records.toEntries(fieldsSchema.properties)) {
    const type = "type" in schema ? schema.type : undefined;
    const { description } = schema;
    const isJudged = description !== undefined && JUDGED.includes(String(type));
    if (!isJudged || !Object.hasOwn(content, field)) {
      continue;
    }
    const subject = type === "array" ? `each item of ${field}` : field;
    rules.push({
      field,
      id: `${header.norm.name}.${name}.${field}`,
      text: `${subject} must contain only what its description says: ${description}`,
    });
  }
  return rules;
}

/** The norms skill both adapters publish: each norm's document under its name. `documents` are the ones `norms` were compiled from, in the same order. */
export function normsSkill(
  norms: readonly Norm[],
  documents: readonly string[],
): NormsSkill {
  const normSections = Arrays.zipWith(
    norms,
    documents,
    ({ name }, document) =>
      `## ${name}\n\n\`\`\`lisp\n${document.trim()}\n\`\`\``,
  );
  const text = [SKILL_INTRODUCTION, ...normSections].join("\n\n");
  return { name: SKILL_NAME, description: SKILL_DESCRIPTION, text };
}

/** A skill as SKILL.md text, with the name and description from its front matter. */
export interface NormsSkill {
  readonly name: string;
  readonly description: string;
  readonly text: string;
}

/** The message beside the instance it is checked against. */
function contextOf(
  { header, content }: ParsedMessage,
  timestamp: number,
  instance?: Instance,
): Context {
  return { sender: header.sender, content, timestamp, instance };
}
