/** @file Parse norm declarations without evaluating them. */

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
  readonly name: MessageTypeName;
  readonly fields: readonly Field[];
};

/** A parse result: the value, or an error message. */
type Read<A> = Either.Either<A, string>;

/** A parsed value: a symbol, a quoted string or a list. */
type SExpression =
  | { readonly kind: "symbol"; readonly value: string }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "list"; readonly values: readonly SExpression[] };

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

/** Matches a symbol that is a number, using JSON's number syntax. */
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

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

/** Parses a norm document: one `norm` declaration followed by one `message` declaration per message type. */
export function readNorm(document: string): Read<ParsedNorm> {
  return Either.gen(function* () {
    const expressions = yield* readSExpressions(document);
    const [header, ...body] = yield* Either.all(
      expressions.map(readDeclaration),
    );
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
    return {
      name: yield* readName(NormName, header),
      description: (yield* textAttribute(header, ":description")) ?? "",
      messages: yield* Either.all(body.map(readMessageType)),
      document,
    };
  });
}

/** Parses a `message` declaration: its sender and limit, its fields, and at most one precondition and one effect. */
function readMessageType(declaration: Declaration): Read<MessageDeclaration> {
  return Either.gen(function* () {
    yield* checkAttributes(declaration, [":sender", ":max-per-instance"]);
    const sender = symbol(declaration.attributes.get(":sender"));
    if (!isSender(sender)) {
      return yield* Either.left(":sender takes client, server or either.");
    }
    const children = yield* Either.all(
      declaration.children.map(readDeclaration),
    );
    const ofKind = (wanted: string) =>
      children.filter(({ kind }) => kind === wanted);
    const [condition] = ofKind("precondition");
    const [change] = ofKind("effect");
    const single = [condition, change].filter((child) => child !== undefined);
    const declarations = ofKind("field");
    if (declarations.length + single.length !== children.length) {
      return yield* Either.left(
        "A message contains fields, at most one precondition and at most one effect.",
      );
    }
    const fields = yield* Either.all(
      declarations.map((child) => readField(child)),
    );
    const common = {
      name: yield* readName(MessageTypeName, declaration),
      sender,
      fields,
      fieldsSchema: objectSchema(fields),
    };
    const maxPerInstance = yield* numberAttribute(
      declaration,
      ":max-per-instance",
    );
    const precondition = condition && (yield* readPrecondition(condition));
    const effect = change && (yield* readEffect(change));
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

/** Parses `(precondition condition)`. */
function readPrecondition(declaration: Declaration): Read<Condition> {
  return Either.gen(function* () {
    yield* checkAttributes(declaration, []);
    const condition = yield* only("precondition", declaration.children);
    return yield* readCondition(condition);
  });
}

/** Parses a condition: a fact’s name, or an operator applied to conditions or values. */
function readCondition(node: SExpression): Read<Condition> {
  if (node.kind !== "list") {
    return Either.map(readFact(node), (fact) => ({ fact }));
  }
  const [head, ...operands] = node.values;
  const operator = symbol(head);
  switch (operator) {
    case undefined:
      return Either.left("A condition starts with an operator.");
    case "and":
    case "or":
      return operands.length === 0
        ? Either.left(`${operator} takes at least one condition.`)
        : Either.map(Either.all(operands.map(readCondition)), (conditions) =>
            operator === "and" ? { and: conditions } : { or: conditions },
          );
    case "not":
      return Either.flatMap(only(operator, operands), (operand) =>
        Either.map(readCondition(operand), (not) => ({ not })),
      );
    case "elapsed":
      return Either.flatMap(only(operator, operands), (operand) =>
        Either.map(readFact(operand), (fact) => ({ elapsed: { fact } })),
      );
    case "equals":
      return Either.map(
        readPair(operator, operands, readValue, readValue),
        (equals) => ({ equals }),
      );
    case "member":
      return Either.map(
        readPair(operator, operands, readValue, readList),
        (member) => ({ member }),
      );
    case "subset":
      return Either.map(
        readPair(operator, operands, readList, readList),
        (subset) => ({ subset }),
      );
    default:
      return Either.left(
        "A condition is a fact or one of and, or, not, equals, member, subset and elapsed.",
      );
  }
}

function only(
  operator: string,
  [operand, ...rest]: readonly SExpression[],
): Read<SExpression> {
  return operand === undefined || rest.length > 0
    ? Either.left(`${operator} takes one operand.`)
    : Either.right(operand);
}

function readPair<A, B>(
  operator: string,
  [left, right, ...rest]: readonly SExpression[],
  readLeft: (node: SExpression) => Read<A>,
  readRight: (node: SExpression) => Read<B>,
): Read<readonly [A, B]> {
  return left === undefined || right === undefined || rest.length > 0
    ? Either.left(`${operator} compares two values.`)
    : Either.all([readLeft(left), readRight(right)]);
}

function readList(node: SExpression): Read<ListValue> {
  return Either.flatMap(readValue(node), (list) =>
    "participant" in list
      ? Either.left("An agent is not a list.")
      : Either.right(list),
  );
}

/** Parses `(effect ...)`, whose items start or end the instance and set or clear facts. */
function readEffect(
  declaration: Declaration,
): Read<NonNullable<MessageType["effect"]>> {
  return Either.gen(function* () {
    yield* checkAttributes(declaration, []);
    const changes = yield* Either.all(declaration.children.map(readChange));
    // Parentheses keep an item without a fact apart from a fact of that name.
    const changed = changes.map(({ fact, kind }) => fact ?? `(${kind})`);
    if (new Set(changed).size !== changed.length) {
      return yield* Either.left(
        "An effect changes each fact once, and starts or ends the instance once.",
      );
    }
    const starts = changes.some(({ kind }) => kind === "start-instance");
    const ends = changes.some(({ kind }) => kind === "end-instance");
    const clears = changes
      .filter((change) => change.kind === "clear")
      .map(({ fact }) => fact);
    const sets = changes
      .filter((change) => change.kind === "set")
      .map(({ fact, content }) => [fact, content] as const);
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
    if (ends) {
      return starts
        ? { startInstance: true, endInstance: true }
        : { endInstance: true };
    }
    const setFacts = sets.length > 0 ? Object.fromEntries(sets) : undefined;
    return starts
      ? { startInstance: true, setFacts }
      : { clearFacts: clears.length > 0 ? clears : undefined, setFacts };
  });
}

/** One item of an effect. */
type Change =
  | { readonly kind: "start-instance" | "end-instance"; readonly fact?: never }
  | { readonly kind: "clear"; readonly fact: Fact }
  | {
      readonly kind: "set";
      readonly fact: Fact;
      readonly content: FactContent;
    };

/** Parses `(start-instance)`, `(end-instance)`, `(clear fact)`, `(set fact)` or `(set fact ?value)`. */
function readChange(node: SExpression): Read<Change> {
  const [head, name, content, ...rest] =
    node.kind === "list" ? node.values : [];
  const kind = symbol(head);
  if ((kind === "start-instance" || kind === "end-instance") && !name) {
    return Either.right({ kind });
  }
  if (kind === "clear" && !content) {
    return Either.map(readFact(name), (fact) => ({ kind, fact }));
  }
  if (kind === "set" && rest.length === 0) {
    return Either.gen(function* () {
      const fact = yield* readFact(name);
      return {
        kind,
        fact,
        content: content ? yield* readContent(content) : true,
      };
    });
  }
  return Either.left(
    "An effect contains (start-instance), (end-instance), (clear fact), (set fact) and (set fact ?value).",
  );
}

function readContent(node: SExpression): Read<FactContent> {
  return Either.flatMap(readValue(node), (content) =>
    "fact" in content
      ? Either.left("Set a fact to a field, ?sender or ?recipient.")
      : Either.right(content),
  );
}

/** Parses a value: `?sender` and `?recipient` are the message’s agents, any other `?name` is a field, and a bare name is a fact. */
function readValue(node: SExpression): Read<Value> {
  const name = symbol(node);
  if (name === "?sender" || name === "?recipient") {
    return Either.right({
      participant: name === "?sender" ? "sender" : "recipient",
    });
  }
  return name?.startsWith("?")
    ? Either.right({ field: name.slice(1) })
    : Either.map(readFact(node), (fact) => ({ fact }));
}

/** The declaration's name, which must be a valid name. */
function readName<A extends string>(
  schema: Schema.Schema<A, string>,
  { name }: Declaration,
): Read<A> {
  return Either.mapLeft(
    Schema.decodeEither(schema)(name),
    () =>
      "Start each norm, message type, field and fact name with a lowercase letter. Use at most 64 lowercase letters, digits or hyphens.",
  );
}

function readFact(node?: SExpression): Read<Fact> {
  const name = symbol(node);
  return isFact(name) ? Either.right(name) : Either.left("Name a fact here.");
}

/**
 * Parses a `field` declaration: its name, whether it is optional, its
 * description and its shape. A field may not be named `norm`. A field inside
 * a record takes no description, because text rules judge whole fields.
 */
function readField(declaration: Declaration, nested = false): Read<Field> {
  return Either.gen(function* () {
    if (declaration.name === "norm") {
      return yield* Either.left("Give the field a name other than 'norm'.");
    }
    if (nested && declaration.attributes.has(":description")) {
      return yield* Either.left(
        "Describe the field that holds a record, not the fields inside it.",
      );
    }
    return {
      name: yield* readName(Name, declaration),
      optional: yield* booleanAttribute(declaration, ":optional"),
      description: yield* textAttribute(declaration, ":description"),
      ...(yield* readShape(declaration, [":optional", ":description"])),
    };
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
): Read<Shape> {
  return Either.gen(function* () {
    const type = Object.keys(BOUNDS).find(
      (known): known is TypeName =>
        known === symbol(declaration.attributes.get(":type")),
    );
    if (type === undefined) {
      return yield* Either.left(
        ":type takes string, integer, number, boolean, list or record.",
      );
    }
    const children = yield* readChildren(declaration, type);
    const formatted =
      type === "string" || (type === "list" && children.length === 0);
    yield* checkAttributes(declaration, [
      ":type",
      ...also,
      ...BOUNDS[type],
      ...(formatted ? [":format"] : []),
    ]);
    const [low, high] = yield* Either.all(
      BOUNDS[type].map((bound) => numberAttribute(declaration, bound)),
    );
    const names = children.map(({ name }) => name);
    if (!areBounds(type, low, high) || new Set(names).size !== names.length) {
      return yield* Either.left(
        "Field bounds must be ordered; length and item bounds are nonnegative integers; a record's fields have distinct names.",
      );
    }
    switch (type) {
      case "string":
        return {
          type,
          minLength: low,
          maxLength: high,
          format: yield* readFormat(declaration),
        };
      case "integer":
      case "number":
        return { type, minimum: low, maximum: high };
      case "boolean":
        return { type };
      case "list": {
        const [item] = children;
        return {
          type,
          minItems: low,
          maxItems: high,
          format: yield* readFormat(declaration),
          item: item === undefined ? undefined : yield* readShape(item, []),
        };
      }
      case "record":
        return {
          type,
          fields: yield* Either.all(
            children.map((child) => readField(child, true)),
          ),
        };
      default: {
        const exhaustive: never = type;
        return exhaustive;
      }
    }
  });
}

/** Whether the bounds are in order and, for a string or list, whole numbers of zero or more. */
function areBounds(type: TypeName, low?: number, high?: number) {
  const ordered = low === undefined || high === undefined || low <= high;
  const counts = type === "string" || type === "list" ? [low, high] : [];
  return (
    ordered &&
    counts.every(
      (count) => count === undefined || (Number.isInteger(count) && count >= 0),
    )
  );
}

/** Parses the child declarations a type allows: fields in a record, at most one item in a list, and none in any other type. */
function readChildren(
  declaration: Declaration,
  type: TypeName,
): Read<readonly Declaration[]> {
  return Either.flatMap(
    Either.all(declaration.children.map(readDeclaration)),
    (children) => {
      const allowed: Partial<Record<TypeName, string>> = {
        record: "field",
        list: "item",
      };
      const fits =
        children.every(({ kind }) => kind === allowed[type]) &&
        (type !== "list" || children.length <= 1);
      return fits
        ? Either.right(children)
        : Either.left(
            "A record contains fields, a list at most one item, and other fields nothing.",
          );
    },
  );
}

/** Reads `:format`, or undefined if the declaration has none. */
function readFormat(declaration: Declaration): Read<Format | undefined> {
  const format = symbol(declaration.attributes.get(":format"));
  if (!declaration.attributes.has(":format")) {
    return Either.right(undefined);
  }
  return format !== undefined && isFormat(format)
    ? Either.right(format)
    : Either.left(":format takes date, time, date-time or duration.");
}

function isFormat(name: string): name is Format {
  return Object.hasOwn(formats, name);
}

/** Parses a list into a declaration. The first item is the keyword. For `norm`, `message` and `field`, the second item is the name. */
function readDeclaration(node: SExpression): Read<Declaration> {
  if (node.kind !== "list") {
    return Either.left("Expected a parenthesized declaration.");
  }
  const [head, ...tail] = node.values;
  if (head?.kind !== "symbol") {
    return Either.left("A declaration starts with a symbol.");
  }
  const named = ["norm", "message", "field"].includes(head.value);
  const name = named ? symbol(tail[0]) : "";
  if (name === undefined || name.startsWith(":")) {
    return Either.left("The declaration needs a name.");
  }
  return Either.map(
    declarationItems(named ? tail.slice(1) : tail),
    (items): Declaration => ({ kind: head.value, name, ...items }),
  );
}

/** Splits the items after a declaration's name into `:attribute value` pairs and child items. */
function declarationItems(
  items: readonly SExpression[],
): Read<Pick<Declaration, "attributes" | "children">> {
  const attributes = new Map<string, SExpression>();
  const children: SExpression[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item?.kind === "symbol" && item.value.startsWith(":")) {
      const value = items[index + 1];
      if (
        value === undefined ||
        attributes.has(item.value) ||
        (value.kind === "symbol" && value.value.startsWith(":"))
      ) {
        return Either.left(
          "Each attribute needs one value and must appear once.",
        );
      }
      attributes.set(item.value, value);
      index += 1;
    } else if (item !== undefined) {
      children.push(item);
    }
  }
  return Either.right({ attributes, children });
}

/** Fails if the declaration has an attribute outside `allowed`, which catches a misspelled attribute. */
function checkAttributes(
  declaration: Declaration,
  allowed: readonly string[],
): Either.Either<void, string> {
  const unknown = [...declaration.attributes.keys()].find(
    (key) => !allowed.includes(key),
  );
  return unknown === undefined
    ? Either.void
    : Either.left(`Unknown attribute ${unknown}.`);
}

/** Reads a `true` or `false` attribute. A missing attribute is false. */
function booleanAttribute(
  declaration: Declaration,
  key: string,
): Read<boolean> {
  const node = declaration.attributes.get(key);
  const value = symbol(node);
  if (node === undefined || value === "false") {
    return Either.right(false);
  }
  return value === "true"
    ? Either.right(true)
    : Either.left(`${key} takes true or false.`);
}

/** Reads a number attribute, or undefined if it is missing. */
function numberAttribute(
  declaration: Declaration,
  key: string,
): Read<number | undefined> {
  const node = declaration.attributes.get(key);
  if (node === undefined) {
    return Either.right(undefined);
  }
  const text = symbol(node);
  const value =
    text !== undefined && NUMBER.test(text) ? Number(text) : Number.NaN;
  return Number.isFinite(value)
    ? Either.right(value)
    : Either.left(`${key} takes a finite number.`);
}

/** Reads a quoted-string attribute, or undefined if it is missing. */
function textAttribute(
  declaration: Declaration,
  key: string,
): Read<string | undefined> {
  const node = declaration.attributes.get(key);
  return node === undefined || node.kind === "string"
    ? Either.right(node?.value)
    : Either.left(`${key} takes a quoted string.`);
}

/** Returns the node's text if it is a symbol. */
function symbol(node?: SExpression): string | undefined {
  return node?.kind === "symbol" ? node.value : undefined;
}

/**
 * Parses `text` into its top-level expressions: parenthesized lists, strings
 * quoted with JSON escaping, and symbols, which are any other run of
 * characters.
 *
 * A `;` starts a comment that runs to the end of the line.
 */
function readSExpressions(text: string): Read<readonly SExpression[]> {
  const roots: SExpression[] = [];
  const stack: SExpression[][] = [roots];
  const tokens = /\s+|;[^\r\n]*|[()]|"(?:[^"\\]|\\[\s\S])*"|[^\s();"]+/uy;
  let offset = 0;
  while (offset < text.length) {
    tokens.lastIndex = offset;
    const token = tokens.exec(text)?.[0];
    const refusal =
      token === undefined
        ? "Expected a complete token."
        : acceptToken(token, stack);
    if (refusal !== undefined) {
      return Either.left(`${refusal} Offset ${offset}.`);
    }
    offset = tokens.lastIndex;
  }
  return stack.length === 1
    ? Either.right(roots)
    : Either.left(`An opening parenthesis is not closed. Offset ${offset}.`);
}

/** Adds one token to the innermost open list, skipping whitespace and allowed comments. Returns an error message if the token is not acceptable. */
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
  const value = Either.getOrUndefined(
    Either.try((): unknown => JSON.parse(token)),
  );
  if (typeof value !== "string") {
    return "Use JSON escaping inside quoted strings.";
  }
  if (/\p{Surrogate}/u.test(value)) {
    return "Expected a well-formed Unicode string.";
  }
  parent.push({ kind: "string", value });
  return undefined;
}
