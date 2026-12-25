/**
 * @file What a norm and its message types require and change, and whether an
 * instance permits a message. Start at {@link sequenceErrors}; the
 * declarations begin at {@link Norm}.
 */

import { type JSONSchema, Record as Records, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";

/** A message and the instance it is checked against. */
export interface Context {
  readonly sender: "client" | "server";
  /** The message’s fields other than `norm` and `type`. */
  readonly content: Readonly<Record<string, unknown>>;
  /** When the message is checked, in Unix milliseconds. */
  readonly timestamp: number;
  /** The active instance of the message’s norm, if there is one. */
  readonly instance?: InstanceState;
}

/** The facts and message counts of an active instance. */
export interface InstanceState {
  readonly facts: Facts;
  /** How many messages of each type the instance has accepted. */
  readonly messageCounts: ReadonlyMap<MessageTypeName, number>;
}

/**
 * Returns why the instance does not permit the message, apart from its
 * fields: its sender, whether it starts an instance, its limit and the parts
 * of its precondition that are not met. Returns nothing if the message is
 * permitted.
 */
export function sequenceErrors(
  norm: NormName,
  { name, sender, effect, maxPerInstance, precondition }: MessageType,
  context: Context,
): readonly string[] {
  if (sender !== "either" && sender !== context.sender) {
    return [`The ${context.sender} may not send this message type.`];
  }
  const starts = effect?.startInstance === true;
  if (context.instance === undefined) {
    return starts ? [] : [`Start a ${norm} instance first.`];
  }
  if (starts) {
    return [`The conversation already has an active ${norm} instance.`];
  }
  const count = context.instance.messageCounts.get(name) ?? 0;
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

/** Returns the instance after a permitted message, or nothing if the message ended it. */
export function nextState(
  { name, effect }: MessageType,
  context: Context,
): InstanceState | undefined {
  if (effect?.endInstance) {
    return undefined;
  }
  const { instance, timestamp } = context;
  const facts = new Map(instance?.facts);
  for (const fact of effect?.clearFacts ?? []) {
    facts.delete(fact);
  }
  for (const [fact, source] of Records.toEntries(effect?.setFacts ?? {})) {
    const value = source === true ? true : valueOf(source, context);
    facts.set(fact, { value, timestamp });
  }
  const messageCounts = new Map(instance?.messageCounts);
  const earlierCount = messageCounts.get(name) ?? 0;
  messageCounts.set(name, earlierCount + 1);
  return { facts, messageCounts };
}

/** The facts a test reads. */
export function factsIn(test: Test): readonly Fact[] {
  const facts = valuesIn(test).filter((item) => "fact" in item);
  return facts.map((item) => item.fact);
}

/** The values a test reads. */
export function valuesIn(test: Test): readonly Value[] {
  if ("fact" in test) {
    return [test];
  }
  if ("elapsed" in test) {
    return [test.elapsed];
  }
  if ("equals" in test) {
    return test.equals;
  }
  if ("member" in test) {
    return test.member;
  }
  return test.subset;
}

/** Each requirement of a condition that the message fails, in words. A requirement that reads a missing value could go either way, and is not listed. */
function unmet(condition: Condition, context: Context): readonly string[] {
  const parts = "and" in condition ? condition.and : [condition];
  const unmetParts = parts.filter(
    (part) => evaluateCondition(part, context) === false,
  );
  return unmetParts.map(
    (part) => `This message requires that ${describeCondition(part)}.`,
  );
}

/** Whether the condition holds, or undefined when it could go either way. */
function evaluateCondition(
  condition: Condition,
  context: Context,
): boolean | undefined {
  if ("and" in condition) {
    return evaluateParts(condition.and, context, false);
  }
  if ("or" in condition) {
    return evaluateParts(condition.or, context, true);
  }
  if ("not" in condition) {
    const result = evaluateCondition(condition.not, context);
    return result === undefined ? undefined : !result;
  }
  return testPasses(condition, context);
}

/** `decisive` at the first condition with that result, which skips the rest: false decides an `and`, true an `or`. */
function evaluateParts(
  parts: readonly Condition[],
  context: Context,
  decisive: boolean,
): boolean | undefined {
  let result: boolean | undefined = !decisive;
  for (const part of parts) {
    const partResult = evaluateCondition(part, context);
    if (partResult === decisive) {
      return decisive;
    }
    if (partResult === undefined) {
      result = undefined;
    }
  }
  return result;
}

/**
 * Whether a test passes. A test fails when a fact it reads is not set. It is
 * undefined when a value it reads is missing, so that it could go either
 * way, unless both of its operands are the same field or fact.
 */
function testPasses(test: Test, context: Context): boolean | undefined {
  const states = factsIn(test).map((fact) => stateOf(fact, context));
  if (states.includes(undefined)) {
    return false;
  }
  if ("fact" in test) {
    return true;
  }
  if ("elapsed" in test) {
    return hasElapsed(test.elapsed.fact, context);
  }
  if ("equals" in test && isDeepStrictEqual(...test.equals)) {
    return true;
  }
  if ("subset" in test && isDeepStrictEqual(...test.subset)) {
    return true;
  }
  const [left, right] = valuesIn(test).map((item) => valueOf(item, context));
  if (left === undefined || right === undefined) {
    return undefined;
  }
  if ("equals" in test) {
    return isDeepStrictEqual(left, right);
  }
  if ("member" in test) {
    return isItem(left, right);
  }
  return Array.isArray(left) && left.every((item) => isItem(item, right));
}

/** Whether the seconds a set fact holds have passed since it was set, or undefined when its value is missing. */
function hasElapsed(fact: Fact, context: Context): boolean | undefined {
  const state = stateOf(fact, context);
  if (state?.value === undefined) {
    return undefined;
  }
  const { value, timestamp } = state;
  return (
    typeof value === "number" && context.timestamp >= timestamp + value * 1000
  );
}

/** The fact in the instance, or nothing if it is not set. */
function stateOf(fact: Fact, { instance }: Context): FactState | undefined {
  return instance?.facts.get(fact);
}

/** The value in the message or instance. A fact that is not set has none. */
function valueOf(item: Value, context: Context): unknown {
  if ("field" in item) {
    return Object.hasOwn(context.content, item.field)
      ? context.content[item.field]
      : undefined;
  }
  if ("fact" in item) {
    return stateOf(item.fact, context)?.value;
  }
  const { sender } = context;
  const recipient = sender === "server" ? "client" : "server";
  return item.participant === "sender" ? sender : recipient;
}

function isItem(item: unknown, list: unknown): boolean {
  return (
    Array.isArray(list) && list.some((other) => isDeepStrictEqual(item, other))
  );
}

function describeCondition(condition: Condition): string {
  if ("and" in condition) {
    const parts = condition.and.map(describeCondition);
    return `(${parts.join(" and ")})`;
  }
  if ("or" in condition) {
    const parts = condition.or.map(describeCondition);
    return `(${parts.join(" or ")})`;
  }
  if ("not" in condition) {
    return `it is false that ${describeCondition(condition.not)}`;
  }
  if ("fact" in condition) {
    return `${condition.fact} is set`;
  }
  if ("elapsed" in condition) {
    return `the seconds in ${condition.elapsed.fact} have passed since it was set`;
  }
  const [left = "", right = ""] = valuesIn(condition).map(describeValue);
  if ("equals" in condition) {
    return `${left} equals ${right}`;
  }
  if ("member" in condition) {
    return `${left} is an item of ${right}`;
  }
  return `every item of ${left} is an item of ${right}`;
}

function describeValue(item: Value): string {
  if ("field" in item) {
    return `the field ${item.field}`;
  }
  if ("fact" in item) {
    return item.fact;
  }
  return `the ${item.participant}`;
}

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
  /** How many messages of this type an instance accepts. A message type that starts an instance has no limit. */
  readonly maxPerInstance?: number;
  /** What must hold in the instance for a message of this type to be allowed. A message type that starts an instance has no precondition. */
  readonly precondition?: Condition;
  readonly effect?: Effect;
}

const Sender = Schema.Literal("client", "server", "either");
/** Recognize the sender of a message declaration. */
export const isSender = Schema.is(Sender);
/**
 * Which agent may send a message.
 *
 * @category Norm definition
 */
type Sender = typeof Sender.Type;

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
 * What must hold for a message to be allowed.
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
interface FactState {
  /** A flag has the value true. */
  readonly value: unknown;
  /** Unix milliseconds when the fact was last set. */
  readonly timestamp: number;
}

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

const Fact = Name.pipe(Schema.brand("Fact"));
/** Whether text is a valid name for a fact. */
export const isFact = Schema.is(Fact);
/**
 * Facts are named within a norm.
 *
 * @category Preconditions
 */
export type Fact = typeof Fact.Type;
