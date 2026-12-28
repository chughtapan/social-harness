/** @file Loads server norms, defines plain text and publishes the norms skill. */

import { Config, Effect, Either, Schema } from "effect";
import { MessageTypeName, type Norm, NormName } from "./norm.js";
import { parseNorm } from "./parser.js";

<<<<<<< HEAD
/** Parses one norm from its source text. */
export { parseNorm };
=======
/** The server parses each norm when it loads the deployment directory. */
export { parseNorm } from "./parser.js";

/** Both adapters serve the same norms skill. */
export { type NormsSkill, normsSkill } from "./skill.js";
>>>>>>> origin/main

/** Agents identify a message type by its norm and its name within that norm. */
export { MessageTypeRef, type Norm, type NormName } from "./norm.js";

/** Checks the content after parsing has separated `norm` and `type`. */
export { fieldViolations } from "./fields.js";

/** Check the sequence before applying a message to the active instance. */
export {
  findMessageType,
  type Instance,
  type ParsedMessage,
  parseMessage,
  sequenceViolations,
  updateInstance,
} from "./instance.js";

/** Each `say` starts and ends its own instance. */
export const MESSAGE_NORM: Norm = {
  name: NormName.make("message"),
  description: "Either agent can send a text message.",
  messageTypes: [
    {
      name: MessageTypeName.make("say"),
      sender: "either",
      fieldsSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      effect: { startInstance: true, endInstance: true },
    },
  ],
};

const Say = Schema.Struct({
  norm: Schema.Literal("message"),
  type: Schema.Literal("say"),
  text: Schema.String,
});
type Say = typeof Say.Type;

/** Rejects extra fields even when the message includes `text`. */
export const isSay = Schema.is(Say, { onExcessProperty: "error" });

const normEnvironment = Config.all({
  /** Enables the built-in `message` norm by default. */
  SHARNESS_PLAIN_TEXT: Config.boolean("SHARNESS_PLAIN_TEXT").pipe(
    Config.withDefault(true),
  ),
});

/**
 * A deployment can disable the built-in `message` norm.
 *
 * @category Norm variables
 */
type NormVariables = Config.Config.Success<typeof normEnvironment>;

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

/** The name and description match the front matter in the full skill text. */
export interface NormsSkill {
  readonly name: string;
  readonly description: string;
  readonly text: string;
}

/**
 * Parses the supplied texts and includes the built-in norm when
 * `SHARNESS_PLAIN_TEXT` is on. Rejects invalid norms, duplicate names
 * and an empty set of norms.
 */
export const serverNorms = Effect.fn("serverNorms")(function* (
  texts: ReadonlyMap<string, string>,
) {
  const variables: NormVariables = yield* normEnvironment;
  const builtIn = variables.SHARNESS_PLAIN_TEXT ? [MESSAGE_NORM] : [];
  const checked = Either.gen(function* () {
    const parsed = yield* Either.all([...texts].map(parseFile));
    const norms: readonly Norm[] = [...builtIn, ...parsed];
    if (norms.length === 0) {
      return yield* Either.left("there is no norm");
    }
    const names = norms.map((norm) => norm.name);
    const repeated = names.find((name, index) => names.indexOf(name) !== index);
    if (repeated !== undefined) {
      return yield* Either.left(`two norms are named ${repeated}`);
    }
    return norms;
  });
  return yield* Either.mapLeft(
    checked,
    (reason) => `The norms are invalid: ${reason}`,
  );
});

/** Publishes each norm as JSON under its name, including message comments. */
export function normsSkill(norms: readonly Norm[]): NormsSkill {
  const normSections = norms.map(({ name, description, messageTypes }) => {
    const norm = JSON.stringify({ name, description, messageTypes }, null, 2);
    return `## ${name}\n\n\`\`\`json\n${norm}\n\`\`\``;
  });
  const text = [SKILL_INTRODUCTION, ...normSections].join("\n\n");
  return { name: SKILL_NAME, description: SKILL_DESCRIPTION, text };
}

/** Wraps plain text in the fields of the built-in `message` norm. */
export function say(text: string): Say {
  return { norm: "message", type: "say", text };
}

function parseFile([file, text]: readonly [string, string]) {
  return Either.mapLeft(parseNorm(text), (reason) => `${file}: ${reason}`);
}
