/** @file Parses norm declarations without evaluating them. */

import { Either, type JSONSchema, Schema } from "effect";
import { formats } from "./fields.js";
import {
  type Condition,
  type Effect,
  type Fact,
  type FactContent,
  isFact,
  isSender,
  type ListValue,
  type MessageType,
  MessageTypeName,
  Name,
  type Norm,
  NormName,
  type Value,
} from "./message-type.js";

/** The bound attributes each field type accepts. */
const BOUNDS = {
  string: [":min-length", ":max-length"],
  integer: [":minimum", ":maximum"],
  number: [":minimum", ":maximum"],
  boolean: [],
  list: [":min-items", ":max-items"],
  record: [],
} as const;

type TypeName = keyof typeof BOUNDS;

/** The kinds of declaration that have a name. */
const NAMED_KINDS: readonly string[] = ["norm", "message", "field"];

/** A message carries its type beside its fields, and `?sender` and `?recipient` name its agents. A field inside a record may use these names. */
const RESERVED = ["type", "sender", "recipient"];

/** Matches a symbol that is a number, using JSON's number syntax. */
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

/** What an attribute takes, in words, and its value if the node is one. */
interface AttributeValue<A> {
  readonly takes: string;
  readonly read: (node: SExpression) => A | undefined;
}

const TEXT: AttributeValue<string> = {
  takes: "a quoted string",
  read: (node) => (node.kind === "string" ? node.value : undefined),
};

const BOOLEAN: AttributeValue<boolean> = {
  takes: "true or false",
  read: (node) => {
    const text = symbolText(node);
    return text === "true" || text === "false" ? text === "true" : undefined;
  },
};

const NUMBER: AttributeValue<number> = {
  takes: "a finite number",
  read: (node) => {
    const text = symbolText(node);
    const isNumber = text !== undefined && JSON_NUMBER.test(text);
    return isNumber && Number.isFinite(Number(text)) ? Number(text) : undefined;
  },
};

const SENDER = symbolValue("client, server or either", isSender);

const TYPE = symbolValue(
  "string, integer, number, boolean, list or record",
  (text): text is TypeName => Object.hasOwn(BOUNDS, text),
);

const FORMAT = symbolValue(
  "date, time, date-time or duration",
  (text): text is keyof typeof formats => Object.hasOwn(formats, text),
);

/** Parses a norm document: one `norm` declaration followed by one `message` declaration per message type. */
export function readNorm(document: string): Parsed<Norm> {
  return Either.gen(function* () {
    const expressions = yield* readSExpressions(document);
    const declarations = yield* Either.all(expressions.map(readDeclaration));
    const [header, ...body] = declarations;
    if (
      header?.kind !== "norm" ||
      body.some(({ kind }) => kind !== "message")
    ) {
      return yield* Either.left(
        "A document starts with one norm declaration followed by message declarations.",
      );
    }
    yield* checkAttributes(header, [":description"]);
    if (header.children.length !== 0) {
      return yield* Either.left("A norm has no child declarations.");
    }
    const name = yield* readName(NormName, header);
    const description = yield* readAttribute(header, ":description", TEXT);
    const messageTypes = yield* Either.all(body.map(readMessageType));
    return { name, description: description ?? "", messageTypes };
  });
}

/** A parse result: the value, or an error message. */
type Parsed<A> = Either.Either<A, string>;

/**
 * Parses a `message` declaration: its sender and limit, its fields, and at
 * most one precondition and one effect. Fails if the declaration breaks a
 * rule that it alone decides.
 */
