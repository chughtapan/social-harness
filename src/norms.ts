/** @file Published norms, the facts held by an instance and the schemas for message fields. */
import { Ajv } from "ajv";
import { type Brand, Either, type JSONSchema, Predicate, Schema } from "effect";
import { type Message, senderRole } from "./messages.js";
import {
  compileDocuments,
  type Context,
  definitionOf,
  type Facts,
  following,
  FORMATS,
  hasFormat,
  judgedFields,
  type MessageType,
  type MessageTypeName,
  messageTypeName,
  nextFacts,
  opening,
  unmet,
} from "./norms/compiler.js";

const validator = new Ajv({
  allErrors: true,
  ownProperties: true,
  addUsedSchema: false,
});
for (const format of FORMATS) {
  validator.addFormat(format, (text: string) => hasFormat(text, format));
}

const fieldsSchema = Schema.declare<JSONSchema.JsonSchema7Object>(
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

const normName = Schema.NonEmptyString.pipe(Schema.brand("NormName"));
/** Decode the message type in monitoring settings and events. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- Monitoring decodes the message type of stored messages and of its settings.
export const messageTypeRef = Schema.Struct({
  norm: normName,
  type: messageTypeName,
});
/** @category Norm definition */
type NormName = Brand.Branded<string, "NormName">;

/**
 * Names one message type of one norm.
 *
 * @category Norm definition
 */
export interface MessageTypeRef {
  readonly norm: NormName;
  readonly type: MessageTypeName;
}

const messageType: Schema.Schema<MessageType> = Schema.Union(
  Schema.Struct({ ...opening, fieldsSchema }),
  Schema.Struct({ ...following, fieldsSchema }),
);
const norm = Schema.Struct({
  name: normName,
  description: Schema.String,
  messageTypes: Schema.Record({ key: messageTypeName, value: messageType }),
});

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

interface PublishedMessageType {
  readonly name: MessageTypeName;
  readonly definition: MessageType;
}

/** @category Instances */
interface NewInstance {
  readonly state: "new";
  readonly norm: Norm;
}

/** @category Instances */
interface ActiveInstance {
  readonly state: "active";
  readonly norm: Norm;
  readonly facts: Facts;
  /** How many messages of each type the instance has accepted. */
  readonly messageCounts: ReadonlyMap<MessageTypeName, number>;
}

/** @category Instances */
interface EndedInstance {
  readonly state: "ended";
  readonly norm: Norm;
}

/**
 * One execution of a norm.
 *
 * @category Instances
 */
export type Instance = NewInstance | ActiveInstance | EndedInstance;

/** @category Instances */
interface TransitionAcceptedResult {
  readonly type: "accepted";
  readonly instance: Instance;
}

/** @category Instances */
interface TransitionRejectedResult {
  readonly type: "rejected";
  readonly feedback: readonly string[];
}

/** @category Instances */
type TransitionResult = TransitionAcceptedResult | TransitionRejectedResult;

const decode = Schema.decodeUnknownEither(norm, { onExcessProperty: "error" });

/** The built-in text exchange used by the default PAP deployment. */
export const messageNorm = Either.getOrThrow(
  compileDefinitions([
    `(norm message :description "Either agent can send a text message.")
(message say :sender either
  (field text :type string)
  (effect (start-instance) (end-instance)))`,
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
            rules.set(`${declaration.name}.${form.name}`, fields);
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
 * The timestamp is when the message is checked, in Unix milliseconds.
 * A starting message requires a new instance.
 * Acceptance returns the updated instance.
 * Rejection returns feedback explaining what the norm requires.
 *
 * @category Instances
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
  const published = messageTypeOf(instance.norm, type);
  if (!published) {
    return reject(`Use a published message type for ${instance.norm.name}.`);
  }
  const { definition } = published;
  const feedback = fieldErrors(definition, content);
  if (feedback.length > 0) {
    return { type: "rejected", feedback };
  }
  const context = contextOf(instance, message, timestamp);
  const { sender } = context;
  if (definition.sender !== "either" && definition.sender !== sender) {
    return reject(`The ${sender} may not send this message type.`);
  }
  const starts = definition.effect?.startInstance === true;
  if (starts && instance.state !== "new") {
    return reject(`A new ${instance.norm.name} instance is required.`);
  }
  if (!starts && instance.state !== "active") {
    return reject(`Start a ${instance.norm.name} instance first.`);
  }
  const problems = instanceErrors(instance, published, context);
  if (problems.length > 0) {
    return { type: "rejected", feedback: problems };
  }
  return {
    type: "accepted",
    instance: nextInstance(instance, published, context),
  };
}

/** Restore an allowed message without repeating the firewall check. */
export function applyAllowed(
  instance: Instance,
  message: Message,
  timestamp: number,
): Instance {
  const published = messageTypeOf(instance.norm, message.fields.type);
  if (!published) {
    return instance;
  }
  return nextInstance(
    instance,
    published,
    contextOf(instance, message, timestamp),
  );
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
        try: () => validator.compile(type.fieldsSchema),
        catch: (error) => String(error),
      });
    }
    return result;
  });
}

/** Only published message types can be used in a conversation. */
function messageTypeOf(norm: Norm, name: unknown) {
  if (
    !Schema.is(messageTypeName)(name) ||
    !Object.hasOwn(norm.messageTypes, name)
  ) {
    return undefined;
  }
  const definition = norm.messageTypes[name];
  return definition && { name, definition };
}

/** The schema describes the content after the adapter supplies the norm and type. */
function fieldErrors(
  type: MessageType,
  content: Readonly<Record<string, unknown>>,
) {
  const validate = validator.compile(type.fieldsSchema);
  if (validate(content)) {
    return [];
  }
  return (validate.errors ?? []).map((error) =>
    error.keyword === "additionalProperties"
      ? `Unexpected field ${error.instancePath}/${String(error.params.additionalProperty)}.`
      : validator.errorsText([error], { dataVar: "fields" }),
  );
}

/** The limit and the parts of the precondition that the message does not meet. */
function instanceErrors(
  instance: Instance,
  { name, definition }: PublishedMessageType,
  context: Context,
): readonly string[] {
  if (instance.state !== "active") {
    return [];
  }
  const { maxPerInstance, precondition } = definition;
  const count = instance.messageCounts.get(name) ?? 0;
  if (maxPerInstance !== undefined && count >= maxPerInstance) {
    return [
      `This instance allows at most ${maxPerInstance} messages of this type.`,
    ];
  }
  return precondition === undefined ? [] : unmet(precondition, context);
}

function nextInstance(
  instance: Instance,
  { name, definition }: PublishedMessageType,
  context: Context,
): ActiveInstance | EndedInstance {
  const { norm } = instance;
  const { effect } = definition;
  if (effect?.endInstance) {
    return { norm, state: "ended" };
  }
  const facts = nextFacts(context, effect);
  const messageCounts = new Map(
    instance.state === "active" ? instance.messageCounts : [],
  );
  messageCounts.set(name, (messageCounts.get(name) ?? 0) + 1);
  return { norm, state: "active", facts, messageCounts };
}

/** What a precondition or effect reads. Only an active instance has facts. */
function contextOf(
  instance: Instance,
  { sender, fields }: Message,
  timestamp: number,
): Context {
  const facts =
    instance.state === "active" ? instance.facts : new Map<never, never>();
  return { sender: senderRole(sender), fields, facts, timestamp };
}

function reject(reason: string): TransitionRejectedResult {
  return { type: "rejected", feedback: [reason] };
}
