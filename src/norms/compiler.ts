/**
 * @file Compiles a norm document: parses it, then checks that the norm is
 * well formed.
 *
 * The well-formedness rules work on the parsed norm, not on its text. They
 * guarantee that every fact and field a message type names exists, that every
 * precondition can be evaluated, and that some sequence of messages starts and
 * ends an instance.
 *
 * Start at {@link compileNorms}.
 */

import { Either, Record as Records } from "effect";
import type { Field, Shape } from "./fields.js";
import {
  hasDuplicates,
  type MessageDeclaration,
  type ParsedNorm,
  readNorm,
} from "./lisp.js";
import {
  canHold,
  type Condition,
  type Context,
  type Fact,
  type FactContent,
  type Facts,
  factsIn,
  type MessageType,
  type MessageTypeName,
  nextFacts,
  type NormName,
  type Test,
  type Value,
  valuesIn,
} from "./message-type.js";

/** The server’s published norms and their text rules. */
export interface Norms {
  readonly published: ReadonlyArray<Norm & { readonly document: string }>;
  readonly hasTextRules: boolean;
  /** The text rules of a message’s fields, without those of the optional fields it omits. */
  readonly textRulesFor: (
    fields: Readonly<Record<string, unknown>>,
  ) => readonly TextRule[];
}

/**
 * A norm describes how agents exchange messages.
 *
 * @category Norm definition
 */
export interface Norm {
  readonly name: NormName;
  readonly description: string;
  readonly messageTypes: Readonly<Record<MessageTypeName, MessageType>>;
}

/** What one field may contain, from its description. The decision provider judges it. */
export interface TextRule {
  readonly field: string;
  readonly id: string;
  readonly text: string;
}

/** Compiles the documents of one server, and fails with the reason if any is not well formed. */
export function compileNorms(
  documents: readonly string[],
): Either.Either<Norms, string> {
  return Either.gen(function* () {
    const norms = yield* Either.all(documents.map(compileNorm));
    if (norms.length === 0) {
      return yield* Either.left("there is no norm document");
    }
    const names = norms.map((norm) => norm.name);
    if (hasDuplicates(names)) {
      return yield* Either.left("two documents name the same norm");
    }
    return publishNorms(norms);
  });
}

/** Separates each message type from the text rules of its fields. */
function publishNorms(norms: readonly ParsedNorm[]): Norms {
  const textRules = new Map<string, readonly TextRule[]>();
  const published = norms.map(({ messages, ...norm }) => {
    const messageTypes: Record<MessageTypeName, MessageType> = {};
    for (const { name, fields, ...messageType } of messages) {
      const id = `${norm.name}.${name}`;
      const typeRules = textRulesOf(id, fields);
      if (typeRules.length > 0) {
        textRules.set(id, typeRules);
      }
      messageTypes[name] = messageType;
    }
    return { ...norm, messageTypes };
  });
  return {
    published,
    hasTextRules: textRules.size > 0,
    textRulesFor: (fields) => textRulesFor(textRules, fields),
  };
}

/** The decision provider judges each described string, list or record of the message type. */
function textRulesOf(
  messageType: string,
  fields: readonly Field[],
): readonly TextRule[] {
  const rules: TextRule[] = [];
  for (const { name, type, description } of fields) {
    if (description === undefined || !JUDGED.includes(type)) {
      continue;
    }
    const subject = type === "list" ? `each item of ${name}` : name;
    rules.push({
      field: name,
      id: `${messageType}.${name}`,
      text: `${subject} must contain only what its description says: ${description}`,
    });
  }
  return rules;
}

/** The field types whose text the decision provider can judge. */
const JUDGED: readonly string[] = ["string", "list", "record"];

function textRulesFor(
  textRules: TextRulesByMessageType,
  fields: Readonly<Record<string, unknown>>,
): readonly TextRule[] {
  const id = `${String(fields.norm)}.${String(fields.type)}`;
  const typeRules = textRules.get(id) ?? [];
  return typeRules.filter((rule) => Object.hasOwn(fields, rule.field));
}

/** The text rules of each message type that has any, by the type's norm and name. */
type TextRulesByMessageType = ReadonlyMap<string, readonly TextRule[]>;

/** Compiles a document into a norm. Fails with the reason if it does not parse or is not well formed. */
function compileNorm(document: string): Either.Either<ParsedNorm, string> {
  return Either.gen(function* () {
    const norm = yield* readNorm(document);
    const error = normError(norm) ?? sequenceError(norm.messages);
    if (error !== undefined) {
      return yield* Either.left(error);
    }
    return norm;
  });
}

/**
 * Returns the first rule the norm breaks, if any. The rules: each message
 * type is declared once, at least one starts an instance and one ends it,
 * every one is well formed, and all that set a fact give it the same type of
 * value. The text of a rule never quotes the document.
 */
