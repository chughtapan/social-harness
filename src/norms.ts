/** @file Published norms, the facts held by an instance and the schemas for message fields. */
import { Ajv } from "ajv";
import { Either, type JSONSchema, Order, Predicate, Schema } from "effect";
import { type Message, senderRole } from "./messages.js";
import {
  compileDocuments,
  definitionOf,
  FORMATS,
  hasFormat,
  isSatisfied,
  judgedFields,
} from "./norms/compiler.js";

const validator = new Ajv({
  allErrors: true,
  ownProperties: true,
  addUsedSchema: false,
});
for (const format of FORMATS) {
  validator.addFormat(format, (text: string) => hasFormat(text, format));
}

const fields = Schema.declare<JSONSchema.JsonSchema7Object>(
  (input): input is JSONSchema.JsonSchema7Object => {
    if (!Predicate.isRecord(input) || input.type !== "object") {
      return false;
    }
    return (
      Predicate.isRecord(input.properties) &&
      Array.isArray(input.required) &&
      input.$async === undefined
    );
  },
);

const fact = Schema.NonEmptyString.pipe(Schema.brand("Fact"));
const facts = Schema.Array(fact);
const messageTypeName = Schema.NonEmptyString.pipe(
  Schema.brand("MessageTypeName"),
);
const normName = Schema.NonEmptyString.pipe(Schema.brand("NormName"));
/** Names one message type of one norm. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- Monitoring decodes the message type of stored messages and of its settings.
export const messageTypeRef = Schema.Struct({
  norm: normName,
  type: messageTypeName,
});
const roles = Schema.NonEmptyArray(Schema.Literal("client", "server"));
const delay = Schema.Struct({ fact, secondsField: Schema.NonEmptyString });
const relation = Schema.Struct({
  field: Schema.NonEmptyString,
  operator: Schema.Literal("equals", "member", "subset"),
  source: Schema.Union(
    Schema.Struct({ type: messageTypeName, field: Schema.NonEmptyString }),
    Schema.Struct({ fact, field: Schema.NonEmptyString }),
  ),
});
const yes = Schema.Literal(true);
const no = Schema.Literal(false);
const initial = { fields, starts: yes, senders: roles };
const followUp = {
  fields,
  starts: no,
  senders: Schema.Union(roles, Schema.Struct({ recipientOf: fact })),
  when: facts,
  max: Schema.optional(Schema.Int.pipe(Schema.positive())),
  after: Schema.optional(delay),
  relations: Schema.optional(Schema.Array(relation)),
};
const messageType = Schema.Union(
  Schema.Struct({ ...initial, ends: no, sets: facts }),
  Schema.Struct({ ...followUp, ends: no, clears: facts, sets: facts }),
  Schema.Struct({ ...followUp, ends: yes }),
  Schema.Struct({ ...initial, ends: yes }),
);
const norm = Schema.Struct({
  name: normName,
  description: Schema.String,
  messageTypes: Schema.Record({ key: messageTypeName, value: messageType }),
});

/** A norm describes how agents exchange messages. */
export type Norm = typeof norm.Type;
/** The sender, field and sequence constraints for one type of message. */
type MessageType = typeof messageType.Type;

interface NewInstance {
  readonly state: "new";
  readonly norm: Norm;
}

interface PreviousMessage {
  readonly fromServer: boolean;
  readonly fields: Message["fields"];
  readonly timestamp: number;
  readonly count: number;
}

interface ActiveInstance {
  readonly state: "active";
  readonly norm: Norm;
  readonly facts: typeof facts.Type;
  readonly setters: ReadonlyMap<typeof fact.Type, PreviousMessage>;
  readonly latest: ReadonlyMap<string, PreviousMessage>;
}

interface EndedInstance {
  readonly state: "ended";
  readonly norm: Norm;
}

/** One execution of a norm. */
export type Instance = NewInstance | ActiveInstance | EndedInstance;

interface TransitionAcceptedResult {
  readonly type: "accepted";
  readonly instance: Instance;
}

interface TransitionRejectedResult {
  readonly type: "rejected";
  readonly feedback: readonly string[];
}

type TransitionResult = TransitionAcceptedResult | TransitionRejectedResult;

const decode = Schema.decodeUnknownEither(norm, { onExcessProperty: "error" });

/** The built-in text exchange used by the default PAP deployment. */
export const messageNorm = Either.getOrThrow(
  compileDefinitions([
    `(norm message :description "Either agent can send a text message.")
(message say :by (client server) :starts true :ends true
  (field text :type string))`,
  ]),
);

