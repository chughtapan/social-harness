/** @file Parses the text of a norm document into a norm, without evaluating it. */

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
} from "./norm.js";

/** The bound attributes each field type accepts. */
const BOUNDS = {
  string: [":min-length", ":max-length"],
  integer: [":minimum", ":maximum"],
  number: [":minimum", ":maximum"],
  boolean: [],
  list: [":min-items", ":max-items"],
  record: [],
} as const;

type FieldType = keyof typeof BOUNDS;

/** A message carries its type beside its fields, and `?sender` and `?recipient` name its agents. A field inside a record may use these names. */
const RESERVED = ["type", "sender", "recipient"];

/** Matches a symbol that is a number, using JSON's number syntax. */
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

/** What an attribute takes, in words, and its value if the expression is one. */
interface AttributeValue<A> {
  readonly takes: string;
  readonly parse: (expression: SExpression) => A | undefined;
}

const TEXT: AttributeValue<string> = {
  takes: "a quoted string",
  parse: (expression) =>
    expression.kind === "string" ? expression.value : undefined,
};

const BOOLEAN: AttributeValue<boolean> = {
  takes: "true or false",
  parse: (expression) => {
    const text = symbolText(expression);
    return text === "true" || text === "false" ? text === "true" : undefined;
  },
};

const NUMBER: AttributeValue<number> = {
  takes: "a finite number",
  parse: (expression) => {
    const text = symbolText(expression);
    const isNumber = text !== undefined && JSON_NUMBER.test(text);
    return isNumber && Number.isFinite(Number(text)) ? Number(text) : undefined;
  },
};

const SENDER = symbolValue("client, server or either", isSender);

const TYPE = symbolValue(
  "string, integer, number, boolean, list or record",
  (text): text is FieldType => Object.hasOwn(BOUNDS, text),
);

const FORMAT = symbolValue(
  "date, time, date-time or duration",
  (text): text is keyof typeof formats => Object.hasOwn(formats, text),
);

/** The refusal of a field whose bounds are out of order or not whole, or of a record that names two fields alike. */
const BOUNDS_ERROR =
  "Field bounds must be ordered; length and item bounds are nonnegative integers; a record's fields have distinct names.";

/** Parses a norm document: one `norm` clause followed by one `message` clause per message type. */
export function parseNorm(document: string): OrError<Norm> {
  return Either.gen(function* () {
    const expressions = yield* readSExpressions(document);
    const clauses = yield* Either.all(expressions.map(parseClause));
    const [header, ...body] = clauses;
    if (
      header?.firstWord !== "norm" ||
      body.some(({ firstWord }) => firstWord !== "message")
    ) {
      return yield* Either.left(
        "A document starts with one norm declaration followed by message declarations.",
      );
    }
    const node = yield* parseNode(header);
    yield* checkAttributes(node, [":description"]);
    if (node.clauses.length !== 0) {
      return yield* Either.left("A norm has no child declarations.");
    }
    const name = yield* parseName(NormName, node.name);
    const description = yield* parseAttribute(node, ":description", TEXT);
    const messageTypes = yield* Either.all(body.map(parseMessageType));
    return { name, description: description ?? "", messageTypes };
  });
}

/** A value, or the error that kept the document from giving one. */
type OrError<A> = Either.Either<A, string>;

/**
 * Parses a `message` clause: its name, its sender and limit, its fields, and
 * at most one precondition and one effect. Fails with the first error the
 * clause shows on its own.
 */