function normError({ messages }: ParsedNorm): string | undefined {
  const names = messages.map((message) => message.name);
  if (hasDuplicates(names)) {
    return "Declare each message type once.";
  }
  if (!messages.some((message) => message.effect?.startInstance)) {
    return "Declare at least one message with (start-instance).";
  }
  if (!messages.some((message) => message.effect?.endInstance)) {
    return "Declare at least one message with (end-instance).";
  }

  const setFacts = messages.flatMap(setFactTypes);
  const factTypes: FactTypes = new Map(setFacts);
  for (const message of messages) {
    const error = messageError(message, factTypes);
    if (error !== undefined) {
      return error;
    }
  }
  if (setFacts.some(([fact, type]) => factTypes.get(fact) !== type)) {
    return "Every message that sets a fact gives it the same type of value.";
  }
  return undefined;
}

/** The type of each fact's value, such as `integer` or `list of string`. */
type FactTypes = ReadonlyMap<Fact, string | undefined>;

/** Each fact a message type sets, with the type of the value it gives. */
function setFactTypes(message: MessageDeclaration) {
  const setFacts = Records.toEntries(message.effect?.setFacts ?? {});
  return setFacts.map(([fact, content]) => {
    const type = contentType(message, content);
    return [fact, type] as const;
  });
}

/** The type of the value a fact is set to. A flag is a boolean, and an agent is named by its role. */
function contentType(
  message: MessageDeclaration,
  content: FactContent,
): string | undefined {
  if (content === true) {
    return "boolean";
  }
  if ("participant" in content) {
    return "string";
  }
  const field = fieldOf(message, content.field);
  if (field === undefined) {
    return undefined;
  }
  return typeName(field);
}

/** Finds a message type's field by name, or returns undefined. */
function fieldOf(message: MessageDeclaration, name: string) {
  return message.fields.find((field) => field.name === name);
}

/** A shape’s type. A list’s type includes the type of its items, which are strings when it declares no item. */
function typeName(shape: Shape): string {
  if (shape.type !== "list") {
    return shape.type;
  }
  const itemType = shape.item === undefined ? "string" : typeName(shape.item);
  return `list of ${itemType}`;
}

/**
 * Returns the first rule a message type breaks, if any. `factTypes` holds
 * the type of every fact that some message type in the norm sets.
 *
 * The main rules: field names are unique, and the limit is a positive integer.
 * The precondition and effect name only facts in `factTypes` and required
 * fields, and each test compares values of suitable types.
 */
function messageError(
  message: MessageDeclaration,
  factTypes: FactTypes,
): string | undefined {
  const { fields, maxPerInstance, effect } = message;
  const fieldNames = fields.map((field) => field.name);
  if (fieldNames.some((name) => RESERVED.includes(name))) {
    return "A top-level field cannot be named type, sender or recipient.";
  }
  if (hasDuplicates(fieldNames)) {
    return "Field names must be unique within a message.";
  }
  if (maxPerInstance !== undefined && !isPositiveInteger(maxPerInstance)) {
    return ":max-per-instance takes a positive integer.";
  }

  const namedFacts = factsNeeded(message);
  if (!namedFacts.every((fact) => factTypes.has(fact))) {
    return "Use only facts that a message sets.";
  }

  const tests = preconditionTests(message);
  const contents = Object.values(effect?.setFacts ?? {});
  const setValues = contents.filter((content) => content !== true);
  const values: readonly Value[] = [...tests.flatMap(valuesIn), ...setValues];
  const fieldValues = values.filter((value) => "field" in value);
  const namedFields = fieldValues.map((value) => fieldOf(message, value.field));
  if (!namedFields.every((field) => field?.optional === false)) {
    return "A precondition or effect names only required fields of its message.";
  }
  if (!tests.every((test) => isWellTyped(test, message, factTypes))) {
    return "equals compares two values of one type, member a value with a list of items of its type, subset two lists with items of one type, and elapsed takes a fact that holds a number.";
  }
  return undefined;
}

/** A message carries its type beside its fields, and `?sender` and `?recipient` name its agents. A field inside a record may use these names. The parser refuses `norm` for any field. */
const RESERVED = ["type", "sender", "recipient"];

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** The facts that an earlier message must set: those the precondition reads and the effect clears. */
function factsNeeded(message: MessageDeclaration): readonly Fact[] {
  const factsRead = preconditionTests(message).flatMap(factsIn);
  const factsCleared = message.effect?.clearFacts ?? [];
  return [...factsRead, ...factsCleared];
}

function preconditionTests({ precondition }: MessageDeclaration) {
  return precondition === undefined ? [] : testsIn(precondition);
}

