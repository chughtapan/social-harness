/**
 * @file Compiles a norm document: parses it, then checks that the norm is
 * well formed. Also writes the norms skill from the compiled norms.
 *
 * The well-formedness checks work on the parsed norm, not on its text. They
 * guarantee that every fact and field a message type names exists, that every
 * precondition can be evaluated, and that some sequence of messages starts and
 * ends an instance.
 */

import { Either, type JSONSchema, Record as Records } from "effect";
import type {
  Condition,
  Fact,
  FactContent,
  MessageType,
  Norm,
  Test,
} from "./norm.js";
import {
  factsIn,
  type Instance,
  type ParsedMessage,
  sequenceViolations,
  updateInstance,
  valuesIn,
} from "./instance.js";
import { hasDuplicates, parseNorm } from "./parser.js";

const SKILL_NAME = "norms";
const SKILL_DESCRIPTION =
  "Read the server’s norms before sending your first message.";
const SKILL_INTRODUCTION = `---
name: ${SKILL_NAME}
description: ${SKILL_DESCRIPTION}
---

# Norms

For structured messages, specify the norm (\`norm\`) and message type (\`type\`) in the message fields. The message type’s \`fieldsSchema\` is the JSON Schema of the remaining fields. [Norms](https://github.com/chughtapan/social-harness/blob/main/docs/concepts/norms.md) defines \`precondition\` and \`effect\`.
`;

/** A norm with the document it was compiled from. */
export interface CompiledNorm extends Norm {
  readonly document: string;
}

/** Compiles the documents of one server into its norms, in document order. Fails with the error if any is not well formed. */
export function compileNorms(
  documents: readonly string[],
): Either.Either<readonly CompiledNorm[], string> {
  return Either.gen(function* () {
    const norms = yield* Either.all(documents.map(compileNorm));
    if (norms.length === 0) {
      return yield* Either.left("there is no norm document");
    }
    const names = norms.map((norm) => norm.name);
    const repeated = names.find((name, index) => names.indexOf(name) !== index);
    if (repeated !== undefined) {
      return yield* Either.left(`two documents name the norm ${repeated}`);
    }
    return norms;
  });
}

/** The norms skill both adapters publish: each norm as JSON under its name. */
export function normsSkill(norms: readonly Norm[]): NormsSkill {
  const normSections = norms.map(({ name, description, messageTypes }) => {
    const norm = JSON.stringify({ name, description, messageTypes }, null, 2);
    return `## ${name}\n\n\`\`\`json\n${norm}\n\`\`\``;
  });
  const text = [SKILL_INTRODUCTION, ...normSections].join("\n\n");
  return { name: SKILL_NAME, description: SKILL_DESCRIPTION, text };
}

/** A skill as SKILL.md text, with the name and description from its front matter. */
export interface NormsSkill {
  readonly name: string;
  readonly description: string;
  readonly text: string;
}

/** Compiles a document into a norm. Fails with the error if it does not parse or is not well formed. */
function compileNorm(document: string): Either.Either<CompiledNorm, string> {
  return Either.gen(function* () {
    const norm = yield* parseNorm(document);
    const error = normError(norm.messageTypes) ?? sequenceError(norm);
    if (error !== undefined) {
      return yield* Either.left(error);
    }
    return { ...norm, document };
  });
}

/**
 * Returns the first error in the norm, if any. In a well-formed norm each
 * message type is declared once, at least one starts an instance and one ends
 * it, every one is well formed, and all that set a fact give it the same type
 * of value. An error never quotes the document.
 */
