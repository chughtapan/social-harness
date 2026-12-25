/**
 * @file Published norms, the instances of a norm and the messages each
 * instance allows.
 */
import { Array as Arrays, Either, Schema } from "effect";
import type { Norm } from "./compiler.js";
import {
  type Context,
  type Facts,
  fieldErrors,
  type MessageType,
  MessageTypeName,
  nextFacts,
  NormName,
  textRulesOf,
  unmet,
} from "./message-type.js";

/** The built-in `message` norm and its `say`. */
export { isSay, MESSAGE_NORM_DOCUMENT, say } from "./message-norm.js";

/** A server compiles its norm documents once, at startup. */
export { compileNorms, type Norm } from "./compiler.js";

/** The firewall asks the decision provider about each text rule of a message. */
export type { TextRule } from "./message-type.js";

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

/** The facts when no instance is active. */
const NO_FACTS: Facts = new Map();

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
  const { norm, messageType, sender } = message.header;
  const feedback = fieldErrors(messageType, message.content);
  if (feedback.length > 0) {
    return feedback;
  }

  if (messageType.sender !== "either" && messageType.sender !== sender) {
    return [`The ${sender} may not send this message type.`];
  }

  const starts = messageType.effect?.startInstance === true;
  if (instance === undefined) {
    return starts ? [] : [`Start a ${norm.name} instance first.`];
  }
  if (starts) {
    return [`The conversation already has an active ${norm.name} instance.`];
  }
  const context = contextOf(message, timestamp, instance);
  return instanceErrors(instance, messageType, context);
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
  const { name, effect } = messageType;
  if (effect?.endInstance) {
    return undefined;
  }

  const context = contextOf(message, timestamp, instance);
  const facts = nextFacts(context, effect);
  const messageCounts = new Map(instance?.messageCounts);
  const earlierCount = messageCounts.get(name) ?? 0;
  messageCounts.set(name, earlierCount + 1);
  return { norm, facts, messageCounts };
}

/** The text rules of the fields the message includes. */
export function textRulesFor({ header, content }: ParsedMessage) {
  const typeRules = textRulesOf(header.norm.name, header.messageType);
  return typeRules.filter((rule) => Object.hasOwn(content, rule.field));
}

/** Whether any message type of the norms has a text rule. */
export function hasTextRules(norms: readonly Norm[]): boolean {
  return norms.some(({ name, messageTypes }) =>
    messageTypes.some(
      (messageType) => textRulesOf(name, messageType).length > 0,
    ),
  );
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

/** What a precondition or effect reads. Only an active instance has facts. */
function contextOf(
  { header, content }: ParsedMessage,
  timestamp: number,
  instance?: Instance,
): Context {
  const facts = instance?.facts ?? NO_FACTS;
  return { sender: header.sender, content, facts, timestamp };
}

/** The limit and the parts of the precondition that the message does not meet. */
function instanceErrors(
  instance: Instance,
  { name, maxPerInstance, precondition }: MessageType,
  context: Context,
): readonly string[] {
  const count = instance.messageCounts.get(name) ?? 0;
  if (maxPerInstance !== undefined && count >= maxPerInstance) {
    return [
      `This instance allows at most ${maxPerInstance} messages of this type.`,
    ];
  }
  if (precondition === undefined) {
    return [];
  }
  return unmet(precondition, context);
}
