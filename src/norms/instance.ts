/**
 * @file Checks message sequences both when loading a norm and when agents
 * exchange messages.
 */

import { Either, Record as Records } from "effect";
import { isDeepStrictEqual } from "node:util";
import type {
  Condition,
  Fact,
  Facts,
  MessageType,
  MessageTypeName,
  Norm,
  Test,
  Value,
} from "./norm.js";

/**
 * A message’s norm, message type and sender.
 *
 * @category Instances
 */
interface MessageHeader {
  readonly norm: Norm;
  readonly messageType: MessageType;
  readonly sender: "client" | "server";
}

/**
 * The message identifies a known type but still requires field and sequence
 * checks.
 *
 * @category Instances
 */
export interface ParsedMessage {
  readonly header: MessageHeader;
  /** The message’s fields other than `norm` and `type`. */
  readonly content: Readonly<Record<string, unknown>>;
  /** When the message arrived, in Unix milliseconds. */
  readonly timestamp: number;
}

/**
 * Resolves the norm and message type or returns feedback if the server lacks
 * either one.
 *
 * @category Instances
 */
export function parseMessage(
  norms: readonly Norm[],
  event: {
    readonly message: {
      readonly sender: unknown;
      readonly fields: Readonly<Record<string, unknown>>;
    };
    readonly timestamp: number;
  },
): Either.Either<ParsedMessage, string> {
  const { message, timestamp } = event;
  const { norm: normName, type, ...content } = message.fields;
  const norm = norms.find(({ name }) => name === normName);
  if (norm === undefined) {
    return Either.left("Use one of the server's norms.");
  }
  const messageType = norm.messageTypes.find(({ name }) => name === type);
  if (messageType === undefined) {
    return Either.left(`Use one of the message types of ${norm.name}.`);
  }
  const sender = message.sender === "server" ? "server" : "client";
  const header: MessageHeader = { norm, messageType, sender };
  return Either.right({ header, content, timestamp });
}

/** The message type with this norm and name, if there is one. */
export function findMessageType(
  norms: readonly Norm[],
  { norm, type }: { readonly norm: unknown; readonly type: unknown },
) {
  const named = norms.find(({ name }) => name === norm);
  return named?.messageTypes.find(({ name }) => name === type);
}

/**
 * A conversation can have one active instance per norm.
 *
 * @category Instances
 */
export interface Instance {
  readonly norm: Norm;
  readonly facts: Facts;
  /** Counts delivered messages by type. A missing entry counts as zero. */
  readonly messageCounts: ReadonlyMap<MessageTypeName, number>;
}

/**
 * Starts, updates or ends the instance with an allowed message.
 * Returns the active instance, or nothing if the message ended it.
 *
 * @category Instances
 */
export function updateInstance(
  message: ParsedMessage,
  instance?: Instance,
): Instance | undefined {
  const { norm, messageType } = message.header;
  const { name, effect } = messageType;
  if (effect?.endInstance) {
    return undefined;
  }
  const { timestamp } = message;
  const facts = new Map(instance?.facts);
  for (const fact of effect?.clearFacts ?? []) {
    facts.delete(fact);
  }
  for (const [fact, source] of Records.toEntries(effect?.setFacts ?? {})) {
    const value = source === true ? true : valueOf(source, message, facts);
    facts.set(fact, { value, timestamp });
  }
  const messageCounts = new Map(instance?.messageCounts);
  const earlierCount = messageCounts.get(name) ?? 0;
  messageCounts.set(name, earlierCount + 1);
  return { norm, facts, messageCounts };
}

/**
 * Checks the sender, instance, limit and precondition in order. Returns
 * feedback for the first failing check or an empty list on success. Use
 * `fieldViolations` to check the content.
 */
export function sequenceViolations(
  message: ParsedMessage,
  instance?: Instance,
): readonly string[] {
  const { norm, messageType, sender } = message.header;
  const { name, effect, maxPerInstance, precondition } = messageType;
  if (messageType.sender !== "either" && messageType.sender !== sender) {
    return [`The ${sender} may not send this message type.`];
  }
  const starts = effect?.startInstance === true;
  if (instance === undefined) {
    return starts ? [] : [`Start a ${norm.name} instance first.`];
  }
  if (starts) {
    return [`The conversation already has an active ${norm.name} instance.`];
  }
  const count = instance.messageCounts.get(name) ?? 0;
  if (maxPerInstance !== undefined && count >= maxPerInstance) {
    return [
      `This instance allows at most ${maxPerInstance} messages of this type.`,
    ];
  }
  if (precondition === undefined) {
    return [];
  }
  return preconditionViolations(precondition, message, instance.facts);
}

/**
 * Some sequence must start and end an instance. Each fact a message reads or
 * clears must be reachable in some sequence, which need never reach the
 * message itself.
 */
