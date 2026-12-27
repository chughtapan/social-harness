/** @file Defines the types for norm declarations and instance facts. */

import { type JSONSchema, Schema } from "effect";

/** A lowercase letter followed by at most 63 lowercase letters, digits or hyphens. */
export const Name = Schema.String.pipe(
  Schema.pattern(/^[a-z][a-z0-9-]{0,63}$/u),
);

/** Validates names before the server checks uniqueness. */
export const NormName = Name.pipe(Schema.brand("NormName"));
/**
 * Each norm has a unique name on the server.
 *
 * @category Norm definition
 */
export type NormName = typeof NormName.Type;

/** Uses the same spelling rules as norm names. */
export const MessageTypeName = Name.pipe(Schema.brand("MessageTypeName"));
/**
 * A message type name must be unique within its norm.
 *
 * @category Norm definition
 */
export type MessageTypeName = typeof MessageTypeName.Type;

/** Validates the `norm` and `type` fields together. */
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
/** Accepts `either` when both agents may send the message. */
export const isSender = Schema.is(Sender);
/**
 * A norm can permit either agent to send a message.
 *
 * @category Norm definition
 */
type Sender = typeof Sender.Type;

const Fact = Name.pipe(Schema.brand("Fact"));
/** Checks whether a name can denote a fact. */
export const isFact = Schema.is(Fact);
/**
 * A fact belongs to one norm.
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
  readonly name: MessageTypeName;
  /** Comments above and inside the declaration appear one per line. */
  readonly comment?: string;
  readonly sender: Sender;
  readonly fieldsSchema: JSONSchema.JsonSchema7Object;
  /** Omit the limit for unlimited use. A type that starts an instance must omit it. */
  readonly maxPerInstance?: number;
  /**
   * The condition must hold before the message takes effect. Omit it for
   * types that start an instance.
   */
  readonly precondition?: Condition;
  readonly effect?: Effect;
}

/**
 * A message can start an instance only if its norm has no active instance in
 * the conversation. Every other message requires an active instance.
 *
 * @category Effects
 */
export interface Effect {
  /** A message that starts an instance cannot clear facts. */
  readonly startInstance?: true;
  /**
   * A message that ends an instance cannot set or clear facts. With
   * `startInstance`, one message completes the exchange.
   */
  readonly endInstance?: true;
  readonly clearFacts?: readonly Fact[];
  /**
   * Setting a fact again replaces its value and timestamp. A message cannot
   * also clear that fact.
   */
  readonly setFacts?: Readonly<Record<Fact, FactContent>>;
}

/**
 * A message can set a flag to `true`, copy a required field or record the
 * sender’s or recipient’s role.
 *
 * @category Effects
 */
export type FactContent =
  | true
  | { readonly field: string }
  | { readonly participant: "sender" | "recipient" };

/**
 * Combine tests with `and` to require all of them or `or` to require at least
 * one. Use `not` to reverse the result.
 *
 * @category Preconditions
 */
export type Condition =
  | Test
  | { readonly and: readonly Condition[] }
  | { readonly or: readonly Condition[] }
  | { readonly not: Condition };

/**
 * A test fails if it reads an unset fact.
 *
 * - `fact` holds when the fact is set.
 * - `equals` holds when both values are the same.
 * - `member` holds when the first value is an item of the second.
 * - `subset` holds when every item of the first value is an item of the second.
 * - `elapsed` treats the fact’s value as a duration in seconds. It holds
 *   once that duration has passed since the fact was last set.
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
 * A test can compare required message fields, facts from the active instance
 * and the roles `"client"` and `"server"`.
 *
 * @category Preconditions
 */
export type Value =
  | ListValue
  | { readonly participant: "sender" | "recipient" };

/**
 * Only fields and facts can supply a list to `member` or `subset`.
 *
 * @category Preconditions
 */
export type ListValue = { readonly field: string } | { readonly fact: Fact };

/**
 * Clearing a fact removes its entry.
 *
 * @category Instances
 */
export type Facts = ReadonlyMap<Fact, FactState>;

/**
 * The most recent value and time for a fact.
 *
 * @category Instances
 */
interface FactState {
  readonly value: unknown;
  /** Unix milliseconds when the fact was last set. */
  readonly timestamp: number;
}