function readMessageType(declaration: Declaration): Parsed<MessageType> {
  return Either.gen(function* () {
    yield* checkAttributes(declaration, [":sender", ":max-per-instance"]);
    const sender = yield* requireAttribute(declaration, ":sender", SENDER);
    const children = yield* Either.all(
      declaration.children.map(readDeclaration),
    );
    const fields = childrenOfKind(children, "field");
    const preconditions = childrenOfKind(children, "precondition");
    const effects = childrenOfKind(children, "effect");
    const knownCount = fields.length + preconditions.length + effects.length;
    if (
      preconditions.length > 1 ||
      effects.length > 1 ||
      knownCount !== children.length
    ) {
      return yield* Either.left(
        "A message contains fields, at most one precondition and at most one effect.",
      );
    }

    const fieldsSchema = yield* readFields(fields);
    const name = yield* readName(MessageTypeName, declaration);
    const maxPerInstance = yield* readAttribute(
      declaration,
      ":max-per-instance",
      NUMBER,
    );
    const [conditionDeclaration] = preconditions;
    const precondition =
      conditionDeclaration && (yield* readPrecondition(conditionDeclaration));
    const [effectDeclaration] = effects;
    const effect = effectDeclaration && (yield* readEffect(effectDeclaration));
    const isLimited = maxPerInstance !== undefined;
    if (effect?.startInstance && (isLimited || precondition !== undefined)) {
      return yield* Either.left(
        "A message that starts an instance has no limit or precondition.",
      );
    }
    const fieldNames = fields.map((field) => field.name);
    if (fieldNames.some((fieldName) => RESERVED.includes(fieldName))) {
      return yield* Either.left(
        "A top-level field cannot be named type, sender or recipient.",
      );
    }
    if (hasDuplicates(fieldNames)) {
      return yield* Either.left("Field names must be unique within a message.");
    }
    if (isLimited && !isPositiveInteger(maxPerInstance)) {
      return yield* Either.left(":max-per-instance takes a positive integer.");
    }
    return { name, sender, fieldsSchema, maxPerInstance, precondition, effect };
  });
}

/**
 * One declaration of a document, such as `(message offer :sender server ...)`: its
 * keyword, its name (empty if its kind takes none), its `:attribute value` pairs
 * and its remaining items.
 */
interface Declaration {
  readonly kind: string;
  readonly name: string;
  readonly attributes: ReadonlyMap<string, SExpression>;
  readonly children: readonly SExpression[];
}

/** A parsed value: a symbol, a quoted string or a list. */
type SExpression =
  | SymbolExpression
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "list"; readonly values: readonly SExpression[] };

interface SymbolExpression {
  readonly kind: "symbol";
  readonly value: string;
}

function childrenOfKind(children: readonly Declaration[], wanted: string) {
  return children.filter(({ kind }) => kind === wanted);
}

/** Parses `(precondition condition)`. */
function readPrecondition(declaration: Declaration): Parsed<Condition> {
  return Either.gen(function* () {
    yield* checkAttributes(declaration, []);
    const operands = declaration.children;
    return yield* readOperand("precondition", operands, readCondition);
  });
}

/** Parses a condition: a fact’s name, or an operator applied to conditions or values. */
function readCondition(node: SExpression): Parsed<Condition> {
  return Either.gen(function* () {
    if (node.kind !== "list") {
      const fact = yield* readFact(node);
      return { fact };
    }
    const [head, ...operands] = node.values;
    const operator = symbolText(head);
    switch (operator) {
      case undefined:
        return yield* Either.left("A condition starts with an operator.");
      case "and": {
        const and = yield* readConditions(operator, operands);
        return { and };
      }
      case "or": {
        const or = yield* readConditions(operator, operands);
        return { or };
      }
      case "not": {
        const not = yield* readOperand(operator, operands, readCondition);
        return { not };
      }
      case "elapsed": {
        const fact = yield* readOperand(operator, operands, readFact);
        return { elapsed: { fact } };
      }
      case "equals": {
        const equals = yield* readOperandPair(
          operator,
          operands,
          readValue,
          readValue,
        );
        return { equals };
      }
      case "member": {
        const member = yield* readOperandPair(
          operator,
          operands,
          readValue,
          readList,
        );
        return { member };
      }
      case "subset": {
        const subset = yield* readOperandPair(
          operator,
          operands,
          readList,
          readList,
        );
        return { subset };
      }
      default:
        return yield* Either.left(
          "A condition is a fact or one of and, or, not, equals, member, subset and elapsed.",
        );
    }
  });
}

