/**
 * @file Compiles a norm document: parses it, then checks that the norm is
 * well formed.
 *
 * The well-formedness rules work on the parsed norm, not on its text. They
 * guarantee what the norm service relies on: every fact, field and message a
 * form refers to exists, and every precondition can be evaluated.
 */

import {
  Array,
  Either,
  type JSONSchema,
  Option,
  Record as Records,
} from "effect";
import { readNorm } from "./lisp.js";
import {
  canHold,
  type Context,
  type Fact,
  type FactContent,
  type Facts,
  factsIn,
  isMessageLimit,
  nextFacts,
  type Test,
  testsIn,
  type Value,
  valuesIn,
} from "./message-type.js";
import {
  type Field,
  fieldOf,
  type Form,
  isName,
  type MessageTypeName,
  type Norm,
  type Shape,
} from "./norm.js";

/** Conditions and message type parts used by the norm service when checking messages. */
export {
  type Context,
  type Facts,
  following,
  type MessageType,
  nextFacts,
  opening,
  unmet,
} from "./message-type.js";
/** Names, field formats and content checks shared with the norm service. */
export {
  FORMATS,
  hasFormat,
  judgedFields,
  type MessageTypeName,
  messageTypeName,
} from "./norm.js";

/** One rule applied to a norm: whether the norm breaks it, and the rule's text. The text never quotes the document. */
type Applied = readonly [broken: boolean, rule: string];

/** A message carries its norm and type beside its fields, and `?sender` and `?recipient` name its agents. */
const RESERVED = ["type", "sender", "recipient"];

const NAME_RULE =
  "Start each norm, message type, field and fact name with a lowercase letter. Use at most 64 lowercase letters, digits or hyphens.";

/** Parse all documents before publishing any of their norms. */
export function compileDocuments(documents: readonly string[]) {
  return Either.all(documents.map(compileNorm)).pipe(
    Either.filterOrLeft(
      (norms) => norms.length > 0,
      () => "there is no norm document",
    ),
    Either.filterOrLeft(
      (norms) => new Set(norms.map((norm) => norm.name)).size === norms.length,
      () => "two documents name the same norm",
    ),
  );
}

/** Translate the Lisp shorthand to the same definition that the norm service validates. */
export function definitionOf({ name, description, forms }: Norm) {
  return {
    name,
    description,
    messageTypes: Object.fromEntries(
      forms.map(({ name, fields, ...form }) => [
        name,
        { ...form, fieldsSchema: objectSchema(fields) },
      ]),
    ),
  };
}

/** Compiles a document into a norm. Fails with the reason if it does not parse or is not well formed. */
export function compileNorm(document: string): Either.Either<Norm, string> {
  return Either.flatMap(readNorm(document), (norm) =>
    Option.match(
      Option.orElse(brokenRule(norm), () => sequenceError(norm.forms)),
      {
        onNone: () => Either.right(norm),
        onSome: (rule) => Either.left(rule),
      },
    ),
  );
}

/**
 * Returns the first rule the norm breaks, if any. The rules: every name is
 * a valid name, each message type has exactly one form, at least one form
 * starts an instance, every form is well formed, and all forms that set a
 * fact give it the same type of value.
 */
function brokenRule(norm: Norm): Option.Option<string> {
  const names = norm.forms.map((form) => form.name);
  const contents = norm.forms.flatMap((form) =>
    Records.toEntries(form.effect.setFacts ?? {}).map(
      ([fact, content]) => [fact, contentType(form, content)] as const,
    ),
  );
  const facts = new Map(contents);
  return Option.orElse(
    firstBroken([
      [![norm.name, ...names].every(isName), NAME_RULE],
      [new Set(names).size !== names.length, "Declare each message type once."],
      [
        !norm.forms.some((form) => form.effect.startInstance),
        "Declare at least one message with (start-instance).",
      ],
      [
        !norm.forms.some((form) => form.effect.endInstance),
        "Declare at least one message with (end-instance).",
      ],
    ]),
    () =>
      Option.orElse(
        Option.firstSomeOf(
          norm.forms.map((form) => brokenFormRule(form, facts)),
        ),
        () =>
          firstBroken([
            [
              contents.some(([fact, type]) => facts.get(fact) !== type),
              "Every message that sets a fact gives it the same type of value.",
            ],
          ]),
      ),
  );
}

/**
 * Returns the first rule a form breaks, if any. `facts` holds the type of
 * every fact that some form in the norm sets.
 *
 * The main rules: field names are valid and unique, and bounds are in
 * order. The limit is a positive integer. A form that starts an instance
 * depends on no earlier message, and one that ends an instance changes no
 * facts. The precondition and effect name only facts in `facts` and required
 * fields, and each test compares values of suitable types.
 */