export function sequenceError(norm: Norm): string | undefined {
  const namedFacts = norm.messageTypes.flatMap(factsNeeded);
  const unreached = new Set(namedFacts);
  // Keep every fact the norm reads or clears in the key as `unreached` shrinks.
  const distinguishingFacts = [...unreached];
  const limitedTypes = norm.messageTypes.filter(
    ({ maxPerInstance }) => maxPerInstance !== undefined,
  );
  const visited = new Map<string, ReadonlyArray<readonly number[]>>();
  let ends = false;

  const pending: Array<Instance | undefined> = [undefined];
  while (pending.length > 0 && !(ends && unreached.size === 0)) {
    const instance = pending.pop();
    for (const next of nextInstances(norm, instance)) {
      if (next === undefined) {
        ends = true;
        continue;
      }
      // JSON encodes an unset fact as null and an unknown value as [null].
      const values = distinguishingFacts.map((fact) => {
        const state = next.facts.get(fact);
        return state && [state.value];
      });
      const key = JSON.stringify(values);
      const counts = limitedTypes.map(
        ({ name }) => next.messageCounts.get(name) ?? 0,
      );
      const earlierCounts = visited.get(key) ?? [];
      // An earlier sequence that used no more of each limited type can do everything this one can.
      const isCovered = earlierCounts.some((earlier) =>
        earlier.every((used, index) => used <= (counts[index] ?? 0)),
      );
      if (isCovered) {
        continue;
      }
      visited.set(key, [...earlierCounts, counts]);
      for (const fact of next.facts.keys()) {
        unreached.delete(fact);
      }
      pending.push(next);
    }
  }

  if (unreached.size > 0) {
    const names = [...unreached].join(", ");
    return `No earlier message can set ${names}.`;
  }
  if (!ends) {
    return "A norm needs a sequence that starts and ends an instance.";
  }
  return undefined;
}

/**
 * The search has no field values or elapsed times. It keeps a possible next
 * message unless a check rules it out.
 */
function nextInstances(
  norm: Norm,
  instance?: Instance,
): ReadonlyArray<Instance | undefined> {
  const senders = ["client", "server"] as const;
  const messages = norm.messageTypes.flatMap((messageType) =>
    senders.map(
      (sender): ParsedMessage => ({
        header: { norm, messageType, sender },
        content: {},
        timestamp: 0,
      }),
    ),
  );
  const permitted = messages.filter(
    (message) => sequenceViolations(message, instance).length === 0,
  );
  return permitted.map((message) => updateInstance(message, instance));
}

/**
 * Lists facts that a sequence must be able to establish, including facts the
 * message only clears.
 */
export function factsNeeded({
  precondition,
  effect,
}: MessageType): readonly Fact[] {
  const factsRead = testsIn(precondition).flatMap(factsIn);
  const factsCleared = effect?.clearFacts ?? [];
  return [...factsRead, ...factsCleared];
}

/** Includes tests under `not` and in every branch of `and` and `or`. */
export function testsIn(condition?: Condition): readonly Test[] {
  if (condition === undefined) {
    return [];
  }
  if ("and" in condition) {
    return condition.and.flatMap(testsIn);
  }
  if ("or" in condition) {
    return condition.or.flatMap(testsIn);
  }
  if ("not" in condition) {
    return testsIn(condition.not);
  }
  return [condition];
}

function factsIn(test: Test): readonly Fact[] {
  const facts = valuesIn(test).filter((item) => "fact" in item);
  return facts.map((item) => item.fact);
}

/**
 * Lists operands in order, including the fact that supplies the duration for
 * `elapsed`.
 */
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

function preconditionViolations(
  condition: Condition,
  message: ParsedMessage,
  facts: Facts,
): readonly string[] {
  const parts = "and" in condition ? condition.and : [condition];
  const violatedParts = parts.filter(
    (part) => evaluateCondition(part, message, facts) === false,
  );
  return violatedParts.map(
    (part) => `This message requires that ${describeCondition(part)}.`,
  );
}

/**
 * An unknown result stays unknown under `not`. A false operand decides `and`,
 * and a true operand decides `or`.
 */
function evaluateCondition(
  condition: Condition,
  message: ParsedMessage,
  facts: Facts,
): boolean | undefined {
  if ("and" in condition) {
    return evaluateParts(condition.and, false, message, facts);
  }
  if ("or" in condition) {
    return evaluateParts(condition.or, true, message, facts);
  }
  if ("not" in condition) {
    const result = evaluateCondition(condition.not, message, facts);
    return result === undefined ? undefined : !result;
  }
  return testHolds(condition, message, facts);
}

function evaluateParts(
  parts: readonly Condition[],
  decisive: boolean,
  message: ParsedMessage,
  facts: Facts,
): boolean | undefined {
  let result: boolean | undefined = !decisive;
  for (const part of parts) {
    const partResult = evaluateCondition(part, message, facts);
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
 * An unset fact makes the test false. During sequence search a set fact can
 * have an unknown value. Equality and subset tests still hold when both
 * operands refer to the same field or set fact.
 */
function testHolds(
  test: Test,
  message: ParsedMessage,
  facts: Facts,
): boolean | undefined {
  const states = factsIn(test).map((fact) => facts.get(fact));
  if (states.includes(undefined)) {
    return false;
  }
  if ("fact" in test) {
    return true;
  }
  if ("elapsed" in test) {
    return hasElapsed(test.elapsed.fact, message, facts);
  }
  if ("equals" in test && isDeepStrictEqual(...test.equals)) {
    return true;
  }
  if ("subset" in test && isDeepStrictEqual(...test.subset)) {
    return true;
  }
  const [left, right] = valuesIn(test).map((item) =>
    valueOf(item, message, facts),
  );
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

function hasElapsed(
  fact: Fact,
  message: ParsedMessage,
  facts: Facts,
): boolean | undefined {
  const state = facts.get(fact);
  if (state?.value === undefined) {
    return undefined;
  }
  const { value, timestamp } = state;
  return (
    typeof value === "number" && message.timestamp >= timestamp + value * 1000
  );
}

function valueOf(item: Value, message: ParsedMessage, facts: Facts): unknown {
  if ("field" in item) {
    return Object.hasOwn(message.content, item.field)
      ? message.content[item.field]
      : undefined;
  }
  if ("fact" in item) {
    return facts.get(item.fact)?.value;
  }
  const { sender } = message.header;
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
