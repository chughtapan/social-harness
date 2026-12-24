/**
 * @file Compiles a norm document: parses it, then checks that the norm is
 * well formed.
 *
 * The well-formedness rules work on the parsed norm, not on its text. They
 * guarantee that every fact and field a message type names exists, that every
 * precondition can be evaluated, and that some sequence of messages starts and
 * ends an instance.
 */

import { Array, Either, Option, Record as Records } from "effect";
import type { Field, Shape } from "./fields.js";
import { type MessageDeclaration, type ParsedNorm, readNorm } from "./lisp.js";
import {
  canHold,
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
  testsIn,
  type Value,
  valuesIn,
} from "./message-type.js";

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

/** The server’s published norms and their text rules. */
export interface Norms {
  readonly published: ReadonlyArray<Norm & { readonly document: string }>;
  readonly hasTextRules: boolean;
  /** The text rules of a message’s fields, without those of the optional fields it omits. */
  readonly textRulesFor: (
    fields: Readonly<Record<string, unknown>>,
  ) => readonly TextRule[];
}

/** What one field may contain, from its description. The decision provider judges it. */
export interface TextRule {
  readonly field: string;
  readonly id: string;
  readonly text: string;
}

/** One rule a norm must follow: whether the norm breaks it, and the rule's text. The text never quotes the document. */
type Requirement = readonly [broken: boolean, rule: string];

/** A message carries its type beside its fields, and `?sender` and `?recipient` name its agents. A field inside a record may use these names. The parser refuses `norm` for any field. */
const RESERVED = ["type", "sender", "recipient"];

/** Compiles the documents of one server, and fails with the reason if any is not well formed. */
export function compileNorms(
  documents: readonly string[],
): Either.Either<Norms, string> {
  return Either.all(documents.map(compileNorm)).pipe(
    Either.filterOrLeft(
      (norms) => norms.length > 0,
      () => "there is no norm document",
    ),
    Either.filterOrLeft(
      (norms) => new Set(norms.map((norm) => norm.name)).size === norms.length,
      () => "two documents name the same norm",
    ),
    Either.map(publish),
  );
}

/** Separates each message type from the text rules of its fields. */
function publish(norms: readonly ParsedNorm[]): Norms {
  const rules = new Map<string, readonly TextRule[]>();
  const published = norms.map(({ messages, ...norm }) => {
    const messageTypes = messages.map(({ name, fields, ...definition }) => {
      const id = `${norm.name}.${name}`;
      const judged = textRulesOf(id, fields);
      if (judged.length > 0) {
        rules.set(id, judged);
      }
      return [name, definition] as const;
    });
    return { ...norm, messageTypes: Object.fromEntries(messageTypes) };
  });
  return {
    published,
    hasTextRules: rules.size > 0,
    textRulesFor: (fields) => {
      const id = `${String(fields.norm)}.${String(fields.type)}`;
      return (rules.get(id) ?? []).filter(({ field }) =>
        Object.hasOwn(fields, field),
      );
    },
  };
}

/** The field types whose text the decision provider can judge. */
const JUDGED: readonly string[] = ["string", "list", "record"];

/** The decision provider judges each described string, list or record of the message type. */
function textRulesOf(
  messageType: string,
  fields: readonly Field[],
): readonly TextRule[] {
  return fields.flatMap(({ name, type, description }) => {
    if (description === undefined || !JUDGED.includes(type)) {
      return [];
    }
    const subject = type === "list" ? `each item of ${name}` : name;
    return [
      {
        field: name,
        id: `${messageType}.${name}`,
        text: `${subject} must contain only what its description says: ${description}`,
      },
    ];
  });
}

/** Compiles a document into a norm. Fails with the reason if it does not parse or is not well formed. */
function compileNorm(document: string): Either.Either<ParsedNorm, string> {
  return Either.flatMap(readNorm(document), (norm) =>
    Option.match(
      Option.orElse(normError(norm), () => sequenceError(norm.messages)),
      {
        onNone: () => Either.right(norm),
        onSome: (rule) => Either.left(rule),
      },
    ),
  );
}

/**
 * Returns the first rule the norm breaks, if any. The rules: each message
 * type is declared once, at least one starts an instance and one ends it,
 * every one is well formed, and all that set a fact give it the same type of
 * value.
 */
