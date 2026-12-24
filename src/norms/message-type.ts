/** @file What a message type requires and changes, and whether a message meets its field constraints and precondition. */

import { Ajv } from "ajv";
import {
  Array as Arrays,
  type JSONSchema,
  Order,
  Predicate,
  Record as Records,
  Schema,
} from "effect";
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
  return (validate.errors ?? []).map((error) =>
    error.keyword === "additionalProperties"
      ? `Unexpected field ${error.instancePath}/${String(error.params.additionalProperty)}.`
      : validator.errorsText([error], { dataVar: "fields" }),
  );
}

/** Each requirement of a condition that the message does not meet, in words. */
export function unmet(required: Condition, context: Context) {
  const parts = "and" in required ? required.and : [required];
  return parts
    .filter((part) => !evaluate(part, (test) => passes(test, context)))
    .map((part) => `This message requires that ${describe(part)}.`);
}

/**
 * Whether some message could meet the condition, given only the facts. A test
 * that reads a field can go either way, unless both of its operands are the
 * same field or fact. A test that the condition repeats goes the same way
 * each time. `assumed` holds the way chosen for each such test so far.
 */
export function canHold(
  required: Condition,
  context: Context,
  assumed?: ReadonlyMap<string, boolean>,
): boolean {
  let open: string | undefined;
  const result = evaluate(required, (test) => {
    const known = resultOf(test, context);
    if (known !== undefined) {
      return known;
    }
    const text = testText(test);
    const way = assumed?.get(text);
    if (way === undefined) {
      open ??= text;
    }
    return way;
  });
  const next = open;
  if (result !== undefined || next === undefined) {
    return result === true;
  }
  return [true, false].some((way) =>
    canHold(required, context, new Map(assumed).set(next, way)),
  );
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
  return "not" in required ? testsIn(required.not) : [required];
}

/** The facts a test reads. */
export function factsIn(test: Test): readonly Fact[] {
  return valuesIn(test).flatMap((item) => ("fact" in item ? [item.fact] : []));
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
  return "member" in test ? test.member : test.subset;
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
  const isServer = context.sender === "server";
  return isServer === (item.participant === "sender") ? "server" : "client";
}

/** The test's result, or undefined if it depends on a value that is not known yet. */
function resultOf(test: Test, context: Context): boolean | undefined {
  if (!factsIn(test).every((name) => context.facts.has(name))) {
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
  return valuesIn(test).some((item) => valueOf(item, context) === undefined)
    ? undefined
    : passes(test, context);
}

/** A string that is the same for two tests that always have the same result. The operands of `equals` can come in either order. */
function testText(test: Test): string {
  return "equals" in test
    ? JSON.stringify(
        Arrays.sort(
          test.equals.map((item) => JSON.stringify(item)),
          Order.string,
        ),
      )
    : JSON.stringify(test);
}

/** Combines the tests’ results. A result is undefined when a test could go either way. */
function evaluate(
  required: Condition,
  check: (test: Test) => boolean | undefined,
): boolean | undefined {
  if ("and" in required || "or" in required) {
    const all = "and" in required;
    const parts = all ? required.and : required.or;
    let result: boolean | undefined = all;
    for (const part of parts) {
      const value = evaluate(part, check);
      if (value === undefined) {
        result = undefined;
      } else if (value !== all) {
        return value;
      }
    }
    return result;
  }
  if ("not" in required) {
    const result = evaluate(required.not, check);
    return result === undefined ? undefined : !result;
  }
  return check(required);
}

function passes(test: Test, context: Context): boolean {
  if ("fact" in test) {
    return context.facts.has(test.fact);
  }
  if ("elapsed" in test) {
    const state = context.facts.get(test.elapsed.fact);
    return (
      typeof state?.value === "number" &&
      context.timestamp >= state.timestamp + state.value * 1000
    );
  }
  const [left, right] = valuesIn(test).map((item) => valueOf(item, context));
  if (left === undefined || right === undefined) {
    return false;
  }
  if ("equals" in test) {
    return isEqual(left, right);
  }
  return "member" in test
    ? isItem(left, right)
    : Array.isArray(left) && left.every((item) => isItem(item, right));
}

function describe(required: Condition): string {
  if ("and" in required) {
    return `(${required.and.map(describe).join(" and ")})`;
  }
  if ("or" in required) {
    return `(${required.or.map(describe).join(" or ")})`;
  }
  if ("not" in required) {
    return `it is false that ${describe(required.not)}`;
  }
  if ("fact" in required) {
    return `${required.fact} is set`;
  }
  if ("elapsed" in required) {
    return `the seconds in ${required.elapsed.fact} have passed since it was set`;
  }
  const [left = "", right = ""] = valuesIn(required).map(nameOf);
  if ("equals" in required) {
    return `${left} equals ${right}`;
  }
  return "member" in required
    ? `${left} is an item of ${right}`
    : `every item of ${left} is an item of ${right}`;
}

function nameOf(item: Value): string {
  if ("field" in item) {
    return `the field ${item.field}`;
  }
  return "fact" in item ? item.fact : `the ${item.participant}`;
}

function isItem(item: unknown, list: unknown): boolean {
  return Array.isArray(list) && list.some((other) => isEqual(item, other));
}

/** Whether two values are the same: lists in the same order, and records with the same fields in any order. */
function isEqual(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((item, index) => {
        const other: unknown = right[index];
        return other !== undefined && isEqual(item, other);
      })
    );
  }
  if (!Predicate.isRecord(left) || !Predicate.isRecord(right)) {
    return left === right;
  }
  const names = Object.keys(left);
  return (
    names.length === Object.keys(right).length &&
    names.every((name) => {
      const mine = left[name];
      const theirs = Object.hasOwn(right, name) ? right[name] : undefined;
      return (
        mine !== undefined && theirs !== undefined && isEqual(mine, theirs)
      );
    })
  );
}