/** The server’s published norms and their content checks. */
export type Norms = typeof messageNorm;

/** Compile each published message type, its field schema and its text rules once. */
export function compileDefinitions(documents: readonly string[]) {
  return Either.gen(function* () {
    const declarations = yield* compileDocuments(documents);
    const rules = new Map<string, ReturnType<typeof judgedFields>>();
    const published = yield* Either.all(
      declarations.map((declaration) => {
        for (const form of declaration.forms) {
          const fields = judgedFields(declaration.name, form);
          if (fields.length > 0) {
            rules.set(`${declaration.name}.${form.performative}`, fields);
          }
        }
        return Either.map(
          readDefinition(definitionOf(declaration)),
          (norm) => ({
            ...norm,
            document: declaration.document,
          }),
        );
      }),
    );
    return {
      published,
      hasTextRules: rules.size > 0,
      rulesFor: ({ fields }: Message) => {
        const key = `${String(fields.norm)}.${String(fields.type)}`;
        return (
          rules.get(key)?.filter(({ field }) => Object.hasOwn(fields, field)) ??
          []
        );
      },
    };
  });
}

/**
 * Checks a message against an instance of its norm.
 * A starting message requires a new instance.
 * Acceptance returns the updated instance.
 * Rejection returns feedback explaining what the norm requires.
 */
export function transition(
  instance: Instance,
  message: Message,
  timestamp: number,
): TransitionResult {
  const { norm, type, ...content } = message.fields;
  if (norm !== instance.norm.name) {
    return reject(`Use the ${instance.norm.name} norm.`);
  }
  const definition = messageTypeOf(instance.norm, type);
  if (definition === undefined) {
    return reject(`Use a published message type for ${instance.norm.name}.`);
  }
  const feedback = fieldErrors(definition, content);
  if (feedback.length > 0) {
    return { type: "rejected", feedback };
  }
  const sender = senderRole(message.sender);
  const { senders } = definition;
  if (!("recipientOf" in senders) && !senders.includes(sender)) {
    return reject(`The ${sender} may not send this message type.`);
  }
  if (definition.starts) {
    if (instance.state !== "new") {
      return reject(`A new ${instance.norm.name} instance is required.`);
    }
  } else {
    if (instance.state !== "active") {
      return reject(`Start a ${instance.norm.name} instance first.`);
    }
    const problem = followUpError(instance, definition, message, timestamp);
    if (problem !== undefined) {
      return reject(problem);
    }
  }
  return {
    type: "accepted",
    instance: nextInstance(instance, definition, message, timestamp),
  };
}

/** Restore an allowed message without repeating the firewall check. */
export function applyAllowed(
  instance: Instance,
  message: Message,
  timestamp: number,
): Instance {
  const type = messageTypeOf(instance.norm, message.fields.type);
  return type === undefined
    ? instance
    : nextInstance(instance, type, message, timestamp);
}

/** Validate the published definition and compile the field schemas before accepting traffic. */
function readDefinition(input: unknown): Either.Either<Norm, string> {
  return Either.gen(function* () {
    const result = yield* decode(input).pipe(
      Either.mapLeft((error) => error.message),
    );
    const types: MessageType[] = Object.values(result.messageTypes);
    for (const type of types) {
      yield* Either.try({
        try: () => validator.compile(type.fields),
        catch: (error) => String(error),
      });
    }
    const problem = sequenceError(types);
    if (problem !== undefined) {
      return yield* Either.left(problem);
    }
    return result;
  });
}

/** Only published message types can be used in a conversation. */
function messageTypeOf(norm: Norm, name: unknown) {
  return Schema.is(messageTypeName)(name) &&
    Object.hasOwn(norm.messageTypes, name)
    ? norm.messageTypes[name]
    : undefined;
}

/** The schema describes the content after the adapter supplies the norm and type. */
function fieldErrors(
  type: MessageType,
  content: Readonly<Record<string, unknown>>,
) {
  const validate = validator.compile(type.fields);
  if (validate(content)) {
    return [];
  }
  return (validate.errors ?? []).map((error) =>
    error.keyword === "additionalProperties"
      ? `Unexpected field ${error.instancePath}/${String(error.params.additionalProperty)}.`
      : validator.errorsText([error], { dataVar: "fields" }),
  );
}