function parseMessageType(clause: Clause): OrError<MessageType> {
  return Either.gen(function* () {
    const node = yield* parseNode(clause);
    yield* checkAttributes(node, [":sender", ":max-per-instance"]);
    const sender = yield* requireAttribute(node, ":sender", SENDER);
    const clauses = yield* parseClauses(node);
    const fieldClauses = clausesOf(clauses, "field");
    const preconditions = clausesOf(clauses, "precondition");
    const effects = clausesOf(clauses, "effect");
    const fields = yield* Either.all(fieldClauses.map(parseNode));
    const knownCount = fields.length + preconditions.length + effects.length;
    if (
      preconditions.length > 1 ||
      effects.length > 1 ||
      knownCount !== clauses.length
    ) {
      return yield* Either.left(
        "A message contains fields, at most one precondition and at most one effect.",
      );
    }

    const fieldsSchema = yield* parseFields(fields);
    const name = yield* parseName(MessageTypeName, node.name);
    const maxPerInstance = yield* parseAttribute(
      node,
      ":max-per-instance",
      NUMBER,
    );
    const [preconditionClause] = preconditions;
    const precondition =
      preconditionClause && (yield* parsePrecondition(preconditionClause));
    const [effectClause] = effects;
    const effect = effectClause && (yield* parseEffect(effectClause));
    const isLimited = maxPerInstance !== undefined;
    if (effect?.startInstance && (isLimited || precondition !== undefined)) {
      return yield* Either.left(
        "A message that starts an instance has no limit or precondition.",
      );
    }
    const fieldNames = fields.map((field) => field.name);
    if (RESERVED.some((reserved) => fieldNames.includes(reserved))) {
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

/** One bracketed clause, such as `(field topic :type string)`: its first word and the parts after it. */
interface Clause {
  readonly firstWord: string;
  readonly parts: readonly SExpression[];
}

/** A symbol, a quoted string or a list. */
type SExpression =
  | SymbolExpression
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "list"; readonly values: readonly SExpression[] };

interface SymbolExpression {
  readonly kind: "symbol";
  readonly value: string;
}

/** The clauses that start with `firstWord`. */
function clausesOf(
  clauses: readonly Clause[],
  firstWord: string,
): readonly Clause[] {
  return clauses.filter((clause) => clause.firstWord === firstWord);
}

/** Parses `(precondition condition)`. */
function parsePrecondition({ parts }: Clause): OrError<Condition> {
  return parseOperand("precondition", parts, parseCondition);
}

/** Parses a condition: a fact’s name, or an operator applied to conditions or values. */
function parseCondition(expression: SExpression): OrError<Condition> {
  return Either.gen(function* () {
    if (expression.kind !== "list") {
      const fact = yield* parseFact(expression);
      return { fact };
    }
    const [head, ...operands] = expression.values;
    const operator = symbolText(head);
    switch (operator) {
      case undefined:
        return yield* Either.left("A condition starts with an operator.");
      case "and": {
        const and = yield* parseConditions(operator, operands);
        return { and };
      }
      case "or": {
        const or = yield* parseConditions(operator, operands);
        return { or };
      }
      case "not": {
        const not = yield* parseOperand(operator, operands, parseCondition);
        return { not };
      }
      case "elapsed": {
        const fact = yield* parseOperand(operator, operands, parseFact);
        return { elapsed: { fact } };
      }
      case "equals": {
        const equals = yield* parseOperandPair(
          operator,
          operands,
          parseValue,
          parseValue,
        );
        return { equals };
      }
      case "member": {
        const member = yield* parseOperandPair(
          operator,
          operands,
          parseValue,
          parseList,
        );
        return { member };
      }
      case "subset": {
        const subset = yield* parseOperandPair(
          operator,
          operands,
          parseList,
          parseList,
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
function parseConditions(
  operator: string,
  operands: readonly SExpression[],
): OrError<readonly Condition[]> {
  if (operands.length === 0) {
    return Either.left(`${operator} takes at least one condition.`);
  }
  return Either.all(operands.map(parseCondition));
}

/** Parses the only operand of an operator. */
function parseOperand<A>(
  operator: string,
  [operand, ...rest]: readonly SExpression[],
  parse: (expression: SExpression) => OrError<A>,
): OrError<A> {
  if (operand === undefined || rest.length > 0) {
    return Either.left(`${operator} takes one operand.`);
  }
  return parse(operand);
}

/** Parses the two operands of an operator, each with its own parser. */
function parseOperandPair<A, B>(
  operator: string,
  [left, right, ...rest]: readonly SExpression[],
  parseLeft: (expression: SExpression) => OrError<A>,
  parseRight: (expression: SExpression) => OrError<B>,
): OrError<readonly [A, B]> {
  if (left === undefined || right === undefined || rest.length > 0) {
    return Either.left(`${operator} compares two values.`);
  }
  return Either.all([parseLeft(left), parseRight(right)]);
}

/** Parses a value that can be a list: a field or a fact. */
function parseList(expression: SExpression): OrError<ListValue> {
  return Either.gen(function* () {
    const value = yield* parseValue(expression);
    if ("participant" in value) {
      return yield* Either.left("An agent is not a list.");
    }
    return value;
  });
}

/** Parses `(effect ...)`, whose parts start or end the instance and set or clear facts. */
function parseEffect({ parts }: Clause): OrError<Effect> {
  return Either.gen(function* () {
    const changes = yield* Either.all(parts.map(parseEffectChange));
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
function parseEffectChange(expression: SExpression): OrError<EffectChange> {
  return Either.gen(function* () {
    const parts = expression.kind === "list" ? expression.values : [];
    const [head, name, value, ...rest] = parts;
    const kind = symbolText(head);
    if ((kind === "start-instance" || kind === "end-instance") && !name) {
      return { kind };
    }
    if (kind === "clear" && !value) {
      const fact = yield* parseFact(name);
      return { kind, fact };
    }
    if (kind === "set" && rest.length === 0) {
      const fact = yield* parseFact(name);
      const content = value ? yield* parseValue(value) : true;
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
function parseValue(expression: SExpression): OrError<Value> {
  return Either.gen(function* () {
    const name = symbolText(expression);
    if (name === "?sender") {
      return { participant: "sender" };
    }
    if (name === "?recipient") {
      return { participant: "recipient" };
    }
    if (name?.startsWith("?")) {
      return { field: name.slice(1) };
    }
    const fact = yield* parseFact(expression);
    return { fact };
  });
}

/** Parses the name of a norm, message type or field. Fails if it is not a valid name. */
function parseName<A extends string>(
  schema: Schema.Schema<A, string>,
  name?: string,
): OrError<A> {
  const decoded = Schema.decodeUnknownEither(schema)(name);
  return Either.mapLeft(
    decoded,
    () =>
      "Start each norm, message type, field and fact name with a lowercase letter. Use at most 64 lowercase letters, digits or hyphens.",
  );
}

/** Parses a fact's name. */
function parseFact(expression?: SExpression): OrError<Fact> {
  const name = symbolText(expression);
  if (!isFact(name)) {
    return Either.left("Name a fact here.");
  }
  return Either.right(name);
}

/** A clause after its first word: its name, its attributes and the clauses inside it. */
interface Node {
  /** A `norm`, `message` or `field` clause has a name. An `item` clause has none. */
  readonly name?: string;
  /** Each `:key value` pair, by key. */
  readonly attributes: ReadonlyMap<string, SExpression>;
  /** Every part that is neither the name nor an attribute. */
  readonly clauses: readonly SExpression[];
}

/** Parses `field` clauses into the JSON Schema of an object that has exactly those fields. */
function parseFields(
  nodes: readonly Node[],
): OrError<JSONSchema.JsonSchema7Object> {
  return Either.gen(function* () {
    const fields = yield* Either.all(nodes.map(parseField));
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
 * Parses a `field` clause: its name, whether it is optional, its description
 * and its shape. A field may not be named `norm`.
 */
function parseField(node: Node): OrError<Field> {
  return Either.gen(function* () {
    if (node.name === "norm") {
      return yield* Either.left("Give the field a name other than 'norm'.");
    }
    const name = yield* parseName(Name, node.name);
    const optional = yield* parseAttribute(node, ":optional", BOOLEAN);
    const description = yield* parseAttribute(node, ":description", TEXT);
    const shape = yield* parseShape(node, [":optional", ":description"]);
    const schema = { ...shape, description };
    return { name, optional: optional ?? false, schema };
  });
}

/** One field as declared: its name, whether a message may omit it, and the JSON Schema of its value. */
interface Field {
  readonly name: string;
  readonly optional: boolean;
  readonly schema: JSONSchema.JsonSchema7;
}

/**
 * Parses the shape a `field` or `item` clause gives into its JSON Schema: its
 * type, the bounds and format that type accepts, a record's fields and a
 * list's item. `also` lists the other attributes the clause may carry.
 *
 * All bounds are inclusive. A string's bounds count code points and a list's
 * count items. A record contains fields, a list at most one item, and other
 * types nothing. Without an item, a list holds nonempty strings, which the
 * list's own format can constrain.
 */
function parseShape(
  node: Node,
  also: readonly string[],
): OrError<JSONSchema.JsonSchema7> {
  return Either.gen(function* () {
    const type = yield* requireAttribute(node, ":type", TYPE);
    const clauses = yield* parseClauses(node);
    if (!takesClauses(type, clauses)) {
      return yield* Either.left(
        "A record contains fields, a list at most one item, and other fields nothing.",
      );
    }
    const boundAttributes = BOUNDS[type];
    const takesFormat =
      type === "string" || (type === "list" && clauses.length === 0);
    const formatAttributes = takesFormat ? [":format"] : [];
    yield* checkAttributes(node, [
      ":type",
      ...also,
      ...boundAttributes,
      ...formatAttributes,
    ]);
    const bounds = yield* Either.all(
      boundAttributes.map((key) => parseAttribute(node, key, NUMBER)),
    );
    const [low, high] = bounds;
    if (!areBounds(type, low, high)) {
      return yield* Either.left(BOUNDS_ERROR);
    }
    const format = yield* parseAttribute(node, ":format", FORMAT);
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
        const [item] = clauses;
        const textItem = { type: "string", minLength: 1, format } as const;
        const items = item ? yield* parseItem(item) : textItem;
        return { type: "array", items, minItems: low, maxItems: high };
      }
      case "record":
        return yield* parseRecord(clauses);
      default: {
        const exhaustive: never = type;
        return exhaustive;
      }
    }
  });
}

/** Parses an `item` clause into the JSON Schema of each item of its list. */
function parseItem(clause: Clause): OrError<JSONSchema.JsonSchema7> {
  return Either.gen(function* () {
    const node = yield* parseNode(clause);
    return yield* parseShape(node, []);
  });
}

/**
 * Parses the `field` clauses inside a record into the record's JSON Schema.
 * The fields have distinct names and no descriptions, because a description
 * covers a top-level field as a whole.
 */
function parseRecord(
  clauses: readonly Clause[],
): OrError<JSONSchema.JsonSchema7Object> {
  return Either.gen(function* () {
    const fields = yield* Either.all(clauses.map(parseNode));
    const names = fields.map(({ name }) => name);
    if (hasDuplicates(names)) {
      return yield* Either.left(BOUNDS_ERROR);
    }
    if (fields.some(({ attributes }) => attributes.has(":description"))) {
      return yield* Either.left(
        "Describe the field that holds a record, not the fields inside it.",
      );
    }
    return yield* parseFields(fields);
  });
}

/** Whether a type takes these clauses: fields in a record, at most one item in a list, and none in any other type. */
function takesClauses(type: FieldType, clauses: readonly Clause[]): boolean {
  if (type === "record") {
    return clauses.every(({ firstWord }) => firstWord === "field");
  }
  const maxItems = type === "list" ? 1 : 0;
  const areItems = clauses.every(({ firstWord }) => firstWord === "item");
  return areItems && clauses.length <= maxItems;
}

/** Whether the bounds are in order and, for a string or list, whole numbers of zero or more. */
function areBounds(type: FieldType, low?: number, high?: number): boolean {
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

/** Parses the node's clauses. Fails if one is not bracketed or does not start with a word. */
function parseClauses({ clauses }: Node): OrError<readonly Clause[]> {
  return Either.all(clauses.map(parseClause));
}

/** Parses a bracketed clause into its first word and the parts after it. */
function parseClause(expression: SExpression): OrError<Clause> {
  if (expression.kind !== "list") {
    return Either.left("Expected a parenthesized declaration.");
  }
  const [head, ...parts] = expression.values;
  if (head?.kind !== "symbol") {
    return Either.left("A declaration starts with a symbol.");
  }
  return Either.right({ firstWord: head.value, parts });
}

/**
 * Parses a clause into its node. The name of a `norm`, `message` or `field`
 * clause comes straight after its first word, and the rest of any clause is
 * attributes and clauses. Fails if such a clause has no name.
 */
function parseNode({ firstWord, parts }: Clause): OrError<Node> {
  const isNamed = firstWord !== "item";
  const name = isNamed ? symbolText(parts[0]) : undefined;
  if (isNamed && (name === undefined || name.startsWith(":"))) {
    return Either.left("The declaration needs a name.");
  }
  const attributes = new Map<string, SExpression>();
  const clauses: SExpression[] = [];
  for (let index = isNamed ? 1 : 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === undefined) {
      continue;
    }
    if (!isAttributeKey(part)) {
      clauses.push(part);
      continue;
    }
    const key = part.value;
    const value = parts[index + 1];
    if (value === undefined || isAttributeKey(value) || attributes.has(key)) {
      return Either.left(
        "Each attribute needs one value and must appear once.",
      );
    }
    attributes.set(key, value);
    // The next part is this attribute's value.
    index += 1;
  }
  return Either.right({ name, attributes, clauses });
}

/** Whether a part is an attribute's key, such as `:type`. */
function isAttributeKey(part: SExpression): part is SymbolExpression {
  return part.kind === "symbol" && part.value.startsWith(":");
}

/** Fails if the node has an attribute outside `allowed`, which catches a misspelled attribute. */
function checkAttributes(
  node: Node,
  allowed: readonly string[],
): Either.Either<void, string> {
  for (const key of node.attributes.keys()) {
    if (!allowed.includes(key)) {
      return Either.left(`Unknown attribute ${key}.`);
    }
  }
  return Either.void;
}

/** Parses an attribute, or returns undefined if the node has none. Fails if its value is not what the attribute takes. */
function parseAttribute<A>(
  node: Node,
  key: string,
  value: AttributeValue<A>,
): OrError<A | undefined> {
  if (!node.attributes.has(key)) {
    return Either.right(undefined);
  }
  return requireAttribute(node, key, value);
}

/** Parses an attribute. Fails if the node has none, or if its value is not what the attribute takes. */
function requireAttribute<A>(
  node: Node,
  key: string,
  { takes, parse }: AttributeValue<A>,
): OrError<A> {
  const expression = node.attributes.get(key);
  const value = expression && parse(expression);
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
  const parse = (expression: SExpression) => {
    const text = symbolText(expression);
    return text !== undefined && isSymbol(text) ? text : undefined;
  };
  return { takes, parse };
}

/** Returns the expression's text if it is a symbol. */
function symbolText(expression?: SExpression): string | undefined {
  return expression?.kind === "symbol" ? expression.value : undefined;
}

/**
 * Reads `text` into its top-level expressions: parenthesized lists, strings
 * quoted with JSON escaping, and symbols, which are any other run of
 * characters.
 *
 * A `;` starts a comment that runs to the end of the line.
 */
function readSExpressions(text: string): OrError<readonly SExpression[]> {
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
export function hasDuplicates(
  names: ReadonlyArray<string | undefined>,
): boolean {
  const distinctNames = new Set(names);
  return distinctNames.size !== names.length;
}