/** Parses the operands of `and` or `or`. */
function readConditions(
  operator: string,
  operands: readonly SExpression[],
): Parsed<readonly Condition[]> {
  if (operands.length === 0) {
    return Either.left(`${operator} takes at least one condition.`);
  }
  return Either.all(operands.map(readCondition));
}

/** Reads the only operand of an operator. */
function readOperand<A>(
  operator: string,
  [operand, ...rest]: readonly SExpression[],
  read: (node: SExpression) => Parsed<A>,
): Parsed<A> {
  if (operand === undefined || rest.length > 0) {
    return Either.left(`${operator} takes one operand.`);
  }
  return read(operand);
}

/** Reads the two operands of an operator, each with its own reader. */
function readOperandPair<A, B>(
  operator: string,
  [left, right, ...rest]: readonly SExpression[],
  readLeft: (node: SExpression) => Parsed<A>,
  readRight: (node: SExpression) => Parsed<B>,
): Parsed<readonly [A, B]> {
  if (left === undefined || right === undefined || rest.length > 0) {
    return Either.left(`${operator} compares two values.`);
  }
  return Either.all([readLeft(left), readRight(right)]);
}

function readList(node: SExpression): Parsed<ListValue> {
  return Either.gen(function* () {
    const value = yield* readValue(node);
    if ("participant" in value) {
      return yield* Either.left("An agent is not a list.");
    }
    return value;
  });
}

/** Parses `(effect ...)`, whose items start or end the instance and set or clear facts. */
function readEffect(declaration: Declaration): Parsed<Effect> {
  return Either.gen(function* () {
    yield* checkAttributes(declaration, []);
    const changes = yield* Either.all(
      declaration.children.map(readEffectChange),
    );
    // Parentheses keep an item without a fact apart from a fact of that name.
    const changed = changes.map(({ fact, kind }) => fact ?? `(${kind})`);
    if (hasDuplicates(changed)) {
      return yield* Either.left(
        "An effect changes each fact once, and starts or ends the instance once.",
      );
    }
    const starts = changes.some(({ kind }) => kind === "start-instance");
    const ends = changes.some(({ kind }) => kind === "end-instance");
    const clears = changes.filter((change) => change.kind === "clear");
    const sets = changes.filter((change) => change.kind === "set");
    if (ends && clears.length + sets.length > 0) {
      return yield* Either.left(
        "A message that ends an instance sets and clears no facts.",
      );
    }
    if (starts && clears.length > 0) {
      return yield* Either.left(
        "A message that starts an instance clears no facts.",
      );
    }
    const clearFacts = clears.map(({ fact }) => fact);
    const contents = sets.map(({ fact, content }) => [fact, content] as const);
    return {
      startInstance: starts || undefined,
      endInstance: ends || undefined,
      clearFacts: clearFacts.length > 0 ? clearFacts : undefined,
      setFacts: contents.length > 0 ? Object.fromEntries(contents) : undefined,
    };
  });
}

/** One item of an effect. */
type EffectChange =
  | { readonly kind: "start-instance" | "end-instance"; readonly fact?: never }
  | { readonly kind: "clear"; readonly fact: Fact }
  | {
      readonly kind: "set";
      readonly fact: Fact;
      readonly content: FactContent;
    };

/** Parses `(start-instance)`, `(end-instance)`, `(clear fact)`, `(set fact)` or `(set fact ?value)`. */
function readEffectChange(node: SExpression): Parsed<EffectChange> {
  return Either.gen(function* () {
    const items = node.kind === "list" ? node.values : [];
    const [head, name, value, ...rest] = items;
    const kind = symbolText(head);
    if ((kind === "start-instance" || kind === "end-instance") && !name) {
      return { kind };
    }
    if (kind === "clear" && !value) {
      const fact = yield* readFact(name);
      return { kind, fact };
    }
    if (kind === "set" && rest.length === 0) {
      const fact = yield* readFact(name);
      const content = value ? yield* readValue(value) : true;
      if (content !== true && "fact" in content) {
        return yield* Either.left(
          "Set a fact to a field, ?sender or ?recipient.",
        );
      }
      return { kind, fact, content };
    }
    return yield* Either.left(
      "An effect contains (start-instance), (end-instance), (clear fact), (set fact) and (set fact ?value).",
    );
  });
}

