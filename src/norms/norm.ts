/** @file What a norm is: its message types, their preconditions and effects, and the names and facts they use. */

import { type JSONSchema, Schema } from "effect";

/** A lowercase letter followed by at most 63 lowercase letters, digits or hyphens. */
export const Name = Schema.String.pipe(
  Schema.pattern(/^[a-z][a-z0-9-]{0,63}$/u),
);

/** Identifies a norm. */
export const NormName = Name.pipe(Schema.brand("NormName"));
/** @category Norm definition */
export type NormName = typeof NormName.Type;

/** The message type within its norm. */
export const MessageTypeName = Name.pipe(Schema.brand("MessageTypeName"));
/**
 * The message type within its norm.
 *
 * @category Norm definition
 */
export type MessageTypeName = typeof MessageTypeName.Type;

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

const Sender = Schema.Literal("client", "server", "either");
/** Recognize the sender of a message declaration. */
export const isSender = Schema.is(Sender);
/**
 * Which agent may send a message.
 *
 * @category Norm definition
 */
type Sender = typeof Sender.Type;

const Fact = Name.pipe(Schema.brand("Fact"));
/** Whether text is a valid name for a fact. */
export const isFact = Schema.is(Fact);
/**
 * Facts are named within a norm.
 *
 * @category Preconditions
 */
export type Fact = typeof Fact.Type;

/**
 * A norm describes how agents exchange messages.
 *
 * @category Norm definition
 */
export interface Norm {
  readonly name: NormName;
  readonly description: string;
  readonly messageTypes: readonly MessageType[];
}

/**
 * The sender, field and sequence constraints for one type of message.
 *
 * @category Norm definition
 */
export interface MessageType {
  /** Identifies the message type within its norm. */
  readonly name: MessageTypeName;
  readonly sender: Sender;
  readonly fieldsSchema: JSONSchema.JsonSchema7Object;
  /** How many messages of this type an instance permits. A message type that starts an instance has no limit. */
  readonly maxPerInstance?: number;
  /** What must hold in the instance for the norm to permit a message of this type. A message type that starts an instance has no precondition. */
  readonly precondition?: Condition;
  readonly effect?: Effect;
}

/**
 * What an allowed message changes. A message type whose effect starts an
 * instance needs no active instance. Every other message type needs one.
 *
 * @category Effects
 */
export interface Effect {
  /** Starts an instance. Such a message clears no facts. */
  readonly startInstance?: true;
  /** Ends the instance. Such a message sets and clears no facts. With `startInstance`, the one message starts and ends an instance. */
  readonly endInstance?: true;
  readonly clearFacts?: readonly Fact[];
  readonly setFacts?: SetFacts;
}

/**
 * The value of each fact to set. A flag is set to true.
 *
 * @category Effects
 */
type SetFacts = Readonly<Record<Fact, FactContent>>;

/**
 * What a fact is set to. A flag is set to true.
 *
 * @category Effects
 */
export type FactContent = true | FieldValue | ParticipantValue;

/**
 * What must hold for a norm to permit a message.
 *
 * @category Preconditions
 */
export type Condition = Test | AndCondition | OrCondition | NotCondition;

/**
 * Holds when every condition holds.
 *
 * @category Preconditions
 */
interface AndCondition {
  readonly and: readonly Condition[];
}

/**
 * Holds when at least one condition holds.
 *
 * @category Preconditions
 */
interface OrCondition {
  readonly or: readonly Condition[];
}

/**
 * Holds when the condition does not.
 *
 * @category Preconditions
 */
interface NotCondition {
  readonly not: Condition;
}

/**
 * A condition that contains no other condition.
 *
 * @category Preconditions
 */
export type Test =
  | FactValue
  | EqualsCondition
  | MemberCondition
  | SubsetCondition
  | ElapsedCondition;

/**
 * Holds when both values are the same.
 *
 * @category Preconditions
 */
interface EqualsCondition {
  readonly equals: readonly [Value, Value];
}

/**
 * Holds when the first value is an item of the second.
 *
 * @category Preconditions
 */
interface MemberCondition {
  readonly member: readonly [Value, ListValue];
}

/**
 * Holds when every item of the first value is an item of the second.
 *
 * @category Preconditions
 */
interface SubsetCondition {
  readonly subset: readonly [ListValue, ListValue];
}

/**
 * Holds when the number of seconds the fact holds has passed since it was set.
 *
 * @category Preconditions
 */
interface ElapsedCondition {
  readonly elapsed: FactValue;
}

/**
 * What a condition compares.
 *
 * @category Preconditions
 */
export type Value = ListValue | ParticipantValue;

/**
 * A value that can be a list.
 *
 * @category Preconditions
 */
export type ListValue = FieldValue | FactValue;

/**
 * A field of the message.
 *
 * @category Preconditions
 */
interface FieldValue {
  readonly field: string;
}

/**
 * A fact of the instance. As a condition, it holds when the fact is set.
 *
 * @category Preconditions
 */
interface FactValue {
  readonly fact: Fact;
}

/**
 * The agent that sends or receives the message, as "client" or "server".
 *
 * @category Preconditions
 */
interface ParticipantValue {
  readonly participant: "sender" | "recipient";
}

/**
 * The facts of an instance that are set.
 *
 * @category Instances
 */
export type Facts = ReadonlyMap<Fact, FactState>;

/**
 * A fact that is set.
 *
 * @category Instances
 */
export interface FactState {
  /** A flag has the value true. */
  readonly value: unknown;
  /** Unix milliseconds when the fact was last set. */
  readonly timestamp: number;
}