function normError(messageTypes: readonly MessageType[]): string | undefined {
  const names = messageTypes.map(({ name }) => name);
  if (hasDuplicates(names)) {
    return "Declare each message type once.";
  }
  if (!messageTypes.some(({ effect }) => effect?.startInstance)) {
    return "Declare at least one message with (start-instance).";
  }
  if (!messageTypes.some(({ effect }) => effect?.endInstance)) {
    return "Declare at least one message with (end-instance).";
  }

  const setFacts = messageTypes.flatMap(setFactTypes);
  const factTypes: FactTypes = new Map(setFacts);
  for (const messageType of messageTypes) {
    const error = messageTypeError(messageType, factTypes);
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
function setFactTypes(messageType: MessageType) {
  const setFacts = Records.toEntries(messageType.effect?.setFacts ?? {});
  return setFacts.map(([fact, content]) => {
    const type = valueType(messageType, content);
    return [fact, type] as const;
  });
}

/** The type of the value a fact is set to. A flag is a boolean, and an agent is named by its role. */
function valueType(
  { fieldsSchema }: MessageType,
  content: FactContent,
): string | undefined {
  if (content === true) {
    return "boolean";
  }
  if ("participant" in content) {
    return "string";
  }
  const { properties } = fieldsSchema;
  if (!Object.hasOwn(properties, content.field)) {
    return undefined;
  }
  const schema = properties[content.field];
  return schema && typeOf(schema);
}

/** A schema’s type. A list’s type includes the type of its items. */
function typeOf(schema: JSONSchema.JsonSchema7): string | undefined {
  if (!("type" in schema)) {
    return undefined;
  }
  if (schema.type !== "array") {
    return schema.type;
  }
  const { items } = schema;
  if (items === undefined || items === false || Array.isArray(items)) {
    return undefined;
  }
  return `list of ${typeOf(items)}`;
}

/**
 * Returns the first error in a message type, if any. `factTypes` holds
 * the type of every fact that some message type in the norm sets.
 *
 * The precondition and effect name only facts in `factTypes` and required
 * fields, and each test compares values of suitable types.
 */
function messageTypeError(
  messageType: MessageType,
  factTypes: FactTypes,
): string | undefined {
  const namedFacts = factsNeeded(messageType);
  if (!namedFacts.every((fact) => factTypes.has(fact))) {
    return "Use only facts that a message sets.";
  }

  const tests = testsIn(messageType.precondition);
  const contents = Object.values(messageType.effect?.setFacts ?? {});
  const setValues = contents.filter((content) => content !== true);
  const values = [...tests.flatMap(valuesIn), ...setValues];
  const fieldValues = values.filter((value) => "field" in value);
  const { required } = messageType.fieldsSchema;
  if (!fieldValues.every((value) => required.includes(value.field))) {
    return "A precondition or effect names only required fields of its message.";
  }
  if (!tests.every((test) => isWellTyped(test, messageType, factTypes))) {
    return "equals compares two values of one type, member a value with a list of items of its type, subset two lists with items of one type, and elapsed takes a fact that holds a number.";
  }
  return undefined;
}

/** The facts that an earlier message must set: those the precondition reads and the effect clears. */
function factsNeeded({ precondition, effect }: MessageType): readonly Fact[] {
  const factsRead = testsIn(precondition).flatMap(factsIn);
  const factsCleared = effect?.clearFacts ?? [];
  return [...factsRead, ...factsCleared];
}

/** Every test in a condition, at any depth. No condition has none. */
function testsIn(condition?: Condition): readonly Test[] {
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

/** Whether a test’s values have the types its operator needs. */
function isWellTyped(
  test: Test,
  messageType: MessageType,
  factTypes: FactTypes,
): boolean {
  if ("fact" in test) {
    return true;
  }
  const [left, right] = valuesIn(test).map((value) =>
    "fact" in value ? factTypes.get(value.fact) : valueType(messageType, value),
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
 * message that names the fact.
 */
function sequenceError(norm: Norm): string | undefined {
  const namedFacts = norm.messageTypes.flatMap(factsNeeded);
  const unreached = new Set(namedFacts);
  // The search removes facts from `unreached`, and tells instances apart by them all.
  const distinguishingFacts = [...unreached];
  const limitedTypes = norm.messageTypes.filter(
    ({ maxPerInstance }) => maxPerInstance !== undefined,
  );
  // For each set of facts, how many messages of each limited type the sequences that reached it used.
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
      // A fact that is not set differs from a set fact whose field value is unknown.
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
 * The instance after each message the norm permits next from either agent,
 * or nothing for a message that ends the instance. Field values and time are
 * unknown, so a test that needs them can go either way.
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