/** Parses a value: `?sender` and `?recipient` are the message’s agents, any other `?name` is a field, and a bare name is a fact. */
function readValue(node: SExpression): Parsed<Value> {
  return Either.gen(function* () {
    const name = symbolText(node);
    if (name === "?sender") {
      return { participant: "sender" };
    }
    if (name === "?recipient") {
      return { participant: "recipient" };
    }
    if (name?.startsWith("?")) {
      return { field: name.slice(1) };
    }
    const fact = yield* readFact(node);
    return { fact };
  });
}

/** The declaration's name, which must be a valid name. */
function readName<A extends string>(
  schema: Schema.Schema<A, string>,
  { name }: Declaration,
): Parsed<A> {
  const decoded = Schema.decodeEither(schema)(name);
  return Either.mapLeft(
    decoded,
    () =>
      "Start each norm, message type, field and fact name with a lowercase letter. Use at most 64 lowercase letters, digits or hyphens.",
  );
}

function readFact(node?: SExpression): Parsed<Fact> {
  const name = symbolText(node);
  if (!isFact(name)) {
    return Either.left("Name a fact here.");
  }
  return Either.right(name);
}

/** One field as declared: its name, whether a message may omit it, and the JSON Schema of its value. */
interface Field {
  readonly name: string;
  readonly optional: boolean;
  readonly schema: JSONSchema.JsonSchema7;
}

/** Parses `field` declarations into the JSON Schema of an object that has exactly those fields. */
function readFields(
  declarations: readonly Declaration[],
): Parsed<JSONSchema.JsonSchema7Object> {
  return Either.gen(function* () {
    const fields = yield* Either.all(declarations.map(readField));
    const requiredFields = fields.filter(({ optional }) => !optional);
    const required = requiredFields.map(({ name }) => name);
    const schemas = fields.map(({ name, schema }) => [name, schema] as const);
    const properties = Object.fromEntries(schemas);
    return {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    };
  });
}

/**
 * Parses a `field` declaration: its name, whether it is optional, its
 * description and its shape. A field may not be named `norm`. A field inside
 * a record takes no description, because text rules judge whole fields.
 */
function readField(declaration: Declaration): Parsed<Field> {
  return Either.gen(function* () {
    if (declaration.name === "norm") {
      return yield* Either.left("Give the field a name other than 'norm'.");
    }
    const name = yield* readName(Name, declaration);
    const optional = yield* readAttribute(declaration, ":optional", BOOLEAN);
    const description = yield* readAttribute(declaration, ":description", TEXT);
    const shape = yield* readShape(declaration, [":optional", ":description"]);
    const schema = { ...shape, description };
    return { name, optional: optional ?? false, schema };
  });
}

/**
 * Parses the shape a `field` or `item` declaration gives into its JSON
 * Schema: its type, the bounds and format that type accepts, a record's
 * fields and a list's item. `also` lists the other attributes the declaration
 * may carry.
 *
 * All bounds are inclusive. A string's bounds count code points and a list's
 * count items. A record contains fields, a list at most one item, and other
 * types nothing. Without an item, a list holds nonempty strings, which the
 * list's own format can constrain.
 */
