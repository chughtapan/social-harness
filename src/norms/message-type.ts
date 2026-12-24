/** @file What a message type requires and changes besides its fields, and whether a message meets its precondition. */

import { Predicate, Record as Records, Schema } from "effect";

/** Facts are named within a norm. */
export const factName = Schema.NonEmptyString.pipe(Schema.brand("Fact"));

/** The key of a fact in a norm instance. */
export type Fact = typeof factName.Type;

/** A field of the message. */
interface FieldValue {
  readonly field: string;
}

/** A fact of the instance. As a condition, it holds when the fact is set. */
interface FactValue<F = Fact> {
  readonly fact: F;
}

/** The agent that sends or receives the message, as "client" or "server". */
interface ParticipantValue {
  readonly participant: "sender" | "recipient";
}

/** A value that can be a list. */
export type ListValue<F = Fact> = FieldValue | FactValue<F>;

/** What a condition compares. */
export type Value<F = Fact> = ListValue<F> | ParticipantValue;

/** Holds when both values are the same. */
interface EqualsCondition<F> {
  readonly equals: readonly [Value<F>, Value<F>];
}

/** Holds when the first value is an item of the second. */
interface MemberCondition<F> {
  readonly member: readonly [Value<F>, ListValue<F>];
}

/** Holds when every item of the first value is an item of the second. */
interface SubsetCondition<F> {
  readonly subset: readonly [ListValue<F>, ListValue<F>];
}

/** Holds when the number of seconds the fact holds has passed since it was set. */
interface ElapsedCondition<F> {
  readonly elapsed: FactValue<F>;
}

/** A condition that contains no other condition. */
export type Test<F = Fact> =
  | FactValue<F>
  | EqualsCondition<F>
  | MemberCondition<F>
  | SubsetCondition<F>
  | ElapsedCondition<F>;

/** Holds when every condition holds. */
interface AndCondition<F> {
  readonly and: ReadonlyArray<Condition<F>>;
}

/** Holds when at least one condition holds. */
interface OrCondition<F> {
  readonly or: ReadonlyArray<Condition<F>>;
}

/** Holds when the condition does not. */
interface NotCondition<F> {
  readonly not: Condition<F>;
}

/** What must hold for a message to be allowed. */
export type Condition<F = Fact> =
  | Test<F>
  | AndCondition<F>
  | OrCondition<F>
  | NotCondition<F>;

const fieldValue = Schema.Struct({ field: Schema.NonEmptyString });
const factValue = Schema.Struct({ fact: factName });
const participantValue = Schema.Struct({
  participant: Schema.Literal("sender", "recipient"),
});
const listValue = Schema.Union(fieldValue, factValue);
const value = Schema.Union(listValue, participantValue);
const condition: Schema.Schema<Condition, Condition<string>> = Schema.Union(
  factValue,
  Schema.Struct({ equals: Schema.Tuple(value, value) }),
  Schema.Struct({ member: Schema.Tuple(value, listValue) }),
  Schema.Struct({ subset: Schema.Tuple(listValue, listValue) }),
  Schema.Struct({ elapsed: factValue }),
  Schema.Struct({ and: Schema.Array(Schema.suspend(() => condition)) }),
  Schema.Struct({ or: Schema.Array(Schema.suspend(() => condition)) }),
  Schema.Struct({ not: Schema.suspend(() => condition) }),
);

const sender = Schema.Literal("client", "server", "either");
/** Which agent may send a message. */
export type Sender = typeof sender.Type;
/** Whether a name says who may send a message. */
export const isSender = Schema.is(sender);
const limit = Schema.Int.pipe(Schema.positive());
/** A message limit counts the messages of one type that an instance accepts. */
export const isMessageLimit = Schema.is(limit);

