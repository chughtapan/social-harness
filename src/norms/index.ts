/**
 * @file Published norms, the instances of a norm and the messages each
 * instance allows.
 */
import { Either, Schema } from "effect";
import type { Norm, Norms } from "./compiler.js";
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
export { isSay, messageNorms, say } from "./message-norm.js";

/** A server compiles its norm documents once, at startup. */
export { compileNorms, type Norm, type Norms } from "./compiler.js";

/** The firewall asks the decision provider about each text rule of a message. */
export type { TextRule } from "./message-type.js";

const isMessageTypeName = Schema.is(MessageTypeName);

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

/** The facts of an instance that has not started. */
const NO_FACTS: Facts = new Map();

/**
 * One execution of a norm.
 *
 * @category Instances
 */
export type Instance = NewInstance | ActiveInstance;

/**
 * The norm has no active instance, so only a starting message is allowed.
 *
 * @category Instances
 */
interface NewInstance {
  readonly state: "new";
  readonly norm: Norm;
}

/** @category Instances */
interface ActiveInstance {
  readonly state: "active";
  readonly norm: Norm;
  readonly facts: Facts;
  /** How many messages of each type the instance has accepted. */
  readonly messageCounts: ReadonlyMap<MessageTypeName, number>;
}

/**
 * What a message says about itself: its norm, its message type and which
 * side sent it.
 *
 * @category Instances
 */
export interface MessageHeader {
  readonly norm: Norm;
  /** The name of the message type, which is its key in the norm’s `messageTypes`. */
  readonly type: MessageTypeName;
  readonly messageType: MessageType;
  readonly sender: "client" | "server";
}

/**
 * A message whose norm and message type are published. Its content is not
 * yet checked against the message type.
 *
 * @category Instances
 */
export interface ParsedMessage {
  readonly header: MessageHeader;
  /** The message’s fields other than `norm` and `type`. The message type’s `fieldsSchema` defines them. */
  readonly content: Readonly<Record<string, unknown>>;
}

/**
 * Finds the norm and message type that a message names. Returns feedback for
 * the sender if no published norm or message type has those names. Does not
 * check the content, which `checkNorm` does.
 *
 * @category Instances
 */
export function parseMessage(
  norms: readonly Norm[],
  message: Sent,
): Either.Either<ParsedMessage, string> {
  const { norm: normName, type, ...content } = message.fields;
  const norm = norms.find(({ name }) => name === normName);
  if (norm === undefined) {
    return Either.left("Use a published norm.");
  }
  if (!isMessageTypeName(type) || !Object.hasOwn(norm.messageTypes, type)) {
    return Either.left(`Use a published message type for ${norm.name}.`);
  }
  const messageType = norm.messageTypes[type];
  if (messageType === undefined) {
    return Either.left(`Use a published message type for ${norm.name}.`);
  }
  const sender = message.sender === "server" ? "server" : "client";
  const header: MessageHeader = { norm, type, messageType, sender };
  return Either.right({ header, content });
}

/**
 * The parts of a message that `parseMessage` reads. A `sender` of "server" is the
 * Server Agent, and any other sender is a client.
 *
 * @category Instances
 */
interface Sent {
  readonly sender: unknown;
  readonly fields: Readonly<Record<string, unknown>>;
}

/**
 * Checks a message against the instance of its norm.
 * The timestamp is when the message is checked, in Unix milliseconds.
 * A starting message requires a new instance.
 * Returns feedback explaining what the norm requires, or nothing if it permits the message.
 *
 * @category Instances
 */
export function checkNorm(
  instance: Instance,
  message: ParsedMessage,
  timestamp: number,
): readonly string[] {
  const { messageType, sender } = message.header;
  const feedback = fieldErrors(messageType, message.content);
  if (feedback.length > 0) {
    return feedback;
  }

  if (messageType.sender !== "either" && messageType.sender !== sender) {
    return [`The ${sender} may not send this message type.`];
  }

  const starts = messageType.effect?.startInstance === true;
  if (starts && instance.state !== "new") {
    return [
      `The conversation already has an active ${instance.norm.name} instance.`,
    ];
  }
  if (!starts && instance.state !== "active") {
    return [`Start a ${instance.norm.name} instance first.`];
  }
  const context = contextOf(instance, message, timestamp);
  return instanceErrors(instance, message.header, context);
}

/**
 * Starts, updates or ends the instance with an allowed message.
 * The timestamp is when the message was checked, in Unix milliseconds.
 * Returns the active instance, or nothing if the message ended it.
 *
 * @category Instances
 */
export function updateInstance(
  instance: Instance,
  message: ParsedMessage,
  timestamp: number,
): ActiveInstance | undefined {
  const { norm } = instance;
  const { type, messageType } = message.header;
  const { effect } = messageType;
  if (effect?.endInstance) {
    return undefined;
  }

  const context = contextOf(instance, message, timestamp);
  const facts = nextFacts(context, effect);
  const earlierCounts =
    instance.state === "active" ? instance.messageCounts : [];
  const messageCounts = new Map(earlierCounts);
  const earlierCount = messageCounts.get(type) ?? 0;
  messageCounts.set(type, earlierCount + 1);
  return { norm, state: "active", facts, messageCounts };
}

/** The text rules of the fields the message includes. */
export function textRulesFor({ header, content }: ParsedMessage) {
  const { norm, type, messageType } = header;
  const typeRules = textRulesOf(`${norm.name}.${type}`, messageType);
  return typeRules.filter((rule) => Object.hasOwn(content, rule.field));
}

/** The norms skill both adapters publish: every published norm as its document declares it. */
export function normsSkill(norms: Norms) {
  const normSections = norms.published.map(
    ({ name, document }) =>
      `## ${name}\n\n\`\`\`lisp\n${document.trim()}\n\`\`\``,
  );
  const text = [SKILL_INTRODUCTION, ...normSections].join("\n\n");
  return { name: SKILL_NAME, description: SKILL_DESCRIPTION, text };
}

/** What a precondition or effect reads. Only an active instance has facts. */
function contextOf(
  instance: Instance,
  { header, content }: ParsedMessage,
  timestamp: number,
): Context {
  const facts = instance.state === "active" ? instance.facts : NO_FACTS;
  return { sender: header.sender, fields: content, facts, timestamp };
}

/** The limit and the parts of the precondition that the message does not meet. */
function instanceErrors(
  instance: Instance,
  { type, messageType }: MessageHeader,
  context: Context,
): readonly string[] {
  if (instance.state !== "active") {
    return [];
  }
  const { maxPerInstance, precondition } = messageType;
  const count = instance.messageCounts.get(type) ?? 0;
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