function readShape(
  declaration: Declaration,
  also: readonly string[],
): Parsed<JSONSchema.JsonSchema7> {
  return Either.gen(function* () {
    const type = yield* requireAttribute(declaration, ":type", TYPE);
    const children = yield* Either.all(
      declaration.children.map(readDeclaration),
    );
    if (!takesChildren(type, children)) {
      return yield* Either.left(
        "A record contains fields, a list at most one item, and other fields nothing.",
      );
    }
    const boundAttributes = BOUNDS[type];
    const takesFormat =
      type === "string" || (type === "list" && children.length === 0);
    const formatAttributes = takesFormat ? [":format"] : [];
    yield* checkAttributes(declaration, [
      ":type",
      ...also,
      ...boundAttributes,
      ...formatAttributes,
    ]);
    const bounds = yield* Either.all(
      boundAttributes.map((key) => readAttribute(declaration, key, NUMBER)),
    );
    const [low, high] = bounds;
    const names = children.map((child) => child.name);
    if (!areBounds(type, low, high) || hasDuplicates(names)) {
      return yield* Either.left(
        "Field bounds must be ordered; length and item bounds are nonnegative integers; a record's fields have distinct names.",
      );
    }
    const format = yield* readAttribute(declaration, ":format", FORMAT);
    switch (type) {
      case "string":
        return { type, minLength: low, maxLength: high, format };
      case "integer":
        return { type, minimum: low, maximum: high };
      case "number":
        return { type, minimum: low, maximum: high };
      case "boolean":
        return { type };
      case "list": {
        const [item] = children;
        const textItem = { type: "string", minLength: 1, format } as const;
        const items = item ? yield* readShape(item, []) : textItem;
        return { type: "array", items, minItems: low, maxItems: high };
      }
      case "record": {
        const described = children.some((child) =>
          child.attributes.has(":description"),
        );
        if (described) {
          return yield* Either.left(
            "Describe the field that holds a record, not the fields inside it.",
          );
        }
        return yield* readFields(children);
      }
      default: {
        const exhaustive: never = type;
        return exhaustive;
      }
    }
  });
}

/** Whether a type takes these child declarations: fields in a record, at most one item in a list, and none in any other type. */
function takesChildren(
  type: TypeName,
  children: readonly Declaration[],
): boolean {
  if (type === "record") {
    return children.every(({ kind }) => kind === "field");
  }
  const maxItems = type === "list" ? 1 : 0;
  const areItems = children.every(({ kind }) => kind === "item");
  return areItems && children.length <= maxItems;
}

/** Whether the bounds are in order and, for a string or list, whole numbers of zero or more. */
function areBounds(type: TypeName, low?: number, high?: number): boolean {
  if (low !== undefined && high !== undefined && low > high) {
    return false;
  }
  if (type !== "string" && type !== "list") {
    return true;
  }
  const bounds = [low, high].filter((bound) => bound !== undefined);
  return bounds.every((bound) => Number.isInteger(bound) && bound >= 0);
}

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** Parses a list into a declaration. The first item is the keyword. For `norm`, `message` and `field`, the second item is the name. */
function readDeclaration(node: SExpression): Parsed<Declaration> {
  return Either.gen(function* () {
    if (node.kind !== "list") {
      return yield* Either.left("Expected a parenthesized declaration.");
    }
    const [head, ...tail] = node.values;
    if (head?.kind !== "symbol") {
      return yield* Either.left("A declaration starts with a symbol.");
    }
    const kind = head.value;
    const isNamed = NAMED_KINDS.includes(kind);
    const name = isNamed ? symbolText(tail[0]) : "";
    if (name === undefined || name.startsWith(":")) {
      return yield* Either.left("The declaration needs a name.");
    }
    const items = isNamed ? tail.slice(1) : tail;
    const { attributes, children } = yield* declarationItems(items);
    return { kind, name, attributes, children };
  });
}

/** Splits the items after a declaration's name into `:attribute value` pairs and child items. */
function declarationItems(
  items: readonly SExpression[],
): Parsed<Pick<Declaration, "attributes" | "children">> {
  const attributes = new Map<string, SExpression>();
  const children: SExpression[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined) {
      continue;
    }
    if (!isAttributeKey(item)) {
      children.push(item);
      continue;
    }
    const key = item.value;
    const value = items[index + 1];
    if (value === undefined || isAttributeKey(value) || attributes.has(key)) {
      return Either.left(
        "Each attribute needs one value and must appear once.",
      );
    }
    attributes.set(key, value);
    // The next item is this attribute's value.
    index += 1;
  }
  return Either.right({ attributes, children });
}

/** Whether an item is an attribute's key, such as `:type`. */
function isAttributeKey(item: SExpression): item is SymbolExpression {
  return item.kind === "symbol" && item.value.startsWith(":");
}

