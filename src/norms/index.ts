/**
 * @file Published norms, the instances of a norm and the messages each
 * instance allows. Start at {@link checkNorm}.
 */
import { Either, Schema } from "effect";
import { compileNorms, type Norm, type Norms } from "./compiler.js";
import {
  type Context,
  type Facts,
  fieldErrors,
  type MessageType,
  MessageTypeName,
  nextFacts,
  NormName,
  unmet,
} from "./message-type.js";

/** A server compiles its norm documents once, at startup. */
export {
  compileNorms,
  type Norm,
  type Norms,
  type TextRule,
} from "./compiler.js";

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
 * Checks a message against the instance of the norm it names.
 * The timestamp is when the message is checked, in Unix milliseconds.
 * A starting message requires a new instance.
 * Returns feedback explaining what the norm requires, or nothing if it permits the message.
 *
 * @category Instances
 */
export function checkNorm(
  instance: Instance,
  message: Pick<Context, "sender" | "fields">,
  timestamp: number,
): readonly string[] {
  const { norm, type, ...fields } = message.fields;
  if (norm !== instance.norm.name) {
    return [`Use the ${instance.norm.name} norm.`];
  }
  const published = messageTypeOf(instance.norm, type);
  if (!published) {
    return [`Use a published message type for ${instance.norm.name}.`];
  }

  const { definition } = published;
  const feedback = fieldErrors(definition, fields);
  if (feedback.length > 0) {
    return feedback;
  }

  const { sender } = message;
  if (!maySend(definition, sender)) {
    return [`The ${sender} may not send this message type.`];
  }

  const starts = definition.effect?.startInstance === true;
  if (starts && instance.state !== "new") {
    return [
      `The conversation already has an active ${instance.norm.name} instance.`,
    ];
  }
  if (!starts && instance.state !== "active") {
    return [`Start a ${instance.norm.name} instance first.`];
  }
  const context = contextOf(instance, message, timestamp);
  return instanceErrors(instance, published, context);
}

/** Whether this side of the conversation may send the message type. */
export function maySend(
  { sender }: Pick<MessageType, "sender">,
  side: Context["sender"],
): boolean {
  return sender === "either" || sender === side;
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
  message: Pick<Context, "sender" | "fields">,
  timestamp: number,
): ActiveInstance | undefined {
  const { norm } = instance;
  const published = messageTypeOf(norm, message.fields.type);
  // Only a stored message can name a type its norm no longer publishes.
  if (!published) {
    return instance.state === "active" ? instance : undefined;
  }
  const { name, definition } = published;
  if (definition.effect?.endInstance) {
    return undefined;
  }

  const context = contextOf(instance, message, timestamp);
  const facts = nextFacts(context, definition.effect);
  const earlierCounts =
    instance.state === "active" ? instance.messageCounts : [];
  const messageCounts = new Map(earlierCounts);
  const earlierCount = messageCounts.get(name) ?? 0;
  messageCounts.set(name, earlierCount + 1);
  return { norm, state: "active", facts, messageCounts };
}

/** Only published message types can be used in a conversation. */
export function messageTypeOf(
  norm: Norm,
  name: unknown,
): PublishedMessageType | undefined {
  if (!isMessageTypeName(name) || !Object.hasOwn(norm.messageTypes, name)) {
    return undefined;
  }
  const definition = norm.messageTypes[name];
  if (definition === undefined) {
    return undefined;
  }
  return { name, definition };
}

interface PublishedMessageType {
  readonly name: MessageTypeName;
  readonly definition: MessageType;
}

const isMessageTypeName = Schema.is(MessageTypeName);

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

const MESSAGE_NORM_DOCUMENT = `(norm message :description "Either agent can send a text message.")
(message say :sender either
  (field text :type string)
  (effect (start-instance) (end-instance)))`;

/** The norms of a server that has only the built-in `message` norm, which it publishes when its directory has no `norms`. */
export const messageNorms = Either.getOrThrow(
  compileNorms([MESSAGE_NORM_DOCUMENT]),
);

/** Whether the message fields are a `say` of the built-in `message` norm. */
export function isSay({ norm, type }: Readonly<Record<string, unknown>>) {
  return norm === "message" && type === "say";
}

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
  { sender, fields }: Pick<Context, "sender" | "fields">,
  timestamp: number,
): Context {
  const facts = instance.state === "active" ? instance.facts : NO_FACTS;
  return { sender, fields, facts, timestamp };
}

/** The facts of an instance that has not started. */
const NO_FACTS: Facts = new Map();

/** The limit and the parts of the precondition that the message does not meet. */
function instanceErrors(
  instance: Instance,
  { name, definition }: PublishedMessageType,
  context: Context,
): readonly string[] {
  if (instance.state !== "active") {
    return [];
  }
  const { maxPerInstance, precondition } = definition;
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