/** Every test in a condition, at any depth. */
function testsIn(required: Condition): readonly Test[] {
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

/** Whether a test’s values have the types its operator needs. */
function isWellTyped(
  test: Test,
  message: MessageDeclaration,
  factTypes: FactTypes,
): boolean {
  if ("fact" in test) {
    return true;
  }
  const [left, right] = valuesIn(test).map((value) =>
    "fact" in value ? factTypes.get(value.fact) : contentType(message, value),
  );
  if ("elapsed" in test) {
    return left === "integer" || left === "number";
  }
  if ("member" in test) {
    return right === `list of ${left}`;
  }
  if ("equals" in test) {
    return left === right;
  }
  const isList = left?.startsWith("list of ") ?? false;
  return isList && left === right;
}

/**
 * Searches the sequences of messages the norm permits. Fails unless one of
 * them starts and ends an instance, and every fact that a precondition reads
 * or an effect clears is set in some sequence, which need not reach the
 * message that names the fact. Field values and time are unknown, so a test
 * that needs them can go either way.
 */
function sequenceError(
  messages: readonly MessageDeclaration[],
): string | undefined {
  const namedFacts = messages.flatMap(factsNeeded);
  const unreached = new Set(namedFacts);
  // The search removes facts from `unreached`, and tells paths apart by them all.
  const distinguishingFacts = [...unreached];
  const steps = messages.flatMap(stepsOf);
  const visited = new Map<string, readonly MessageCounts[]>();
  let complete = false;

  const pending: Path[] = [{ counts: new Map() }];
  let path = pending.pop();
  while (path !== undefined) {
    for (const step of steps) {
      const next = takeStep(path, step);
      if (next === "end") {
        complete = true;
      } else if (
        next !== undefined &&
        recordPath(visited, distinguishingFacts, next)
      ) {
        markReachable(unreached, next.facts);
        pending.push(next);
      }
      if (complete && unreached.size === 0) {
        return undefined;
      }
    }
    path = pending.pop();
  }

  if (unreached.size > 0) {
    const names = [...unreached].join(", ");
    return `No earlier message can set ${names}.`;
  }
  return "A norm needs a sequence that starts and ends an instance.";
}

/** What a sequence of messages leads to: the facts that are set, none before it starts an instance, and how many messages of each limited type it used. */
interface Path {
  readonly facts?: Facts;
  readonly counts: MessageCounts;
}

/** How many messages of each limited type a sequence used. */
type MessageCounts = ReadonlyMap<MessageTypeName, number>;

function stepsOf(message: MessageDeclaration): readonly Step[] {
  const senders =
    message.sender === "either"
      ? (["client", "server"] as const)
      : [message.sender];
  return senders.map((sender) => ({ ...message, sender }));
}

/** One message that a sequence can take next: its type, and the agent that sends it. */
type Step = MessageDeclaration & { readonly sender: Context["sender"] };

/** The path after one more message, `end` if the message ends the instance, or nothing if the norm does not permit the message. */
function takeStep(
  { facts, counts }: Path,
  step: Step,
): ActivePath | "end" | undefined {
  const { name, sender, effect, precondition, maxPerInstance } = step;
  const starts = effect?.startInstance === true;
  const hasInstance = facts !== undefined;
  if (starts === hasInstance) {
    return undefined;
  }
  const count = counts.get(name) ?? 0;
  if (maxPerInstance !== undefined && count >= maxPerInstance) {
    return undefined;
  }
  // No field values or time have been supplied at startup.
  const context: Context = {
    sender,
    facts: facts ?? new Map(),
    fields: {},
    timestamp: 0,
  };
  if (precondition !== undefined && !canHold(precondition, context)) {
    return undefined;
  }
  if (effect?.endInstance) {
    return "end";
  }

  const factsAfter = nextFacts(context, effect);
  if (maxPerInstance === undefined) {
    return { facts: factsAfter, counts };
  }
  const countsAfter = new Map(counts);
  countsAfter.set(name, count + 1);
  return { facts: factsAfter, counts: countsAfter };
}

/** A path that has started an instance. */
interface ActivePath extends Path {
  readonly facts: Facts;
}

/** Records a path, unless an earlier one reached the same facts with as many or more messages left of each limited type. Such a path can do everything this one can. Returns whether the path was recorded. */
function recordPath(
  visited: Map<string, readonly MessageCounts[]>,
  distinguishingFacts: readonly Fact[],
  { facts, counts }: ActivePath,
): boolean {
  // A fact that is not set differs from a set fact whose field value is unknown.
  const values = distinguishingFacts.map((name) => {
    const fact = facts.get(name);
    return fact && [fact.value];
  });
  const key = JSON.stringify(values);
  const earlierCounts = visited.get(key) ?? [];
  if (earlierCounts.some((earlier) => usesNoMore(earlier, counts))) {
    return false;
  }
  const stillUseful = earlierCounts.filter(
    (earlier) => !usesNoMore(counts, earlier),
  );
  visited.set(key, [...stillUseful, counts]);
  return true;
}

function usesNoMore(left: MessageCounts, right: MessageCounts): boolean {
  for (const [name, used] of left) {
    if (used > (right.get(name) ?? 0)) {
      return false;
    }
  }
  return true;
}

function markReachable(unreached: Set<Fact>, facts: Facts) {
  for (const name of facts.keys()) {
    unreached.delete(name);
  }
}