function normError(norm: ParsedNorm): Option.Option<string> {
  const names = norm.messages.map((message) => message.name);
  const contents = norm.messages.flatMap((message) =>
    Records.toEntries(message.effect?.setFacts ?? {}).map(
      ([fact, content]) => [fact, contentType(message, content)] as const,
    ),
  );
  const facts = new Map(contents);
  return Option.orElse(
    firstError([
      [new Set(names).size !== names.length, "Declare each message type once."],
      [
        !norm.messages.some((message) => message.effect?.startInstance),
        "Declare at least one message with (start-instance).",
      ],
      [
        !norm.messages.some((message) => message.effect?.endInstance),
        "Declare at least one message with (end-instance).",
      ],
    ]),
    () =>
      Option.orElse(
        Option.firstSomeOf(
          norm.messages.map((message) => messageError(message, facts)),
        ),
        () =>
          firstError([
            [
              contents.some(([fact, type]) => facts.get(fact) !== type),
              "Every message that sets a fact gives it the same type of value.",
            ],
          ]),
      ),
  );
}

/**
 * Returns the first rule a message type breaks, if any. `facts` holds the
 * type of every fact that some message type in the norm sets.
 *
 * The main rules: field names are unique, bounds are in order, and the limit
 * is a positive integer. The precondition and effect name only facts in
 * `facts` and required fields, and each test compares values of suitable types.
 */
function messageError(
  message: MessageDeclaration,
  facts: ReadonlyMap<Fact, string | undefined>,
): Option.Option<string> {
  const fieldNames = message.fields.map((field) => field.name);
  const { maxPerInstance, precondition, effect } = message;
  const { clearFacts = [], setFacts = {} } = effect ?? {};
  const tests = precondition === undefined ? [] : testsIn(precondition);
  const contents = Object.values(setFacts).filter(
    (content) => content !== true,
  );
  const values: readonly Value[] = [...tests.flatMap(valuesIn), ...contents];
  return firstError([
    [
      fieldNames.some((name) => RESERVED.includes(name)),
      "A top-level field cannot be named type, sender or recipient.",
    ],
    [
      new Set(fieldNames).size !== fieldNames.length,
      "Field names must be unique within a message.",
    ],
    [
      !message.fields.every(isWellShaped),
      "Field bounds must be ordered; length and item bounds are nonnegative integers; a record's fields have distinct names.",
    ],
    [
      maxPerInstance !== undefined &&
        !(Number.isSafeInteger(maxPerInstance) && maxPerInstance > 0),
      ":max-per-instance takes a positive integer.",
    ],
    [
      ![...tests.flatMap(factsIn), ...clearFacts].every((fact) =>
        facts.has(fact),
      ),
      "Use only facts that a message sets.",
    ],
    [
      values.some(
        (value) =>
          "field" in value && fieldOf(message, value.field)?.optional !== false,
      ),
      "A precondition or effect names only required fields of its message.",
    ],
    [
      !tests.every((test) => isWellTyped(test, message, facts)),
      "equals compares two values of one type, member a value with a list of items of its type, subset two lists with items of one type, and elapsed takes a fact that holds a number.",
    ],
  ]);
}

/** Whether a test’s values have the types its operator needs. */
function isWellTyped(
  test: Test,
  message: MessageDeclaration,
  facts: ReadonlyMap<Fact, string | undefined>,
): boolean {
  const [left, right] = valuesIn(test).map((value) =>
    "fact" in value ? facts.get(value.fact) : contentType(message, value),
  );
  if ("fact" in test) {
    return true;
  }
  if ("elapsed" in test) {
    return left === "integer" || left === "number";
  }
  if ("member" in test) {
    return right === `list of ${left}`;
  }
  return left === right && ("equals" in test || isListType(left));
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
  return field && typeName(field);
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
  return `list of ${shape.item ? typeName(shape.item) : "string"}`;
}

function isListType(type?: string): boolean {
  return type?.startsWith("list of ") ?? false;
}

/** What a sequence of messages leads to: the facts that are set, none before it starts an instance, and how many messages of each limited type it used. */
interface Path {
  readonly facts?: Facts;
  readonly counts: ReadonlyMap<MessageTypeName, number>;
}

/**
 * Searches the sequences of messages the norm permits. Fails unless one of
 * them starts and ends an instance, every fact that a precondition reads is
 * set in some sequence, and every message type that clears a fact is allowed
 * at some point where the fact is set. Field values and time are unknown, so
 * a test that needs them can go either way.
 */