const yes = Schema.Literal(true);
const absent = Schema.optional(Schema.Never);
const factContent = Schema.Union(yes, fieldValue, participantValue);
/** The value of each fact to set. A flag is set to true. */
const SetFacts = Schema.Record({
  key: factName,
  value: factContent,
});
const standalone = Schema.Struct({
  startInstance: yes,
  endInstance: yes,
  clearFacts: absent,
  setFacts: absent,
});
const starting = Schema.Struct({
  startInstance: yes,
  endInstance: absent,
  clearFacts: absent,
  setFacts: Schema.optional(SetFacts),
});
const continuing = Schema.Struct({
  startInstance: absent,
  endInstance: absent,
  clearFacts: Schema.optional(Schema.Array(factName)),
  setFacts: Schema.optional(SetFacts),
});
const ending = Schema.Struct({
  startInstance: absent,
  endInstance: yes,
  clearFacts: absent,
  setFacts: absent,
});

/** The parts of a message type that needs no active instance. */
export const opening = {
  sender,
  maxPerInstance: absent,
  precondition: absent,
  effect: Schema.Union(standalone, starting),
};
/** The parts of a message type that needs an active instance. */
export const following = {
  sender,
  maxPerInstance: Schema.optional(limit),
  precondition: Schema.optional(condition),
  effect: Schema.optional(Schema.Union(ending, continuing)),
};

/** What a message changes in its instance. */
export interface Effect {
  readonly startInstance?: true;
  readonly endInstance?: true;
  readonly clearFacts?: readonly Fact[];
  readonly setFacts?: typeof SetFacts.Type;
}

/** What a fact is set to. A flag is set to true. */
export type FactContent = typeof factContent.Encoded;

/** A fact that is set. */
interface FactState {
  /** A flag has the value true. */
  readonly value: unknown;
  /** Unix milliseconds when the fact was last set. */
  readonly timestamp: number;
}

/** The facts of an instance that are set. */
export type Facts = ReadonlyMap<Fact, FactState>;

/** A message and the instance it is checked against. */
export interface Context {
  readonly sender: "client" | "server";
  readonly fields: Readonly<Record<string, unknown>>;
  readonly facts: Facts;
  readonly timestamp: number;
}

/** Each requirement of a condition that the message does not meet, in words. */
export function unmet(required: Condition, context: Context) {
  const parts = "and" in required ? required.and : [required];
  return parts
    .filter((part) => !evaluate(part, (leaf) => passes(leaf, context)))
    .map((part) => `This message requires that ${describe(part)}.`);
}

/** At startup, a comparison that needs a message field can still go either way. */
export function canHold(required: Condition, context: Context): boolean {
  return (
    evaluate(required, (leaf) => {
      if (!factsIn(leaf).every((name) => context.facts.has(name))) {
        return false;
      }
      if ("fact" in leaf) {
        return true;
      }
      if ("equals" in leaf && isEqual(...leaf.equals)) {
        return true;
      }
      if ("subset" in leaf && isEqual(...leaf.subset)) {
        return true;
      }
      return valuesIn(leaf).some((item) => valueOf(item, context) === undefined)
        ? undefined
        : passes(leaf, context);
    }) !== false
  );
}

/** Apply the same fact changes during compilation, live checks and replay. */
export function nextFacts(context: Context, effect?: Effect): Facts {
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
export function factsIn(leaf: Test): readonly Fact[] {
  return valuesIn(leaf).flatMap((item) => ("fact" in item ? [item.fact] : []));
}

/** The values a test reads. */
export function valuesIn(leaf: Test): readonly Value[] {
  if ("fact" in leaf) {
    return [leaf];
  }
  if ("elapsed" in leaf) {
    return [leaf.elapsed];
  }
  if ("equals" in leaf) {
    return leaf.equals;
  }
  return "member" in leaf ? leaf.member : leaf.subset;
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

/** Combines the tests’ results. A result is undefined when a test could go either way. */
function evaluate(
  required: Condition,
  check: (leaf: Test) => boolean | undefined,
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

function passes(leaf: Test, context: Context): boolean {
  if ("fact" in leaf) {
    return context.facts.has(leaf.fact);
  }
  if ("elapsed" in leaf) {
    const state = context.facts.get(leaf.elapsed.fact);
    return (
      typeof state?.value === "number" &&
      context.timestamp >= state.timestamp + state.value * 1000
    );
  }
  const [left, right] = valuesIn(leaf).map((item) => valueOf(item, context));
  if (left === undefined || right === undefined) {
    return false;
  }
  if ("equals" in leaf) {
    return isEqual(left, right);
  }
  return "member" in leaf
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
