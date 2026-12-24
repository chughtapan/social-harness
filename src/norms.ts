/** @file Published norms, the facts held by an instance and the schemas for message fields. */
import { Ajv } from "ajv";
import formats, { type FormatsPlugin } from "ajv-formats";
import { Either, type JSONSchema, Order, Predicate, Schema } from "effect";
import type { Message } from "./messages.js";

/** The hosted endpoints consume the compiler and the Lisp wire format. */
export {
  ACT_SYNTAX,
  actObject,
  compileNorms,
  normDocument,
  type Norms,
  readAct,
  type Role,
  type TextRule,
  writeAct,
} from "./norms/hosted.js";

const validator = makeValidator(formats);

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
const common = {
  senders: Schema.NonEmptyArray(Schema.Literal("client", "server")),
  fields,
};
const yes = Schema.Literal(true);
const no = Schema.Literal(false);
const messageType = Schema.Union(
  Schema.Struct({ ...common, starts: yes, ends: no, sets: facts }),
  Schema.Struct({
    ...common,
    starts: no,
    ends: no,
    when: facts,
    clears: facts,
    sets: facts,
  }),
  Schema.Struct({ ...common, starts: no, ends: yes, when: facts }),
  Schema.Struct({ ...common, starts: yes, ends: yes }),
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

interface ActiveInstance {
  readonly state: "active";
  readonly norm: Norm;
  readonly facts: typeof facts.Type;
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
  readDefinition({
    name: "message",
    description: "Either agent can send a text message.",
    messageTypes: {
      say: {
        senders: ["client", "server"],
        starts: true,
        ends: true,
        fields: {
          type: "object",
          properties: { text: { type: "string", minLength: 1 } },
          required: ["text"],
          additionalProperties: false,
        },
      },
    },
  }),
);

/**
 * Checks a message against an instance of its norm.
 * A starting message requires a new instance.
 * Acceptance returns the updated instance.
 * Rejection returns feedback explaining what the norm requires.
 */
export function transition(
  instance: Instance,
  message: Message,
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
  return advance(
    instance,
    definition,
    message.sender === "server" ? "server" : "client",
  );
}

/** Restore only the facts from an allowed message, without rechecking its content. */
export function applyAllowed(instance: Instance, message: Message): Instance {
  const type = messageTypeOf(instance.norm, message.fields.type);
  return type === undefined ? instance : nextInstance(instance, type);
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
    const problem = sequenceError(result, types);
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
    validator.errorsText([error], { dataVar: "fields" }),
  );
}

/** Reuse the runtime transitions to find a complete exchange and the facts it can establish. */
function sequenceError(norm: Norm, types: readonly MessageType[]) {
  const missing = new Set(
    types.flatMap((type) => {
      if (type.starts) {
        return [];
      }
      return type.ends ? type.when : [...type.when, ...type.clears];
    }),
  );
  // A set of facts has the same possible moves however the instance reached it.
  const states = new Map<string, Instance>([["new", { state: "new", norm }]]);
  let complete = false;
  for (const current of states.values()) {
    for (const type of types) {
      const next = advance(current, type, type.senders[0]);
      if (next.type === "rejected") {
        continue;
      }
      if (next.instance.state === "ended") {
        complete = true;
      } else {
        const active = [...next.instance.facts].sort(Order.string);
        active.forEach((value) => missing.delete(value));
        states.set(JSON.stringify(active), next.instance);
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

/** Check the sender and facts before computing the next instance. */
function advance(
  instance: Instance,
  type: MessageType,
  sender: "client" | "server",
) {
  if (!type.senders.includes(sender)) {
    return reject(`The ${sender} may not send this message type.`);
  }
  const { norm } = instance;
  if (type.starts && instance.state !== "new") {
    return reject(`A new ${norm.name} instance is required.`);
  }
  if (!type.starts && instance.state !== "active") {
    return reject(`Start a ${norm.name} instance first.`);
  }
  const current = instance.state === "active" ? instance.facts : [];
  if (!type.starts) {
    const missing = type.when.filter((value) => !current.includes(value));
    if (missing.length > 0) {
      return reject(`This message requires ${missing.join(", ")}.`);
    }
  }
  return { type: "accepted", instance: nextInstance(instance, type) } as const;
}

function nextInstance(
  instance: Instance,
  type: MessageType,
): ActiveInstance | EndedInstance {
  const { norm } = instance;
  if (type.ends) {
    return { norm, state: "ended" };
  }
  const before = instance.state === "active" ? instance.facts : [];
  return { norm, state: "active", facts: nextFacts(before, type) };
}

function reject(reason: string): TransitionRejectedResult {
  return { type: "rejected", feedback: [reason] };
}

/** Clears precede sets. A fact that is already set is still a single fact. */
function nextFacts(
  before: typeof facts.Type,
  message: Extract<MessageType, { ends: false }>,
) {
  if (message.starts) {
    return [...new Set(message.sets)];
  }
  return [
    ...new Set([
      ...before.filter((value) => !message.clears.includes(value)),
      ...message.sets,
    ]),
  ];
}

/** Ajv-formats publishes a CommonJS function with a default export. */
function makeValidator(plugin: FormatsPlugin | { default: FormatsPlugin }) {
  const install = typeof plugin === "function" ? plugin : plugin.default;
  return install(new Ajv({ ownProperties: true, addUsedSchema: false }), [
    "date",
    "time",
    "date-time",
    "duration",
  ]);
}
