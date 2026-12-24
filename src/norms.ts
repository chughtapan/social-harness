/** @file Published norms, the instances of a norm and the messages each instance allows. */
import { Either, Schema } from "effect";
import { type Message, senderRole } from "./messages.js";
import {
  compileDefinitions,
  type Context,
  type Facts,
  fieldErrors,
  type MessageType,
  MessageTypeName,
  nextFacts,
  type Norm,
  NormName,
  unmet,
} from "./norms/index.js";

/** A server compiles its norm documents once, at startup. */
export {
  compileDefinitions,
  type Norm,
  type Norms,
  type TextRule,
} from "./norms/index.js";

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

interface PublishedMessageType {
  readonly name: MessageTypeName;
  readonly definition: MessageType;
}

/** @category Instances */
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

/** @category Instances */
interface EndedInstance {
  readonly state: "ended";
  readonly norm: Norm;
}

/**
 * One execution of a norm.
 *
 * @category Instances
 */
export type Instance = NewInstance | ActiveInstance | EndedInstance;

/** @category Instances */
interface TransitionAcceptedResult {
  readonly type: "accepted";
  readonly instance: Instance;
}

/** @category Instances */
interface TransitionRejectedResult {
  readonly type: "rejected";
  readonly feedback: readonly string[];
}

/** @category Instances */
type TransitionResult = TransitionAcceptedResult | TransitionRejectedResult;

/** The built-in text exchange used by the default PAP deployment. */
export const messageNorm = Either.getOrThrow(
  compileDefinitions([
    `(norm message :description "Either agent can send a text message.")
(message say :sender either
  (field text :type string)
  (effect (start-instance) (end-instance)))`,
  ]),
);

/**
 * Checks a message against an instance of its norm.
 * The timestamp is when the message is checked, in Unix milliseconds.
 * A starting message requires a new instance.
 * Acceptance returns the updated instance.
 * Rejection returns feedback explaining what the norm requires.
 *
 * @category Instances
 */
export function transition(
  instance: Instance,
  message: Message,
  timestamp: number,
): TransitionResult {
  const { norm, type, ...content } = message.fields;
  if (norm !== instance.norm.name) {
    return reject(`Use the ${instance.norm.name} norm.`);
  }
  const published = messageTypeOf(instance.norm, type);
  if (!published) {
    return reject(`Use a published message type for ${instance.norm.name}.`);
  }
  const { definition } = published;
  const feedback = fieldErrors(definition, content);
  if (feedback.length > 0) {
    return { type: "rejected", feedback };
  }
  const context = contextOf(instance, message, timestamp);
  const { sender } = context;
  if (definition.sender !== "either" && definition.sender !== sender) {
    return reject(`The ${sender} may not send this message type.`);
  }
  const starts = definition.effect?.startInstance === true;
  if (starts && instance.state !== "new") {
    return reject(`A new ${instance.norm.name} instance is required.`);
  }
  if (!starts && instance.state !== "active") {
    return reject(`Start a ${instance.norm.name} instance first.`);
  }
  const problems = instanceErrors(instance, published, context);
  if (problems.length > 0) {
    return { type: "rejected", feedback: problems };
  }
  return {
    type: "accepted",
    instance: nextInstance(instance, published, context),
  };
}

/** Restore an allowed message without repeating the firewall check. */
export function applyAllowed(
  instance: Instance,
  message: Message,
  timestamp: number,
): Instance {
  const published = messageTypeOf(instance.norm, message.fields.type);
  if (!published) {
    return instance;
  }
  return nextInstance(
    instance,
    published,
    contextOf(instance, message, timestamp),
  );
}

/** Only published message types can be used in a conversation. */
function messageTypeOf(norm: Norm, name: unknown) {
  if (
    !Schema.is(MessageTypeName)(name) ||
    !Object.hasOwn(norm.messageTypes, name)
  ) {
    return undefined;
  }
  const definition = norm.messageTypes[name];
  return definition && { name, definition };
}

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
  return precondition === undefined ? [] : unmet(precondition, context);
}

function nextInstance(
  instance: Instance,
  { name, definition }: PublishedMessageType,
  context: Context,
): ActiveInstance | EndedInstance {
  const { norm } = instance;
  const { effect } = definition;
  if (effect?.endInstance) {
    return { norm, state: "ended" };
  }
  const facts = nextFacts(context, effect);
  const messageCounts = new Map(
    instance.state === "active" ? instance.messageCounts : [],
  );
  messageCounts.set(name, (messageCounts.get(name) ?? 0) + 1);
  return { norm, state: "active", facts, messageCounts };
}

/** What a precondition or effect reads. Only an active instance has facts. */
function contextOf(
  instance: Instance,
  { sender, fields }: Message,
  timestamp: number,
): Context {
  const facts =
    instance.state === "active" ? instance.facts : new Map<never, never>();
  return { sender: senderRole(sender), fields, facts, timestamp };
}

function reject(reason: string): TransitionRejectedResult {
  return { type: "rejected", feedback: [reason] };
}
