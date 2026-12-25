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
 * A message with everything read from it, once: what the checks, the
 * instance update and monitoring need, so that none of them reads the
 * message’s fields or sender for itself.
 *
 * @category Instances
 */
export interface TypedMessage<M> {
  /** The message as sent, which is what is stored and delivered. */
  readonly message: M;
  readonly norm: Norm;
  readonly messageType: MessageType;
  /** The fields the message type defines: all but `norm` and `type`. */
  readonly content: Readonly<Record<string, unknown>>;
  readonly senderRole: "client" | "server";
}

/**
 * Reads a message once. Fails with the feedback for a norm or message type
 * that is not published. Does not check the fields against the message type.
 *
 * @category Instances
 */
export function typed<M extends Sent>(
  norms: readonly Norm[],
  message: M,
): Either.Either<TypedMessage<M>, string> {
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
  const senderRole = message.sender === "server" ? "server" : "client";
  return Either.right({ message, norm, messageType, content, senderRole });
}

/**
 * What `typed` reads of a message. The Server Agent sends as "server", and
 * any other sender is a client.
 *
 * @category Instances
 */
interface Sent {
  readonly sender: unknown;
  readonly fields: Readonly<Record<string, unknown>>;
}

const isMessageTypeName = Schema.is(MessageTypeName);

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
  message: TypedMessage<unknown>,
  timestamp: number,
): readonly string[] {
  const { messageType, content, senderRole } = message;
  const feedback = fieldErrors(messageType, content);
  if (feedback.length > 0) {
    return feedback;
  }

  if (messageType.sender !== "either" && messageType.sender !== senderRole) {
    return [`The ${senderRole} may not send this message type.`];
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
  instance: Instance,
  message: TypedMessage<unknown>,
  timestamp: number,
): ActiveInstance | undefined {
  const { norm } = instance;
  const { name, effect } = message.messageType;
  if (effect?.endInstance) {
    return undefined;
  }

  const context = contextOf(instance, message, timestamp);
  const facts = nextFacts(context, effect);
  const earlierCounts =
    instance.state === "active" ? instance.messageCounts : [];
  const messageCounts = new Map(earlierCounts);
  const earlierCount = messageCounts.get(name) ?? 0;
  messageCounts.set(name, earlierCount + 1);
  return { norm, state: "active", facts, messageCounts };
}

/** The text rules of a message’s type, without those of the optional fields it omits. */
export function textRulesFor({ messageType, content }: TypedMessage<unknown>) {
  const typeRules = textRulesOf(messageType);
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

/** What a precondition or effect reads. Only an active instance has facts. */
function contextOf(
  instance: Instance,
  { senderRole, content }: TypedMessage<unknown>,
  timestamp: number,
): Context {
  const facts = instance.state === "active" ? instance.facts : NO_FACTS;
  return { sender: senderRole, fields: content, facts, timestamp };
}

/** The facts of an instance that has not started. */
const NO_FACTS: Facts = new Map();

/** The limit and the parts of the precondition that the message does not meet. */
function instanceErrors(
  instance: Instance,
  { name, maxPerInstance, precondition }: MessageType,
  context: Context,
): readonly string[] {
  if (instance.state !== "active") {
    return [];
  }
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
