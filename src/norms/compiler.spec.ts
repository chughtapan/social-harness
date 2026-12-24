/** @file A norm document compiles to the norm it declares, one that declares something its grammar lacks compiles to nothing, and several documents compile to a server's norms. */

import { FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { scopedLive as it } from "@effect/vitest";
import { Effect, Either, FastCheck as fc } from "effect";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it as vitestIt } from "vitest";
import { compileDefinitions } from "../norms.js";

const shipped = fileURLToPath(
  new URL("../../examples/meetings/", import.meta.url),
);

/** Whether a document compiles to nothing. */
const refused = (document: string) =>
  Either.match(compileDefinitions([document]), {
    onLeft: () => true,
    onRight: () => false,
  });

const fieldTypes = {
  string: ":type string :min-length 1",
  integer: ":type integer :maximum 9",
  list: ":type list :max-items 2",
} as const;

/** The fields of a message's form: distinct names, each with a type and whether it is optional. */
const fields = fc.uniqueArray(
  fc.record({
    name: fc
      .stringMatching(/^[a-z][a-z0-9-]{0,7}$/u)
      .filter((name) => name !== "norm" && name !== "type"),
    type: fc.constantFrom<keyof typeof fieldTypes>("string", "integer", "list"),
    optional: fc.boolean(),
  }),
  { selector: (field) => field.name, maxLength: 4 },
);

type Fields =
  typeof fields extends fc.Arbitrary<infer Generated> ? Generated : never;

/** Text spliced into the declaration each key names. */
type Splices = Partial<Record<"norm" | "open" | "field" | "close", string>>;

/**
 * A document of one norm: `open` starts an instance with the given fields and
 * `close` ends it. Each of `extra` is spliced into the declaration it names.
 */
function document(declared: Fields, extra: Splices = {}) {
  const lines = declared.map(
    ({ name, type, optional }) =>
      `  (field ${name} ${fieldTypes[type]}${optional ? " :optional true" : ""}${extra.field ?? ""})`,
  );
  return [
    `(norm sample${extra.norm ?? ""})`,
    `(message open :sender client${extra.open ?? ""}`,
    ...lines,
    "  (effect (start-instance) (set begun)))",
    "(message close :sender either",
    `  (precondition begun) (effect (end-instance))${extra.close ?? ""})`,
  ].join("\n");
}

it("compiles every shipped norm document to the norm its file is named for", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const files = (yield* fs.readDirectory(shipped)).filter((file) =>
      file.endsWith(".lisp"),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const document = yield* fs.readFileString(join(shipped, file));
      expect(compileDefinitions([document])).toMatchObject(
        Either.right({
          published: [{ name: file.replace(/\.lisp$/u, ""), document }],
        }),
      );
    }
  }).pipe(Effect.provide(NodeContext.layer)));

vitestIt(
  "compiles a document to a norm with that document and a form requiring exactly the fields not marked optional",
  () => {
    fc.assert(
      fc.property(fields, (declared) => {
        const text = document(declared);
        const norm = Either.getOrThrow(compileDefinitions([text])).published[0];
        expect(norm?.document).toBe(text);
        expect(
          Object.values(norm?.messageTypes ?? {})[0]?.fieldsSchema,
        ).toMatchObject({
          required: declared.filter((f) => !f.optional).map((f) => f.name),
          additionalProperties: false,
        });
      }),
    );
  },
);

vitestIt.each<keyof Splices>(["norm", "open", "field", "close"])(
  "refuses a document whose %s declaration has an attribute it does not take",
  (declaration) => {
    expect(
      refused(
        document([{ name: "topic", type: "string", optional: false }], {
          [declaration]: " :unheard x",
        }),
      ),
    ).toBe(true);
  },
);

vitestIt.each([
  ["a known format on a string", "string", " :format date", false],
  ["an unknown format", "string", " :format weekday", true],
  ["a format on a list", "list", " :format date-time", false],
  ["a format on an integer", "integer", " :format date", true],
] as const)(
  "for %s, refuses the document: %s %s %s",
  (...[, type, field, expected]) => {
    expect(
      refused(document([{ name: "topic", type, optional: false }], { field })),
    ).toBe(expected);
  },
);

vitestIt.each([
  ["a record of fields", ":type record (field day :type string)", false],
  [
    "a list of records",
    ":type list (item :type record (field day :type string))",
    false,
  ],
  ["a number and a boolean item", ":type list (item :type boolean)", false],
  [
    "a description inside a record",
    ':type record (field day :type string :description "A day.")',
    true,
  ],
  [
    "two fields of one name in a record",
    ":type record (field day :type string) (field day :type string)",
    true,
  ],
  [
    "two items in a list",
    ":type list (item :type string) (item :type string)",
    true,
  ],
  [
    "a format beside an item",
    ":type list :format date (item :type string)",
    true,
  ],
  ["a field inside a string", ":type string (field day :type string)", true],
] as const)(
  "for %s, refuses the document: %s %s",
  (...[, declared, expected]) => {
    expect(
      refused(
        `(norm sample)\n(message open :sender client (field topic ${declared}) (effect (start-instance) (end-instance)))`,
      ),
    ).toBe(expected);
  },
);

/** A norm that uses each condition, with a fact of each type of value. */
const conditions = `(norm conditions)
(message hold :sender client
  (field wait :type integer)
  (field topic :type string)
  (field slots :type list)
  (effect (start-instance)
    (set held) (set wait-seconds ?wait) (set about ?topic)
    (set offered ?slots) (set turn ?recipient)))
(message poll :sender either :max-per-instance 2
  (field copy :type string)
  (field note :type string :optional true)
  (field some :type list)
  (precondition (and held (elapsed wait-seconds) (equals ?copy about)
    (or (member ?copy offered) (subset ?some offered))
    (not (equals turn ?sender))))
  (effect (clear held) (set about ?copy) (set seen)))
(message close :sender server (effect (end-instance)))
`;

