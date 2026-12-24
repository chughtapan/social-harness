/** @file What a message type requires and changes besides its fields, and whether a message meets its precondition. */

import { Predicate, Schema } from "effect";

/** Facts are named within a norm. */
const fact = Schema.NonEmptyString.pipe(Schema.brand("Fact"));

const fieldValue = Schema.Struct({ field: Schema.NonEmptyString });
const participantValue = Schema.Struct({
  participant: Schema.Literal("sender", "recipient"),
});
const factValue = Schema.Struct({ fact });
const value = Schema.Union(fieldValue, factValue, participantValue);
const pair = Schema.Tuple(value, value);
const test = Schema.Union(
  factValue,
  Schema.Struct({ elapsed: factValue }),
  Schema.Struct({ equals: pair }),
  Schema.Struct({ member: pair }),
  Schema.Struct({ subset: pair }),
);

/** What a condition compares: a field, the value of a fact or an agent. */
export type Value = typeof value.Encoded;

/** A condition that contains no other condition. */
export type Test = typeof test.Encoded;

type Compound<T> =
  | T
  | { readonly and: ReadonlyArray<Compound<T>> }
  | { readonly or: ReadonlyArray<Compound<T>> }
  | { readonly not: Compound<T> };

/** What must hold for a message to be allowed. */
export type Condition = Compound<Test>;

const condition: Schema.Schema<
  Compound<typeof test.Type>,
  Condition
> = Schema.Union(
  test,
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
const setFacts = Schema.optional(
  Schema.Record({
    key: fact,
    value: Schema.Union(yes, fieldValue, participantValue),
  }),
);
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
  setFacts,
});
const continuing = Schema.Struct({
  startInstance: absent,
  endInstance: absent,
  clearFacts: Schema.optional(Schema.Array(fact)),
  setFacts,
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
  readonly clearFacts?: readonly string[];
  readonly setFacts?: Readonly<Record<string, FactContent>>;
}

/** What a fact is set to: true, a field of the message or one of its agents. */
export type FactContent =
  | true
  | typeof fieldValue.Encoded
  | typeof participantValue.Encoded;

/** The value of a fact that is set. A flag has the value true. */
interface FactState {
  readonly value: unknown;
  /** Unix milliseconds when the fact was last set. */
  readonly timestamp: number;
}

/** The facts of an instance that are set. */
export type Facts = ReadonlyMap<string, FactState>;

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

/** Whether some message could meet the condition when exactly these facts are set. */
export function canHold(
  required: Condition,
  isSet: (name: string) => boolean,
): boolean {
  return (
    evaluate(required, (leaf) => {
      if (!factsIn(leaf).every(isSet)) {
        return false;
      }
      return "fact" in leaf ? true : undefined;
    }) !== false
  );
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
export function factsIn(leaf: Test): readonly string[] {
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
export function valueOf(item: Value, context: Context): unknown {
  if ("field" in item) {
    return context.fields[item.field];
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
  if ("and" in required) {
    const results = required.and.map((part) => evaluate(part, check));
    if (results.includes(false)) {
      return false;
    }
    return results.includes(undefined) ? undefined : true;
  }
  if ("or" in required) {
    const results = required.or.map((part) => evaluate(part, check));
    if (results.includes(true)) {
      return true;
    }
    return results.includes(undefined) ? undefined : false;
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