function brokenFormRule(
  form: Form,
  facts: ReadonlyMap<Fact, string | undefined>,
): Option.Option<string> {
  const fieldNames = form.fields.map((field) => field.name);
  const { maxPerInstance, precondition, effect } = form;
  const { clearFacts = [], setFacts = {} } = effect;
  const tests = precondition === undefined ? [] : testsIn(precondition);
  const contents = Object.values(setFacts).filter(
    (content) => content !== true,
  );
  const values: readonly Value[] = [...tests.flatMap(valuesIn), ...contents];
  return firstBroken([
    [!fieldNames.every(isName), NAME_RULE],
    [
      fieldNames.some((name) => RESERVED.includes(name)),
      "A top-level field cannot be named type, sender or recipient.",
    ],
    [
      new Set(fieldNames).size !== fieldNames.length,
      "Field names must be unique within a form.",
    ],
    [
      !form.fields.every(isWellShaped),
      "Field bounds must be ordered; length and item bounds are nonnegative integers; a record's fields have distinct names.",
    ],
    [
      maxPerInstance !== undefined && !isMessageLimit(maxPerInstance),
      ":max-per-instance takes a positive integer.",
    ],
    [
      effect.startInstance === true &&
        (maxPerInstance !== undefined ||
          precondition !== undefined ||
          clearFacts.length > 0),
      "A message that starts an instance has no limit or precondition and clears no facts.",
    ],
    [
      effect.endInstance === true &&
        clearFacts.length + Object.keys(setFacts).length > 0,
      "A message that ends an instance sets and clears no facts.",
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
          "field" in value && fieldOf(form, value.field)?.optional !== false,
      ),
      "A precondition or effect names only required fields of its message.",
    ],
    [
      !tests.every((test) => isWellTyped(test, form, facts)),
      "equals compares two values of one type, member a value with a list of items of its type, subset two lists with items of one type, and elapsed takes a fact that holds a number.",
    ],
  ]);
}

/** Whether a test’s values have the types its operator needs. */
function isWellTyped(
  test: Test,
  form: Form,
  facts: ReadonlyMap<Fact, string | undefined>,
): boolean {
  const [left, right] = valuesIn(test).map((value) =>
    "fact" in value ? facts.get(value.fact) : contentType(form, value),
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
function contentType(form: Form, content: FactContent): string | undefined {
  if (content === true) {
    return "boolean";
  }
  if ("participant" in content) {
    return "string";
  }
  const field = fieldOf(form, content.field);
  return field && typeName(field);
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

interface Path {
  readonly facts?: Facts;
  readonly counts: ReadonlyMap<MessageTypeName, number>;
}

/** Explore the reachable facts, remembering which limited messages are still available. */
function sequenceError(forms: readonly Form[]): Option.Option<string> {
  const missing = new Set(
    forms.flatMap(({ precondition, effect }) => [
      ...(precondition === undefined
        ? []
        : testsIn(precondition).flatMap(factsIn)),
      ...(effect.clearFacts ?? []),
    ]),
  );
  const relevant = [...missing];
  const steps = forms.flatMap((form) => {
    const senders =
      form.sender === "either"
        ? (["client", "server"] as const)
        : [form.sender];
    return senders.map((sender) => ({ ...form, sender }));
  });
  const pending: Path[] = [{ counts: new Map() }];
  const visited = new Map<string, Array<Path["counts"]>>();
  let complete = false;
  let path = pending.pop();
  while (path) {
    for (const step of steps) {
      const next = advance(path, step);
      if (next === "end") {
        complete = true;
      } else if (
        next &&
        isNewPath(visited, relevant, next.facts, next.counts)
      ) {
        markReachable(missing, next.facts);
        pending.push(next);
      }
      if (complete && missing.size === 0) {
        return Option.none();
      }
    }
    path = pending.pop();
  }
  return Option.some(
    missing.size > 0
      ? `No earlier message can set ${[...missing].join(", ")}.`
      : "A norm needs a sequence that starts and ends an instance.",
  );
}

function markReachable(missing: Set<Fact>, facts: Facts) {
  for (const name of facts.keys()) {
    missing.delete(name);
  }
}

function advance(
  { facts, counts }: Path,
  step: Form & { sender: Context["sender"] },
) {
  const { name, sender, effect, precondition, maxPerInstance } = step;
  if ((effect.startInstance === true) !== (facts === undefined)) {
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
  if (effect.endInstance) {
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

/** A path that already reached the same facts using fewer messages can do everything this one can. */
function isNewPath(
  visited: Map<string, Array<Path["counts"]>>,
  relevant: readonly Fact[],
  facts: Facts,
  counts: Path["counts"],
) {
  // A missing fact differs from a set fact whose field value is unknown.
  const key = JSON.stringify(
    relevant.map((name) => {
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
 * A record's field names are valid and unique. A list's item and a record's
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
    names.every(isName) &&
    new Set(names).size === names.length &&
    shape.fields.every(isWellShaped)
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

/** Returns the text of the first broken rule in the list. */
function firstBroken(applied: readonly Applied[]): Option.Option<string> {
  return Option.map(
    Array.findFirst(applied, ([broken]) => broken),
    ([, rule]) => rule,
  );
}

function fieldSchema(shape: Shape): JSONSchema.JsonSchema7 {
  if (shape.type === "record") {
    return objectSchema(shape.fields);
  }
  if (shape.type === "list") {
    const { item, format, minItems, maxItems } = shape;
    return {
      type: "array",
      items:
        item === undefined
          ? { type: "string", minLength: 1, format }
          : fieldSchema(item),
      minItems,
      maxItems,
    };
  }
  if (shape.type === "string" || shape.type === "boolean") {
    return shape;
  }
  return shape.type === "integer"
    ? { ...shape, type: "integer" }
    : { ...shape, type: "number" };
}

function objectSchema(fields: readonly Field[]): JSONSchema.JsonSchema7Object {
  const required: string[] = [];
  const properties = fields.map(({ name, description, optional, ...shape }) => {
    if (!optional) {
      required.push(name);
    }
    return [name, { ...fieldSchema(shape), description }] as const;
  });
  return {
    type: "object",
    properties: Object.fromEntries(properties),
    required,
    additionalProperties: false,
  };
}