/** Check which facts are reachable from a starting message. */
function sequenceError(types: readonly MessageType[]) {
  const missing = new Set(
    types.flatMap((type) => {
      if (type.starts) {
        return [];
      }
      return type.ends ? type.when : [...type.when, ...type.clears];
    }),
  );
  const states = new Map<
    string,
    ReadonlyMap<typeof fact.Type, boolean> | undefined
  >([["new", undefined]]);
  let complete = false;
  for (const current of states.values()) {
    for (const type of types) {
      const enabled = type.starts
        ? current === undefined
        : current !== undefined && type.when.every((name) => current.has(name));
      if (!enabled) {
        continue;
      }
      if (type.ends) {
        complete = true;
      } else {
        const active = nextFacts(type, true, current);
        const names = [...active.keys()].sort(Order.string);
        names.forEach((value) => missing.delete(value));
        states.set(JSON.stringify(names), active);
      }
      if (complete && missing.size === 0) {
        return undefined;
      }
    }
  }
  if (missing.size > 0) {
    return `No earlier message can set ${[...missing].join(", ")}.`;
  }
  return "A norm needs a sequence that starts and ends an instance.";
}

function followUpError(
  instance: ActiveInstance,
  type: Extract<MessageType, { starts: false }>,
  message: Message,
  timestamp: number,
) {
  const missing = type.when.filter((value) => !instance.setters.has(value));
  if (missing.length > 0) {
    return `This message requires ${missing.join(", ")}.`;
  }
  if ("recipientOf" in type.senders) {
    const setter = instance.setters.get(type.senders.recipientOf);
    if (!setter || setter.fromServer === (message.sender === "server")) {
      return `Only the recipient of the message that set ${type.senders.recipientOf} may reply.`;
    }
  }
  if (type.max !== undefined) {
    const previous = instance.latest.get(String(message.fields.type));
    if (previous !== undefined && previous.count >= type.max) {
      return `This instance allows at most ${type.max} messages of this type.`;
    }
  }
  if (
    type.after !== undefined &&
    pendingDelay(instance, type.after, timestamp)
  ) {
    return `Wait the number of seconds in ${type.after.secondsField} before sending this message.`;
  }
  const failed = type.relations?.find(
    (rule) => !matches(instance, message, rule),
  );
  if (failed) {
    return `The field ${failed.field} must satisfy ${failed.operator} against ${failed.source.field}.`;
  }
  return undefined;
}

function nextInstance(
  instance: Instance,
  type: MessageType,
  message: Message,
  timestamp: number,
): ActiveInstance | EndedInstance {
  const { norm } = instance;
  if (type.ends) {
    return { norm, state: "ended" };
  }
  const previous = instance.state === "active" ? instance : undefined;
  const latest = new Map(previous?.latest);
  const key = String(message.fields.type);
  const record = {
    fromServer: message.sender === "server",
    fields: message.fields,
    timestamp,
    count: (latest.get(key)?.count ?? 0) + 1,
  };
  latest.set(key, record);
  const setters = nextFacts(type, record, previous?.setters);
  return {
    norm,
    state: "active",
    get facts() {
      return [...setters.keys()];
    },
    latest,
    setters,
  };
}

/** A relation compares one field with the message that set a fact or the latest of a type. */
function matches(
  instance: ActiveInstance,
  message: Message,
  { field, operator, source }: typeof relation.Type,
) {
  const earlier =
    "fact" in source
      ? instance.setters.get(source.fact)
      : instance.latest.get(source.type);
  const expected = earlier?.fields[source.field];
  const actual = message.fields[field];
  return (
    actual !== undefined &&
    expected !== undefined &&
    isSatisfied(operator, actual, expected)
  );
}

function pendingDelay(
  instance: ActiveInstance,
  after: typeof delay.Type,
  now: number,
) {
  const setter = instance.setters.get(after.fact);
  const seconds = setter?.fields[after.secondsField];
  return (
    !setter ||
    typeof seconds !== "number" ||
    now < setter.timestamp + seconds * 1000
  );
}

function reject(reason: string): TransitionRejectedResult {
  return { type: "rejected", feedback: [reason] };
}

/** Clears precede sets. A fact that is already set is still a single fact. */
function nextFacts<A>(
  type: Extract<MessageType, { ends: false }>,
  value: A,
  before?: ReadonlyMap<typeof fact.Type, A>,
) {
  const current = new Map(before);
  if (!type.starts) {
    for (const name of type.clears) {
      current.delete(name);
    }
  }
  for (const name of type.sets) {
    current.set(name, value);
  }
  return current;
}