/** Fails if the declaration has an attribute outside `allowed`, which catches a misspelled attribute. */
function checkAttributes(
  declaration: Declaration,
  allowed: readonly string[],
): Either.Either<void, string> {
  for (const key of declaration.attributes.keys()) {
    if (!allowed.includes(key)) {
      return Either.left(`Unknown attribute ${key}.`);
    }
  }
  return Either.void;
}

/** Reads an attribute, or returns undefined if the declaration has none. Fails if its value is not what the attribute takes. */
function readAttribute<A>(
  declaration: Declaration,
  key: string,
  value: AttributeValue<A>,
): Parsed<A | undefined> {
  if (!declaration.attributes.has(key)) {
    return Either.right(undefined);
  }
  return requireAttribute(declaration, key, value);
}

/** Reads an attribute. Fails if the declaration has none, or if its value is not what the attribute takes. */
function requireAttribute<A>(
  declaration: Declaration,
  key: string,
  { takes, read }: AttributeValue<A>,
): Parsed<A> {
  const node = declaration.attributes.get(key);
  const value = node && read(node);
  if (value === undefined) {
    return Either.left(`${key} takes ${takes}.`);
  }
  return Either.right(value);
}

/** An attribute that takes one of the symbols `isSymbol` accepts. */
function symbolValue<A extends string>(
  takes: string,
  isSymbol: (text: string) => text is A,
): AttributeValue<A> {
  const read = (node: SExpression) => {
    const text = symbolText(node);
    return text !== undefined && isSymbol(text) ? text : undefined;
  };
  return { takes, read };
}

/** Returns the node's text if it is a symbol. */
function symbolText(node?: SExpression): string | undefined {
  return node?.kind === "symbol" ? node.value : undefined;
}

/**
 * Parses `text` into its top-level expressions: parenthesized lists, strings
 * quoted with JSON escaping, and symbols, which are any other run of
 * characters.
 *
 * A `;` starts a comment that runs to the end of the line.
 */
function readSExpressions(text: string): Parsed<readonly SExpression[]> {
  const roots: SExpression[] = [];
  const stack: SExpression[][] = [roots];
  const tokens = /\s+|;[^\r\n]*|[()]|"(?:[^"\\]|\\[\s\S])*"|[^\s();"]+/uy;
  let offset = 0;
  while (offset < text.length) {
    tokens.lastIndex = offset;
    const token = tokens.exec(text)?.[0];
    if (token === undefined) {
      return Either.left(`Expected a complete token. Offset ${offset}.`);
    }
    const refusal = acceptToken(token, stack);
    if (refusal !== undefined) {
      return Either.left(`${refusal} Offset ${offset}.`);
    }
    offset = tokens.lastIndex;
  }
  if (stack.length > 1) {
    return Either.left(
      `An opening parenthesis is not closed. Offset ${offset}.`,
    );
  }
  return Either.right(roots);
}

/** Adds one token to the innermost open list, skipping whitespace and comments. Returns an error message if the token is not acceptable. */
function acceptToken(
  token: string,
  stack: SExpression[][],
): string | undefined {
  const parent = stack.at(-1);
  if (parent === undefined || /^\s/u.test(token) || token.startsWith(";")) {
    return undefined;
  }
  if (token === "(") {
    const values: SExpression[] = [];
    parent.push({ kind: "list", values });
    stack.push(values);
    return undefined;
  }
  if (token === ")") {
    if (stack.length === 1) {
      return "Unexpected closing parenthesis.";
    }
    stack.pop();
    return undefined;
  }
  if (!token.startsWith('"')) {
    parent.push({ kind: "symbol", value: token });
    return undefined;
  }
  const parsed = Either.try((): unknown => JSON.parse(token));
  const value = Either.getOrUndefined(parsed);
  if (typeof value !== "string") {
    return "Use JSON escaping inside quoted strings.";
  }
  if (/\p{Surrogate}/u.test(value)) {
    return "Expected a well-formed Unicode string.";
  }
  parent.push({ kind: "string", value });
  return undefined;
}

/** Whether a name appears more than once. */
export function hasDuplicates(names: readonly string[]): boolean {
  const distinctNames = new Set(names);
  return distinctNames.size !== names.length;
}