function sequenceError(
  messages: readonly MessageDeclaration[],
): Option.Option<string> {
  const unset = new Set(
    messages.flatMap(({ precondition }) =>
      precondition === undefined ? [] : testsIn(precondition).flatMap(factsIn),
    ),
  );
  const uncleared = new Map(
    messages.map(({ name, effect }) => [name, new Set(effect?.clearFacts)]),
  );
  // The search removes facts from both, and tells paths apart by them all.
  const namedFacts = [
    ...new Set([...unset, ...[...uncleared.values()].flatMap((s) => [...s])]),
  ];
  const steps = messages.flatMap((message) => {
    const senders =
      message.sender === "either"
        ? (["client", "server"] as const)
        : [message.sender];
    return senders.map((sender) => ({ ...message, sender }));
  });
  const pending: Path[] = [{ counts: new Map() }];
  const visited = new Map<string, Array<Path["counts"]>>();
  let complete = false;
  let path = pending.pop();
  while (path) {
    for (const step of steps) {
      const next = advance(path, step);
      if (next !== undefined) {
        removeSet(uncleared.get(step.name), path.facts);
      }
      if (next === "end") {
        complete = true;
      } else if (
        next &&
        isNewPath(visited, namedFacts, next.facts, next.counts)
      ) {
        removeSet(unset, next.facts);
        pending.push(next);
      }
      if (
        complete &&
        unset.size === 0 &&
        [...uncleared.values()].every((facts) => facts.size === 0)
      ) {
        return Option.none();
      }
    }
    path = pending.pop();
  }
  const missing = new Set([
    ...unset,
    ...[...uncleared.values()].flatMap((facts) => [...facts]),
  ]);
  return Option.some(
    missing.size > 0
      ? `No earlier message can set ${[...missing].join(", ")}.`
      : "A norm needs a sequence that starts and ends an instance.",
  );
}

/** Removes from `names` the facts that are set. */
function removeSet(names?: Set<Fact>, facts?: Facts) {
  for (const name of facts?.keys() ?? []) {
    names?.delete(name);
  }
}

function advance(
  { facts, counts }: Path,
  step: MessageDeclaration & { sender: Context["sender"] },
) {
  const { name, sender, effect, precondition, maxPerInstance } = step;
  if ((effect?.startInstance === true) !== (facts === undefined)) {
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
  if (precondition && !canHold(precondition, context)) {
    return undefined;
  }
  if (effect?.endInstance) {
    return "end";
  }
  return {
    facts: nextFacts(context, effect),
    counts:
      maxPerInstance === undefined
        ? counts
        : new Map(counts).set(name, count + 1),
  };
}

/** Whether no earlier path reached the same facts with as many or more messages left of each limited type. Such a path can do everything this one can. */
function isNewPath(
  visited: Map<string, Array<Path["counts"]>>,
  namedFacts: readonly Fact[],
  facts: Facts,
  counts: Path["counts"],
) {
  // A fact that is not set differs from a set fact whose field value is unknown.
  const key = JSON.stringify(
    namedFacts.map((name) => {
      const fact = facts.get(name);
      return fact && [fact.value];
    }),
  );
  const paths = visited.get(key) ?? [];
  if (paths.some((earlier) => usesNoMore(earlier, counts))) {
    return false;
  }
  visited.set(key, [
    ...paths.filter((earlier) => !usesNoMore(counts, earlier)),
    counts,
  ]);
  return true;
}

function usesNoMore(left: Path["counts"], right: Path["counts"]) {
  for (const [name, used] of left) {
    if (used > (right.get(name) ?? 0)) {
      return false;
    }
  }
  return true;
}

/**
 * Whether a shape is well formed. Its lower bound is at most its upper
 * bound, and for a string or a list both are whole numbers of zero or more.
 * A record's field names are unique. A list's item and a record's
 * fields are well formed in turn.
 */
function isWellShaped(shape: Shape): boolean {
  const { low, high, counted } = boundsOf(shape);
  const ordered = low === undefined || high === undefined || low <= high;
  const whole = [low, high]
    .flatMap((bound) => bound ?? [])
    .every((bound) => Number.isInteger(bound) && bound >= 0);
  if (!ordered || (counted && !whole)) {
    return false;
  }
  if (shape.type === "list") {
    return shape.item === undefined || isWellShaped(shape.item);
  }
  if (shape.type !== "record") {
    return true;
  }
  const names = shape.fields.map((field) => field.name);
  return (
    new Set(names).size === names.length && shape.fields.every(isWellShaped)
  );
}

/** A shape's lower and upper bound. `counted` is true for a string or a list, whose bounds count code points or items. */
function boundsOf(shape: Shape): {
  readonly low?: number;
  readonly high?: number;
  readonly counted: boolean;
} {
  switch (shape.type) {
    case "string":
      return { low: shape.minLength, high: shape.maxLength, counted: true };
    case "integer":
    case "number":
      return { low: shape.minimum, high: shape.maximum, counted: false };
    case "list":
      return { low: shape.minItems, high: shape.maxItems, counted: true };
    case "boolean":
    case "record":
      return { counted: false };
    default: {
      const exhaustive: never = shape;
      return exhaustive;
    }
  }
}

/** Returns the text of the first rule in the list that is broken. */
function firstError(
  requirements: readonly Requirement[],
): Option.Option<string> {
  return Option.map(
    Array.findFirst(requirements, ([broken]) => broken),
    ([, rule]) => rule,
  );
}
