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
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- Monitoring decodes the message type of stored messages and of its signatures.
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
  /** What the comments in the text of the norm say about the message type, one comment to a line. */
  readonly comment?: string;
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
  /** The value of each fact to set. */
  readonly setFacts?: Readonly<Record<Fact, FactContent>>;
}

/**
 * What a fact is set to: true for a flag, a field of the message, or the
 * agent that sends or receives it.
 *
 * @category Effects
 */
export type FactContent =
  | true
  | { readonly field: string }
  | { readonly participant: "sender" | "recipient" };

/**
 * What must hold for a norm to permit a message: a test, or conditions joined
 * by `and`, `or` and `not`. `and` holds when every condition holds, `or` when
 * at least one does, and `not` when its condition does not.
 *
 * @category Preconditions
 */
export type Condition =
  | Test
  | { readonly and: readonly Condition[] }
  | { readonly or: readonly Condition[] }
  | { readonly not: Condition };

/**
 * A condition that contains no other condition.
 *
 * - `fact` holds when the fact is set.
 * - `equals` holds when both values are the same.
 * - `member` holds when the first value is an item of the second.
 * - `subset` holds when every item of the first value is an item of the second.
 * - `elapsed` holds when the number of seconds the fact holds has passed since it was set.
 *
 * @category Preconditions
 */
export type Test =
  | { readonly fact: Fact }
  | { readonly equals: readonly [Value, Value] }
  | { readonly member: readonly [Value, ListValue] }
  | { readonly subset: readonly [ListValue, ListValue] }
  | { readonly elapsed: { readonly fact: Fact } };

/**
 * What a condition compares: a field of the message, a fact of the instance,
 * or the agent that sends or receives the message, as "client" or "server".
 *
 * @category Preconditions
 */
export type Value =
  | ListValue
  | { readonly participant: "sender" | "recipient" };

/**
 * A value that can be a list: a field of the message or a fact of the
 * instance.
 *
 * @category Preconditions
 */
export type ListValue = { readonly field: string } | { readonly fact: Fact };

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
interface FactState {
  /** A flag has the value true. */
  readonly value: unknown;
  /** Unix milliseconds when the fact was last set. */
  readonly timestamp: number;
}
