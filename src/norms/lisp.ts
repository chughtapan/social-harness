/** @file Parses norm declarations without evaluating them. */

import { Either, Schema } from "effect";
import {
  type Field,
  type Format,
  formats,
  objectSchema,
  type Shape,
} from "./fields.js";
import {
  type Condition,
  type Fact,
  type FactContent,
  isFact,
  isSender,
  type ListValue,
  type MessageType,
  MessageTypeName,
  Name,
  NormName,
  type Value,
} from "./message-type.js";

/** A norm as its document declares it. */
export interface ParsedNorm {
  readonly name: NormName;
  readonly description: string;
  readonly messages: readonly MessageDeclaration[];
  readonly document: string;
}

/** One message declaration: the message type it defines, and its fields as declared. */
export type MessageDeclaration = MessageType & {
  readonly fields: readonly Field[];
};

/** Parses a norm document: one `norm` declaration followed by one `message` declaration per message type. */
export function readNorm(document: string): Parsed<ParsedNorm> {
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
    const description = yield* textAttribute(header, ":description");
    const messages = yield* Either.all(
      body.map((declaration) => readMessageType(declaration, name)),
    );
    return { name, description: description ?? "", messages, document };
  });
}

/** A parse result: the value, or an error message. */
type Parsed<A> = Either.Either<A, string>;

/** Parses a `message` declaration: its sender and limit, its fields, and at most one precondition and one effect. */
function readMessageType(
  declaration: Declaration,
  norm: NormName,
): Parsed<MessageDeclaration> {
  return Either.gen(function* () {
    yield* checkAttributes(declaration, [":sender", ":max-per-instance"]);
    const sender = symbolText(declaration.attributes.get(":sender"));
    if (!isSender(sender)) {
      return yield* Either.left(":sender takes client, server or either.");
    }
    const children = yield* Either.all(
      declaration.children.map(readDeclaration),
    );
    const fieldDeclarations = childrenOfKind(children, "field");
    const preconditions = childrenOfKind(children, "precondition");
    const effects = childrenOfKind(children, "effect");
    const knownCount =
      fieldDeclarations.length + preconditions.length + effects.length;
    if (
      preconditions.length > 1 ||
      effects.length > 1 ||
      knownCount !== children.length
    ) {
      return yield* Either.left(
        "A message contains fields, at most one precondition and at most one effect.",
      );
    }

    const fields = yield* Either.all(fieldDeclarations.map(readField));
    const fieldsSchema = objectSchema(fields);
    const name = yield* readName(MessageTypeName, declaration);
    const common = { norm, name, sender, fields, fieldsSchema };
    const maxPerInstance = yield* numberAttribute(
      declaration,
      ":max-per-instance",
    );
    const [conditionDeclaration] = preconditions;
    const precondition =
      conditionDeclaration && (yield* readPrecondition(conditionDeclaration));
    const [effectDeclaration] = effects;
    const effect = effectDeclaration && (yield* readEffect(effectDeclaration));
    if (!effect?.startInstance) {
      return { ...common, maxPerInstance, precondition, effect };
    }
    if (maxPerInstance !== undefined || precondition !== undefined) {
      return yield* Either.left(
        "A message that starts an instance has no limit or precondition.",
      );
    }
    return { ...common, effect };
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
    const condition = yield* onlyOperand("precondition", declaration.children);
    return yield* readCondition(condition);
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
        const operand = yield* onlyOperand(operator, operands);
        const not = yield* readCondition(operand);
        return { not };
      }
      case "elapsed": {
        const operand = yield* onlyOperand(operator, operands);
        const fact = yield* readFact(operand);
        return { elapsed: { fact } };
      }
      case "equals": {
        const [left, right] = yield* operandPair(operator, operands);
        const leftValue = yield* readValue(left);
        const rightValue = yield* readValue(right);
        return { equals: [leftValue, rightValue] };
      }
      case "member": {
        const [item, list] = yield* operandPair(operator, operands);
        const itemValue = yield* readValue(item);
        const listValue = yield* readList(list);
        return { member: [itemValue, listValue] };
      }
      case "subset": {
        const [left, right] = yield* operandPair(operator, operands);
        const leftList = yield* readList(left);
        const rightList = yield* readList(right);
        return { subset: [leftList, rightList] };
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

function onlyOperand(
  operator: string,
  [operand, ...rest]: readonly SExpression[],
): Parsed<SExpression> {
  if (operand === undefined || rest.length > 0) {
    return Either.left(`${operator} takes one operand.`);
  }
  return Either.right(operand);
}

function operandPair(
  operator: string,
  [left, right, ...rest]: readonly SExpression[],
): Parsed<readonly [SExpression, SExpression]> {
  if (left === undefined || right === undefined || rest.length > 0) {
    return Either.left(`${operator} compares two values.`);
  }
  return Either.right([left, right]);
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
function readEffect(
  declaration: Declaration,
): Parsed<NonNullable<MessageType["effect"]>> {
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

    if (starts && ends) {
      return { startInstance: true, endInstance: true };
    }
    if (ends) {
      return { endInstance: true };
    }
    const contents = sets.map(({ fact, content }) => [fact, content] as const);
    const setFacts =
      contents.length > 0 ? Object.fromEntries(contents) : undefined;
    if (starts) {
      return { startInstance: true, setFacts };
    }
    const clearedFacts = clears.map(({ fact }) => fact);
    const clearFacts = clearedFacts.length > 0 ? clearedFacts : undefined;
    return { clearFacts, setFacts };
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
      const content = value ? yield* readContent(value) : true;
      return { kind, fact, content };
    }
    return yield* Either.left(
      "An effect contains (start-instance), (end-instance), (clear fact), (set fact) and (set fact ?value).",
    );
  });
}

function readContent(node: SExpression): Parsed<FactContent> {
  return Either.gen(function* () {
    const value = yield* readValue(node);
    if ("fact" in value) {
      return yield* Either.left(
        "Set a fact to a field, ?sender or ?recipient.",
      );
    }
    return value;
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
    const optional = yield* booleanAttribute(declaration, ":optional");
    const description = yield* textAttribute(declaration, ":description");
    const shape = yield* readShape(declaration, [":optional", ":description"]);
    return { name, optional, description, ...shape };
  });
}

/**
 * Parses the shape a `field` or `item` declaration gives: its type, the
 * bounds and format that type accepts, a record's fields and a list's item.
 * `also` lists the other attributes the declaration may carry.
 */
function readShape(
  declaration: Declaration,
  also: readonly string[],
): Parsed<Shape> {
  return Either.gen(function* () {
    const type = symbolText(declaration.attributes.get(":type"));
    if (type === undefined || !isTypeName(type)) {
      return yield* Either.left(
        ":type takes string, integer, number, boolean, list or record.",
      );
    }
    const children = yield* readChildren(declaration, type);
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
      boundAttributes.map((key) => numberAttribute(declaration, key)),
    );
    const [low, high] = bounds;
    const names = children.map((child) => child.name);
    if (!areBounds(type, low, high) || hasDuplicates(names)) {
      return yield* Either.left(
        "Field bounds must be ordered; length and item bounds are nonnegative integers; a record's fields have distinct names.",
      );
    }
    switch (type) {
      case "string": {
        const format = yield* readFormat(declaration);
        return { type, minLength: low, maxLength: high, format };
      }
      case "integer":
      case "number":
        return { type, minimum: low, maximum: high };
      case "boolean":
        return { type };
      case "list": {
        const format = yield* readFormat(declaration);
        const [itemDeclaration] = children;
        const item = itemDeclaration && (yield* readShape(itemDeclaration, []));
        return { type, minItems: low, maxItems: high, format, item };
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
        const fields = yield* Either.all(children.map(readField));
        return { type, fields };
      }
      default: {
        const exhaustive: never = type;
        return exhaustive;
      }
    }
  });
}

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

