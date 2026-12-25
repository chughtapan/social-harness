/** @file What a message type requires and changes, and whether a message meets its field constraints and precondition. */

import { Ajv, type ErrorObject } from "ajv";
import { type JSONSchema, Predicate, Record as Records, Schema } from "effect";
import { formats } from "./fields.js";

const validator = new Ajv({
  allErrors: true,
  ownProperties: true,
  addUsedSchema: false,
});
for (const [name, isWritten] of Records.toEntries(formats)) {
  validator.addFormat(name, isWritten);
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
 * A value that can be a list.
 *
 * @category Preconditions
 */
export type ListValue = FieldValue | FactValue;

/**
 * What a condition compares.
 *
 * @category Preconditions
 */
export type Value = ListValue | ParticipantValue;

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
 * What must hold for a message to be allowed.
 *
 * @category Preconditions
 */
export type Condition = Test | AndCondition | OrCondition | NotCondition;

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
 * The value of each fact to set. A flag is set to true.
 *
 * @category Effects
 */
type SetFacts = Readonly<Record<Fact, FactContent>>;

/** @category Effects */
interface StartingEffect {
  readonly startInstance: true;
  readonly endInstance?: never;
  readonly clearFacts?: never;
  readonly setFacts?: SetFacts;
}

/** @category Effects */
interface ContinuingEffect {
  readonly startInstance?: never;
  readonly endInstance?: never;
  readonly clearFacts?: readonly Fact[];
  readonly setFacts?: SetFacts;
}

/** @category Effects */
interface EndingEffect {
  readonly startInstance?: never;
  readonly endInstance: true;
  readonly clearFacts?: never;
  readonly setFacts?: never;
}

/** @category Effects */
interface StandaloneEffect {
  readonly startInstance: true;
  readonly endInstance: true;
  readonly clearFacts?: never;
  readonly setFacts?: never;
}

/** @category Norm definition */
interface BaseMessageType {
  readonly sender: Sender;
  readonly fieldsSchema: JSONSchema.JsonSchema7Object;
}

/**
 * A message type that needs no active instance.
 *
 * @category Norm definition
 */
interface OpeningMessageType extends BaseMessageType {
  readonly maxPerInstance?: never;
  readonly precondition?: never;
  readonly effect: StartingEffect | StandaloneEffect;
}

/**
 * A message type that needs an active instance.
 *
 * @category Norm definition
 */
interface FollowingMessageType extends BaseMessageType {
  readonly maxPerInstance?: number;
  readonly precondition?: Condition;
  readonly effect?: ContinuingEffect | EndingEffect;
}

/**
 * The sender, field and sequence constraints for one type of message.
 *
 * @category Norm definition
 */
export type MessageType = OpeningMessageType | FollowingMessageType;

/**
 * What a fact is set to. A flag is set to true.
 *
 * @category Effects
 */
export type FactContent = true | FieldValue | ParticipantValue;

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

/**
 * The facts of an instance that are set.
 *
 * @category Instances
 */
export type Facts = ReadonlyMap<Fact, FactState>;

/** A message and the instance it is checked against. */
export interface Context {
  readonly sender: "client" | "server";
  readonly fields: Readonly<Record<string, unknown>>;
  readonly facts: Facts;
  readonly timestamp: number;
}

/** What is wrong with the fields of a message besides its norm and type, in words. */
export function fieldErrors(
  { fieldsSchema }: MessageType,
  content: Readonly<Record<string, unknown>>,
): readonly string[] {
  const validate = validator.compile(fieldsSchema);
  if (validate(content)) {
    return [];
  }
  const errors = validate.errors ?? [];
  return errors.map(describeFieldError);
}

/** Each requirement of a condition that the message does not meet, in words. */
export function unmet(required: Condition, context: Context) {
  const parts = "and" in required ? required.and : [required];
  const unmetParts = parts.filter((part) => {
    const holds = evaluateCondition(part, (test) => testPasses(test, context));
    return !holds;
  });
  return unmetParts.map(
    (part) => `This message requires that ${describeCondition(part)}.`,
  );
}

/**
 * Whether some message could meet the condition, given only the facts. A test
 * that reads a field can go either way, unless both of its operands are the
 * same field or fact.
 */
export function canHold(required: Condition, context: Context): boolean {
  const result = evaluateCondition(required, (test) =>
    testPassesOnFacts(test, context),
  );
  return result !== false;
}

/** The facts after a message’s effect. The compiler’s search and the instance update both use it. */
export function nextFacts(
  context: Context,
  effect: MessageType["effect"],
): Facts {
  const facts = new Map(context.facts);
  for (const name of effect?.clearFacts ?? []) {
    facts.delete(name);
  }
  for (const [name, source] of Records.toEntries(effect?.setFacts ?? {})) {
    const value = source === true ? true : valueOf(source, context);
    facts.set(name, { value, timestamp: context.timestamp });
  }
  return facts;
}

/** Every test in a condition, at any depth. */
export function testsIn(required: Condition): readonly Test[] {
  if ("and" in required) {
    return required.and.flatMap(testsIn);
  }
  if ("or" in required) {
    return required.or.flatMap(testsIn);
  }
  if ("not" in required) {
    return testsIn(required.not);
  }
  return [required];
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

function describeFieldError(error: ErrorObject): string {
  if (error.keyword === "additionalProperties") {
    const name = String(error.params.additionalProperty);
    return `Unexpected field ${error.instancePath}/${name}.`;
  }
  return validator.errorsText([error], { dataVar: "fields" });
}

/** Whether a test passes given only the facts, or undefined when it could go either way. */
function testPassesOnFacts(test: Test, context: Context): boolean | undefined {
  const facts = factsIn(test);
  const areFactsSet = facts.every((name) => context.facts.has(name));
  if (!areFactsSet) {
    return false;
  }
  if ("fact" in test) {
    return true;
  }
  if ("equals" in test && isEqual(...test.equals)) {
    return true;
  }
  if ("subset" in test && isEqual(...test.subset)) {
    return true;
  }
  const missing = valuesIn(test).some(
    (item) => valueOf(item, context) === undefined,
  );
  if (missing) {
    return undefined;
  }
  return testPasses(test, context);
}

/** The value in the message or instance. A fact that is not set has none. */
function valueOf(item: Value, context: Context): unknown {
  if ("field" in item) {
    return Object.hasOwn(context.fields, item.field)
      ? context.fields[item.field]
      : undefined;
  }
  if ("fact" in item) {
    return context.facts.get(item.fact)?.value;
  }
  const { sender } = context;
  const recipient = sender === "server" ? "client" : "server";
  return item.participant === "sender" ? sender : recipient;
}

/** Combines the tests’ results. A result is undefined when a test could go either way. */
function evaluateCondition(
  required: Condition,
  check: (test: Test) => boolean | undefined,
): boolean | undefined {
  if ("and" in required) {
    return evaluateAnd(required.and, check);
  }
  if ("or" in required) {
    return evaluateOr(required.or, check);
  }
  if ("not" in required) {
    const result = evaluateCondition(required.not, check);
    return result === undefined ? undefined : !result;
  }
  return check(required);
}

/** False at the first condition that fails, which skips the rest. */
function evaluateAnd(
  parts: readonly Condition[],
  check: (test: Test) => boolean | undefined,
): boolean | undefined {
  let result: boolean | undefined = true;
  for (const part of parts) {
    const partResult = evaluateCondition(part, check);
    if (partResult === false) {
      return false;
    }
    if (partResult === undefined) {
      result = undefined;
    }
  }
  return result;
}

/** True at the first condition that holds, which skips the rest. */
function evaluateOr(
  parts: readonly Condition[],
  check: (test: Test) => boolean | undefined,
): boolean | undefined {
  let result: boolean | undefined = false;
  for (const part of parts) {
    const partResult = evaluateCondition(part, check);
    if (partResult === true) {
      return true;
    }
    if (partResult === undefined) {
      result = undefined;
    }
  }
  return result;
}

function testPasses(test: Test, context: Context): boolean {
  if ("fact" in test) {
    return context.facts.has(test.fact);
  }
  if ("elapsed" in test) {
    const state = context.facts.get(test.elapsed.fact);
    if (typeof state?.value !== "number") {
      return false;
    }
    const elapsesAt = state.timestamp + state.value * 1000;
    return context.timestamp >= elapsesAt;
  }
  const [left, right] = valuesIn(test).map((item) => valueOf(item, context));
  if (left === undefined || right === undefined) {
    return false;
  }
  if ("equals" in test) {
    return isEqual(left, right);
  }
  if ("member" in test) {
    return isItem(left, right);
  }
  return Array.isArray(left) && left.every((item) => isItem(item, right));
}

function describeCondition(required: Condition): string {
  if ("and" in required) {
    const parts = required.and.map(describeCondition);
    return `(${parts.join(" and ")})`;
  }
  if ("or" in required) {
    const parts = required.or.map(describeCondition);
    return `(${parts.join(" or ")})`;
  }
  if ("not" in required) {
    return `it is false that ${describeCondition(required.not)}`;
  }
  if ("fact" in required) {
    return `${required.fact} is set`;
  }
  if ("elapsed" in required) {
    return `the seconds in ${required.elapsed.fact} have passed since it was set`;
  }
  const [left = "", right = ""] = valuesIn(required).map(describeValue);
  if ("equals" in required) {
    return `${left} equals ${right}`;
  }
  if ("member" in required) {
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

function isItem(item: unknown, list: unknown): boolean {
  return Array.isArray(list) && list.some((other) => isEqual(item, other));
}

/** Whether two values are the same: lists in the same order, and records with the same fields in any order. */
function isEqual(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return areListsEqual(left, right);
  }
  if (Predicate.isRecord(left) && Predicate.isRecord(right)) {
    return areRecordsEqual(left, right);
  }
  return left === right;
}

function areListsEqual(
  left: readonly unknown[],
  right: readonly unknown[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((item, index) => {
    const other = right[index];
    return other !== undefined && isEqual(item, other);
  });
}

function areRecordsEqual(
  left: Readonly<Record<PropertyKey, unknown>>,
  right: Readonly<Record<PropertyKey, unknown>>,
): boolean {
  const names = Object.keys(left);
  if (names.length !== Object.keys(right).length) {
    return false;
  }
  return names.every((name) => {
    const mine = left[name];
    const theirs = Object.hasOwn(right, name) ? right[name] : undefined;
    if (mine === undefined || theirs === undefined) {
      return false;
    }
    return isEqual(mine, theirs);
  });
}