vitestIt("compiles a norm that uses every condition and effect", () => {
  expect(refused(conditions)).toBe(false);
});

vitestIt.each([
  ["an unknown sender", ":sender either", ":sender absent"],
  ["a limit of zero", ":max-per-instance 2", ":max-per-instance 0"],
  ["an undeclared fact in a condition", "(and held", "(and absent"],
  ["an undeclared fact in an effect", "(clear held)", "(clear absent)"],
  ["an undeclared field", "(equals ?copy about)", "(equals ?absent about)"],
  [
    "an optional field in a condition",
    "(equals ?copy about)",
    "(equals ?note about)",
  ],
  ["an optional field in an effect", "(set about ?copy)", "(set about ?note)"],
  ["values of two types in one fact", "(set about ?copy)", "(set about ?some)"],
  [
    "equals on values of two types",
    "(equals ?copy about)",
    "(equals ?copy offered)",
  ],
  ["member of a string", "(member ?copy offered)", "(member ?copy about)"],
  ["subset of a string", "(subset ?some offered)", "(subset ?copy about)"],
  ["member of an agent", "(member ?copy offered)", "(member ?copy ?sender)"],
  ["elapsed on a string", "(elapsed wait-seconds)", "(elapsed about)"],
  ["an unknown operator", "(or (member", "(xor (member"],
  ["not with two conditions", "(not (equals", "(not held (equals"],
  ["and with no condition", "(and held", "(and (and) held"],
  ["a fact set from another fact", "(set about ?copy)", "(set about turn)"],
  [
    "a fact set and cleared by one message",
    "(clear held)",
    "(clear held) (set held)",
  ],
  [
    "a start that clears a fact",
    "(effect (start-instance)",
    "(effect (start-instance) (clear seen)",
  ],
  [
    "a start with a precondition",
    "(effect (start-instance)",
    "(precondition held) (effect (start-instance)",
  ],
  [
    "an end that sets a fact",
    "(effect (end-instance))",
    "(effect (end-instance) (set held))",
  ],
  [
    "two effects",
    "(effect (end-instance))",
    "(effect (end-instance)) (effect (set held))",
  ],
  ["a field named sender", "(field note", "(field sender"],
])("refuses a document with %s", (...[, declared, broken]) => {
  expect(conditions).toContain(declared);
  expect(refused(conditions.replace(declared, broken))).toBe(true);
});

/** A norm whose `finish` needs the given precondition after `begin` sets `begun`. */
const reaching = (precondition: string) =>
  Either.match(
    compileDefinitions([
      `(norm reaching)
(message begin :sender client (effect (start-instance) (set begun)))
(message advance :sender client
  (precondition begun)
  (effect (clear begun) (set advanced)))
(message finish :sender client
  (precondition ${precondition})
  (effect (end-instance)))`,
    ]),
    { onLeft: () => false, onRight: () => true },
  );

vitestIt.each([
  ["advanced", true],
  ["(not begun)", true],
  ["(or (and begun advanced) advanced)", true],
  ["(and begun advanced)", false],
  ["(not (or begun advanced))", false],
])(
  "compiles a norm that ends after the precondition %s only if some sequence can meet it",
  (precondition, compiles) => {
    expect(reaching(precondition)).toBe(compiles);
  },
);

vitestIt(
  "reads quoted text with escapes, parentheses and semicolons as one string, and skips comments",
  () => {
    const [norm] = Either.getOrThrow(
      compileDefinitions([
        [
          "; a comment before the header",
          '(norm quoted :description "a \\"b\\" (c); d\\n")',
          "(message ask :sender client ; a trailing comment",
          '  (field words :type string :description "Say (please); then \\\\ ask.")',
          "  (effect (start-instance) (end-instance)))",
        ].join("\n"),
      ]),
    ).published;

    expect(norm?.description).toBe('a "b" (c); d\n');
    expect(
      Object.values(norm?.messageTypes ?? {})[0]?.fieldsSchema.properties.words,
    ).toMatchObject({ description: "Say (please); then \\ ask." });
  },
);

/** A document of the norm `name`, whose one message opens and ends an instance. */
const documentOf = (name: string) =>
  `(norm ${name})
(message ask :sender client (effect (start-instance) (end-instance)))
`;

vitestIt(
  "compiles the norms of several documents, and publishes each with its name, its description and its whole document",
  () => {
    const norms = Either.getOrThrow(
      compileDefinitions([documentOf("second"), documentOf("first")]),
    );

    expect(norms.published).toMatchObject(
      ["second", "first"].map((name) => ({
        name,
        description: "",
        document: documentOf(name),
      })),
    );
    expect(norms.hasTextRules).toBe(false);
  },
);

vitestIt.each([
  ["no document", []],
  ["two documents of one norm", [documentOf("ask"), documentOf("ask")]],
  [
    "a document that names a sender that is neither role",
    [documentOf("ask").replace(":sender client", ":sender absent")],
  ],
  ["a document that is not closed", [`${documentOf("ask")}(`]],
])("compiles no norms from %s", (...[, documents]) => {
  expect(
    Either.match(compileDefinitions(documents), {
      onLeft: () => "none",
      onRight: () => "compiled",
    }),
  ).toBe("none");
});