function isTypeName(name: string): name is TypeName {
  return Object.hasOwn(BOUNDS, name);
}

/** Parses the child declarations a type allows: fields in a record, at most one item in a list, and none in any other type. */
function readChildren(
  declaration: Declaration,
  type: TypeName,
): Parsed<readonly Declaration[]> {
  return Either.gen(function* () {
    const children = yield* Either.all(
      declaration.children.map(readDeclaration),
    );
    const allowedKind = CHILD_KINDS[type];
    const hasOtherKind = children.some(({ kind }) => kind !== allowedKind);
    const hasExtraItem = type === "list" && children.length > 1;
    if (hasOtherKind || hasExtraItem) {
      return yield* Either.left(
        "A record contains fields, a list at most one item, and other fields nothing.",
      );
    }
    return children;
  });
}

/** The kind of child declaration a field type contains. Other types contain none. */
const CHILD_KINDS: Partial<Record<TypeName, string>> = {
  record: "field",
  list: "item",
};

/** Reads `:format`, or undefined if the declaration has none. */
function readFormat(declaration: Declaration): Parsed<Format | undefined> {
  const node = declaration.attributes.get(":format");
  if (node === undefined) {
    return Either.right(undefined);
  }
  const format = symbolText(node);
  if (format === undefined || !isFormat(format)) {
    return Either.left(":format takes date, time, date-time or duration.");
  }
  return Either.right(format);
}

function isFormat(name: string): name is Format {
  return Object.hasOwn(formats, name);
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

/** The kinds of declaration that have a name. */
const NAMED_KINDS: readonly string[] = ["norm", "message", "field"];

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

/** Reads a `true` or `false` attribute. A missing attribute is false. */
function booleanAttribute(
  declaration: Declaration,
  key: string,
): Parsed<boolean> {
  const node = declaration.attributes.get(key);
  if (node === undefined) {
    return Either.right(false);
  }
  const text = symbolText(node);
  if (text !== "true" && text !== "false") {
    return Either.left(`${key} takes true or false.`);
  }
  return Either.right(text === "true");
}

/** Reads a number attribute, or undefined if it is missing. */
function numberAttribute(
  declaration: Declaration,
  key: string,
): Parsed<number | undefined> {
  const node = declaration.attributes.get(key);
  if (node === undefined) {
    return Either.right(undefined);
  }
  const text = symbolText(node);
  const isNumber = text !== undefined && NUMBER.test(text);
  const value = isNumber ? Number(text) : Number.NaN;
  if (!Number.isFinite(value)) {
    return Either.left(`${key} takes a finite number.`);
  }
  return Either.right(value);
}

/** Matches a symbol that is a number, using JSON's number syntax. */
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

/** Reads a quoted-string attribute, or undefined if it is missing. */
function textAttribute(
  declaration: Declaration,
  key: string,
): Parsed<string | undefined> {
  const node = declaration.attributes.get(key);
  if (node === undefined) {
    return Either.right(undefined);
  }
  if (node.kind !== "string") {
    return Either.left(`${key} takes a quoted string.`);
  }
  return Either.right(node.value);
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
