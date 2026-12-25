/** @file Whether an instance of a norm permits a message, and the instance after it. */

import { Either, Record as Records } from "effect";
import { isDeepStrictEqual } from "node:util";
import type {
  Condition,
  Fact,
  Facts,
  FactState,
  MessageType,
  MessageTypeName,
  Norm,
  NormName,
  Test,
  Value,
} from "./norm.js";
import { fieldErrors } from "./fields.js";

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
 * A message’s header and content.
 *
 * @category Instances
 */
export interface ParsedMessage {
  readonly header: MessageHeader;
  /** The message’s fields other than `norm` and `type`. */
  readonly content: Readonly<Record<string, unknown>>;
}

/**
 * Parses a message. Fails with feedback if its norm or message type is not
 * published.
 *
 * @category Instances
 */
export function parseMessage(
  norms: readonly Norm[],
  message: {
    readonly sender: unknown;
    readonly fields: Readonly<Record<string, unknown>>;
  },
): Either.Either<ParsedMessage, string> {
  const { norm: normName, type, ...content } = message.fields;
  const norm = norms.find(({ name }) => name === normName);
  if (norm === undefined) {
    return Either.left("Use a published norm.");
  }
  const messageType = norm.messageTypes.find(({ name }) => name === type);
  if (messageType === undefined) {
    return Either.left(`Use a published message type for ${norm.name}.`);
  }
  const sender = message.sender === "server" ? "server" : "client";
  const header: MessageHeader = { norm, messageType, sender };
  return Either.right({ header, content });
}

/**
 * One execution of a norm that has started and not ended.
 *
 * @category Instances
 */
export interface Instance {
  readonly norm: Norm;
  readonly facts: Facts;
  /** How many messages of each type the instance has accepted. */
  readonly messageCounts: ReadonlyMap<MessageTypeName, number>;
}

/**
 * Checks a message against the active instance of its norm, if there is one.
 * The timestamp is when the message is checked, in Unix milliseconds.
 * A starting message requires that there is none.
 * Returns feedback explaining what the norm requires, or nothing if it permits the message.
 *
 * @category Instances
 */
export function checkNorm(
  message: ParsedMessage,
  timestamp: number,
  instance?: Instance,
): readonly string[] {
  const { norm, messageType } = message.header;
  const feedback = fieldErrors(messageType.fieldsSchema, message.content);
  if (feedback.length > 0) {
    return feedback;
  }
  const context = contextOf(message, timestamp, instance);
  return sequenceErrors(norm.name, messageType, context);
}

/**
 * Starts, updates or ends the instance with an allowed message.
 * The timestamp is when the message was checked, in Unix milliseconds.
 * Returns the active instance, or nothing if the message ended it.
 *
 * @category Instances
 */
export function updateInstance(
  message: ParsedMessage,
  timestamp: number,
  instance?: Instance,
): Instance | undefined {
  const { norm, messageType } = message.header;
  const context = contextOf(message, timestamp, instance);
  const next = nextState(messageType, context);
  return next && { norm, ...next };
}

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

/** The message beside the instance it is checked against. */
function contextOf(
  { header, content }: ParsedMessage,
  timestamp: number,
  instance?: Instance,
): Context {
  return { sender: header.sender, content, timestamp, instance };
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
