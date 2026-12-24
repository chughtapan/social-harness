/** @file What docs/concepts/norms.md says of norms, instances, facts, preconditions and field constraints. */

import { FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { effect } from "@effect/vitest";
import { Effect, Either, FastCheck as fc } from "effect";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";
import { agent, messageFrom } from "../tests/support/host.js";
import {
  checkNorm,
  compileNorms,
  type Instance,
  updateInstance,
} from "./norms.js";

type Role = "client" | "server";
type Fields = Readonly<Record<string, unknown>>;

const compiles = (...documents: readonly string[]) =>
  Either.match(compileNorms(documents), {
    onLeft: () => false,
    onRight: () => true,
  });

/** Sends messages of the document's norm in turn, and says whether each was allowed. */
function conversation(document: string) {
  const [norm] = Either.getOrThrow(compileNorms([document])).published;
  if (norm === undefined) {
    return expect.unreachable("A compiled document has a norm");
  }
  let instance: Instance = { state: "new", norm };
  return (sender: Role, type: string, fields: Fields = {}, seconds = 0) => {
    const message = messageFrom(
      sender === "client" ? agent("client") : sender,
      {
        ...fields,
        norm: norm.name,
        type,
      },
    );
    const timestamp = seconds * 1000;
    if (checkNorm(instance, message, timestamp).length > 0) {
      return false;
    }
    instance = updateInstance(instance, message, timestamp) ?? {
      state: "new",
      norm,
    };
    return true;
  };
}

/** A condition on which facts are set. */
type Condition =
  | string
  | readonly ["not", Condition]
  | readonly ["and" | "or", Condition, Condition];

/** A message type without fields, as a norm might declare it. */
interface Step {
  readonly sender: Role | "either";
  readonly start: boolean;
  readonly end: boolean;
  readonly limit?: number;
  readonly condition?: Condition;
  readonly clear: readonly string[];
  readonly set: readonly string[];
}

const facts = ["a", "b", "c"];
const { condition } = fc.letrec<{ condition: Condition }>((tie) => ({
  condition: fc.oneof(
    { maxDepth: 2 },
    fc.constantFrom(...facts),
    fc.tuple(fc.constant("not" as const), tie("condition")),
    fc.tuple(
      fc.constantFrom("and" as const, "or" as const),
      tie("condition"),
      tie("condition"),
    ),
  ),
}));
const declared: fc.Arbitrary<Step> = fc.record(
  {
    sender: fc.constantFrom<Step["sender"]>("client", "server", "either"),
    start: fc.boolean(),
    end: fc.boolean(),
    limit: fc.integer({ min: 1, max: 2 }),
    condition,
    clear: fc.subarray(facts),
    set: fc.subarray(facts),
  },
  { requiredKeys: ["sender", "start", "end", "clear", "set"] },
);

/** A message type that includes only what the table of instances lets it include. */
const permitted = declared.map((step): Step => {
  const set = step.end ? [] : step.set;
  const clear = step.clear.filter((fact) => !set.includes(fact));
  return {
    ...step,
    ...(step.start ? { limit: undefined, condition: undefined } : {}),
    clear: step.start || step.end ? [] : clear,
    set,
  };
});

/** Whether a message type includes only what the table of instances lets it include, and does not set and clear one fact. */
const isPermitted = (step: Step) => {
  const { start, end, clear, set } = step;
  const isUnconditional =
    step.limit === undefined && step.condition === undefined;
  const cleared =
    start || end ? [] : clear.filter((fact) => !set.includes(fact));
  return [
    !start || isUnconditional,
    clear.length === cleared.length,
    !end || set.length === 0,
  ].every(Boolean);
};

const written = (needed: Condition): string =>
  typeof needed === "string"
    ? needed
    : `(${needed[0]} ${needed.slice(1).map(written).join(" ")})`;

/** The document that declares each step as the message type `m` and its index. */
const documentOf = (steps: readonly Step[]) =>
  [
    "(norm sample)",
    ...steps.flatMap((step, index) => [
      `(message m${index} :sender ${step.sender}`,
      step.limit === undefined ? "" : `:max-per-instance ${step.limit}`,
      step.condition === undefined
        ? ""
        : `(precondition ${written(step.condition)})`,
      "(effect",
      step.start ? "(start-instance)" : "",
      step.end ? "(end-instance)" : "",
      ...step.clear.map((fact) => `(clear ${fact})`),
      ...step.set.map((fact) => `(set ${fact})`),
      "))",
    ]),
  ].join("\n");

/** What an active instance holds: the facts that are set and how many messages of each type it accepted. */
interface Active {
  readonly facts: ReadonlySet<string>;
  readonly counts: ReadonlyMap<Step, number>;
}

/** Whether some permitted sequence starts and ends an instance, some sequence sets each fact read, and each message that clears a fact is allowed at some point where it is set. */
function isReachable(steps: readonly Step[]) {
  const unset = new Set(
    steps.flatMap(
      (step) => written(step.condition ?? "").match(/\b[abc]\b/gu) ?? [],
    ),
  );
  const uncleared = new Map(steps.map((step) => [step, new Set(step.clear)]));
  const seen = new Set<string>();
  const waiting: Array<Active | undefined> = [undefined];
  let ends = false;
  while (waiting.length > 0) {
    const active = waiting.pop();
    for (const step of steps) {
      const sender = step.sender === "either" ? "client" : step.sender;
      const next = after(step, sender, active);
      if (next !== "blocked") {
        active?.facts.forEach((fact) => uncleared.get(step)?.delete(fact));
      }
      if (next === "ended") {
        ends = true;
      } else if (next !== "blocked") {
        const key = JSON.stringify([
          facts.filter((fact) => next.facts.has(fact)),
          steps.map((each) => each.limit && next.counts.get(each)),
        ]);
        waiting.push(...(seen.has(key) ? [] : [next]));
        seen.add(key);
        next.facts.forEach((fact) => unset.delete(fact));
      }
    }
  }
  return (
    ends &&
    unset.size === 0 &&
    [...uncleared.values()].every((cleared) => cleared.size === 0)
  );
}

/** The active instance after a message, unless the message is blocked or ends it. */
function after(
  step: Step,
  sender: Role,
  active?: Active,
): Active | "blocked" | "ended" {
  const set = active?.facts ?? new Set<string>();
  const counts = active?.counts ?? new Map<Step, number>();
  const count = counts.get(step) ?? 0;
  const isAllowed = [
    step.sender === "either" || step.sender === sender,
    step.start === (active === undefined),
    count !== step.limit,
    step.condition === undefined || holds(step.condition, set),
  ].every(Boolean);
  if (!isAllowed) {
    return "blocked";
  }
  return step.end
    ? "ended"
    : {
        facts: new Set([
          ...[...set].filter((fact) => !step.clear.includes(fact)),
          ...step.set,
        ]),
        counts: new Map(counts).set(step, count + 1),
      };
}

function holds(needed: Condition, set: ReadonlySet<string>): boolean {
  if (typeof needed === "string") {
    return set.has(needed);
  }
  const [operator, ...operands] = needed;
  const results = operands.map((operand) => holds(operand, set));
  if (operator === "not") {
    return !results.includes(true);
  }
  return operator === "and" ? !results.includes(false) : results.includes(true);
}

it("publishes a norm exactly when each message type includes only what it may, each fact read or cleared can be set earlier, and some sequence starts and ends an instance", () => {
  fc.assert(
    fc.property(
      fc.oneof(
        fc.array(permitted, { minLength: 1, maxLength: 4 }),
        fc.array(declared, { minLength: 1, maxLength: 2 }),
      ),
      (steps) => {
        expect(compiles(documentOf(steps))).toBe(
          steps.every(isPermitted) && isReachable(steps),
        );
      },
    ),
    { numRuns: 2000 },
  );
});

it("publishes a precondition on field values exactly when some values meet it", () => {
  const tests: Readonly<Record<string, readonly [string, string]>> = {
    a: ["(equals ?one kept)", "(equals kept ?one)"],
    b: ["(member ?two list)", "(member ?two list)"],
    c: ["(subset ?three list)", "(subset ?three list)"],
  };
  fc.assert(
    fc.property(condition, (needed) => {
      const precondition = written(needed).replaceAll(
        /\b[abc]\b/gu,
        (name: string, offset: number) =>
          tests[name]?.[offset % 2] ?? expect.unreachable(),
      );
      const fields =
        "(field one :type string) (field two :type string) (field three :type list)";
      const isPossible = facts
        .reduce<string[][]>(
          (sets, fact) => sets.flatMap((set) => [set, [...set, fact]]),
          [[]],
        )
        .some((set) => holds(needed, new Set(set)));
      expect(
        compiles(`(norm sample)
(message begin :sender client ${fields}
  (effect (start-instance) (set kept ?one) (set list ?three)))
(message finish :sender client ${fields}
  (precondition ${precondition}) (effect (end-instance)))`),
      ).toBe(isPossible);
    }),
    { numRuns: 1000 },
  );
});

it("allows exactly the messages whose sender, instance, limit and precondition permit them, and changes the instance only by those", () => {
  const sequence = fc
    .array(permitted, { minLength: 2, maxLength: 5 })
    .filter(isReachable)
    .chain((steps) =>
      fc.tuple(
        fc.constant(steps),
        fc.array(
          fc.tuple(
            fc.nat({ max: steps.length - 1 }),
            fc.constantFrom<Role>("client", "server"),
          ),
          { minLength: 10, maxLength: 30 },
        ),
      ),
    );
  fc.assert(
    fc.property(sequence, ([steps, sent]) => {
      const send = conversation(documentOf(steps));
      let active: Active | undefined;
      for (const [index, sender] of sent) {
        const step = steps[index] ?? expect.unreachable();
        const next = after(step, sender, active);
        expect(send(sender, `m${index}`)).toBe(next !== "blocked");
        if (next !== "blocked") {
          active = next === "ended" ? undefined : next;
        }
      }
    }),
    { numRuns: 500 },
  );
});

it("replaces a fact's value each time it is set, and holds elapsed once that many seconds have passed since", () => {
  const document = `(norm timed)
(message begin :sender client (field wait :type number)
  (effect (start-instance) (set wait-seconds ?wait)))
(message extend :sender client (field wait :type number)
  (effect (set wait-seconds ?wait)))
(message check :sender client (precondition (elapsed wait-seconds)))
(message finish :sender client (effect (end-instance)))`;
  const wait = fc.nat({ max: 20 });
  fc.assert(
    fc.property(
      wait,
      fc.array(fc.tuple(fc.nat({ max: 10 }), fc.option(wait)), {
        maxLength: 12,
      }),
      (first, steps) => {
        const send = conversation(document);
        send("client", "begin", { wait: first });
        let now = 0;
        let due = first;
        for (const [pause, extended] of steps) {
          now += pause;
          if (extended === null) {
            expect(send("client", "check", {}, now)).toBe(now >= due);
          } else {
            send("client", "extend", { wait: extended }, now);
            due = now + extended;
          }
        }
      },
    ),
  );
});

/** A few values of each kind, so that two of them are often the same, and records whose fields come in either order. */
const item = fc.constantFrom("mon", "tue", "wed");
const slots = fc.array(item, { maxLength: 3 });
const booking = fc
  .tuple(item, fc.nat({ max: 1 }), fc.boolean())
  .map(([day, seats, swapped]) => (swapped ? { seats, day } : { day, seats }));

it("compares the fields of a message, the values of facts and its two agents, and no comparison holds with a fact that is not set", () => {
  const record =
    ":type record (field day :type string) (field seats :type integer)";
  const comparisons = {
    "(equals ?slots offered)": (sent, kept) =>
      isDeepStrictEqual(sent.slots, kept.slots),
    "(equals ?booking booked)": (sent, kept) =>
      isDeepStrictEqual(sent.booking, kept.booking),
    "(member ?slot offered)": (sent, kept) => kept.slots.includes(sent.slot),
    "(subset ?slots offered)": (sent, kept) =>
      sent.slots.every((slot) => kept.slots.includes(slot)),
    "(equals turn ?sender)": (...[, , sender]) => sender === "server",
    "(equals turn ?recipient)": (...[, , sender]) => sender === "client",
    "(equals ?slots later)": () => false,
    "(member ?slot later)": () => false,
    "(subset ?slots later)": () => false,
  } satisfies Record<
    string,
    (sent: Content, kept: Content, sender: Role) => boolean
  >;
  interface Content {
    readonly slot: string;
    readonly slots: readonly string[];
    readonly booking: object;
  }
  const fields = `(field slot :type string) (field slots :type list) (field booking ${record})`;
  const document = [
    "(norm compared)",
    `(message begin :sender client ${fields}
  (effect (start-instance) (set offered ?slots) (set booked ?booking) (set turn ?recipient)))`,
    `(message late :sender client ${fields} (effect (set later ?slots)))`,
    ...Object.keys(comparisons).flatMap((condition, index) => [
      `(message holds${index} :sender either ${fields} (precondition ${condition}))`,
      `(message fails${index} :sender either ${fields} (precondition (not ${condition})))`,
    ]),
    "(message finish :sender client (effect (end-instance)))",
  ].join("\n");
  const content = fc.record({ slot: item, slots, booking });
  fc.assert(
    fc.property(
      content,
      content,
      fc.constantFrom<Role>("client", "server"),
      (kept, sent, sender) => {
        const send = conversation(document);
        send("client", "begin", { ...kept });
        for (const [index, expected] of Object.values(comparisons).entries()) {
          const holding = expected(sent, kept, sender);
          expect(send(sender, `holds${index}`, { ...sent })).toBe(holding);
          expect(send(sender, `fails${index}`, { ...sent })).toBe(!holding);
        }
      },
    ),
  );
});

it("publishes a condition only on required fields and values its operator can compare, and one type of value for each fact", () => {
  const types = {
    string: ":type string",
    integer: ":type integer",
    number: ":type number",
    boolean: ":type boolean",
    record: ":type record (field day :type string)",
    strings: ":type list",
    integers: ":type list (item :type integer)",
  };
  type Type = keyof typeof types;
  const itemsOf: Partial<Record<Type, Type>> = {
    strings: "string",
    integers: "integer",
  };
  const suits = {
    "(equals ?value kept)": (value: Type, kept: Type) => value === kept,
    "(member ?value kept)": (value: Type, kept: Type) =>
      itemsOf[kept] === value,
    "(subset ?value kept)": (value: Type, kept: Type) =>
      value === kept && itemsOf[kept] !== undefined,
    "(elapsed kept)": (...[, kept]: readonly [Type, Type]) =>
      kept === "integer" || kept === "number",
  };
  const type = fc.constantFrom<Type>(
    "string",
    "integer",
    "number",
    "boolean",
    "record",
    "strings",
    "integers",
  );
  const norm = fc.record({
    value: type,
    kept: type,
    other: fc.option(type),
    optional: fc.boolean(),
    needed: fc.constantFrom<keyof typeof suits>(
      "(equals ?value kept)",
      "(member ?value kept)",
      "(subset ?value kept)",
      "(elapsed kept)",
    ),
  });
  fc.assert(
    fc.property(norm, ({ value, kept, other, optional, needed }) => {
      const reset = other ?? kept;
      expect(
        compiles(`(norm typed)
(message begin :sender client (field value ${types[kept]})
  (effect (start-instance) (set kept ?value)))
(message again :sender client (field value ${types[reset]})
  (effect (set kept ?value)))
(message finish :sender client
  (field value ${types[value]} :optional ${optional})
  (precondition ${needed}) (effect (end-instance)))`),
      ).toBe(
        suits[needed](value, kept) &&
          reset === kept &&
          !(optional && needed.includes("?value")),
      );
    }),
    { numRuns: 1000 },
  );
});

/** A field's declaration, with values that fit it and values that do not. */
interface Shape {
  readonly declaration: string;
  readonly fits: fc.Arbitrary<unknown>;
  readonly breaks: fc.Arbitrary<unknown>;
}

const text = (length: number) =>
  fc
    .array(fc.constantFrom("a", " ", "\u{1F600}"), {
      minLength: length,
      maxLength: length,
    })
    .map((points) => points.join(""));

/** Bounds, a count within them and a count outside them. */
const bounds = fc
  .tuple(fc.integer({ min: 1, max: 4 }), fc.nat({ max: 3 }))
  .map(([minimum, span]) => ({
    minimum,
    maximum: minimum + span,
    within: fc.integer({ min: minimum, max: minimum + span }),
    outside: fc.constantFrom(minimum - 1, minimum + span + 1),
  }));

const instant = fc
  .date({
    min: new Date("0001-01-01T00:00:00Z"),
    max: new Date("9999-12-31T23:59:59Z"),
    noInvalidDate: true,
  })
  .map((date) => date.toISOString());
const offset = fc.constantFrom("Z", "+01:00", "-23:59");
const formats: Readonly<
  Record<string, readonly [fc.Arbitrary<string>, readonly string[]]>
> = {
  date: [
    instant.map((at) => at.slice(0, 10)),
    ["2026-02-30", "2026-11-3", "23-11-2026", "2026-11-23T10:00:00Z"],
  ],
  time: [
    fc.tuple(instant, offset).map(([at, zone]) => at.slice(11, 19) + zone),
    ["10:00", "24:00:00Z", "10:00:00", "2026-11-23"],
  ],
  "date-time": [
    fc.tuple(instant, offset).map(([at, zone]) => at.slice(0, 19) + zone),
    ["2026-11-23 10:00:00Z", "2026-02-30T10:00:00Z", "2026-11-23"],
  ],
  duration: [
    fc
      .tuple(fc.nat(), fc.constantFrom("P#D", "PT#M", "P#W", "P1DT#H"))
      .map(([count, form]) => form.replace("#", String(count))),
    ["30M", "P", "PT", "P1DT", "PT1D"],
  ],
};

const scalar: fc.Arbitrary<Shape> = fc.oneof(
  bounds.map(({ minimum, maximum, within, outside }) => ({
    declaration: `:type string :min-length ${minimum} :max-length ${maximum}`,
    fits: within.chain(text),
    breaks: fc.oneof(outside.chain(text), fc.constantFrom(1, true, ["a"])),
  })),
  fc
    .constantFrom(...Object.entries(formats))
    .map(([name, [valid, invalid]]) => ({
      declaration: `:type string :format ${name}`,
      fits: valid,
      breaks: fc.constantFrom(...invalid),
    })),
  bounds.map(({ minimum, maximum, within, outside }) => ({
    declaration: `:type integer :minimum ${minimum} :maximum ${maximum}`,
    fits: within,
    breaks: fc.oneof(outside, fc.constantFrom(minimum + 0.5, String(minimum))),
  })),
  bounds.map(({ minimum, maximum, outside }) => ({
    declaration: `:type number :minimum ${minimum} :maximum ${maximum}`,
    fits: fc.double({ min: minimum, max: maximum, noNaN: true }),
    breaks: fc.oneof(outside, fc.constant(String(minimum))),
  })),
  fc.constant({
    declaration: ":type boolean",
    fits: fc.boolean(),
    breaks: fc.constantFrom("true", 1),
  }),
);

const listOf = (inner: Shape) =>
  bounds.map(({ minimum, maximum, within, outside }): Shape => {
    const items = (value: fc.Arbitrary<unknown>, length: number) =>
      fc.array(value, { minLength: length, maxLength: length });
    return {
      declaration: `:type list :min-items ${minimum} :max-items ${maximum} (item ${inner.declaration})`,
      fits: within.chain((length) => items(inner.fits, length)),
      breaks: fc.oneof(
        outside.chain((length) => items(inner.fits, length)),
        fc
          .tuple(items(inner.fits, minimum - 1), inner.breaks)
          .map(([valid, invalid]) => [...valid, invalid]),
      ),
    };
  });

/** A record with a required field and an optional one. */
const recordOf = (inner: Shape): Shape => ({
  declaration: `:type record (field must ${inner.declaration}) (field may ${inner.declaration} :optional true)`,
  fits: fc.record(
    { must: inner.fits, may: inner.fits },
    { requiredKeys: ["must"] },
  ),
  breaks: fc.oneof(
    fc.record({ must: inner.breaks }),
    fc.record({ must: inner.fits, may: inner.breaks }),
    fc.record({ may: inner.fits }),
    fc.record({ must: inner.fits, undeclared: inner.fits }),
  ),
});

const shape = fc.oneof(
  scalar,
  scalar.chain(listOf),
  scalar.map(recordOf),
  scalar.map(recordOf).chain(listOf),
);

it("allows a message exactly when it has every required field, no undeclared field, and only values that fit their type, bounds and format", () => {
  const field = shape.chain(({ declaration, fits, breaks }) =>
    fc.oneof(
      fits.map((value) => ({ declaration, value, allowed: true })),
      breaks.map((value) => ({ declaration, value, allowed: false })),
    ),
  );
  fc.assert(
    fc.property(
      field,
      field,
      fc.constantFrom("sent", "omitted", "undeclared"),
      (required, optional, second) => {
        const send = conversation(`(norm sample)
(message say :sender client
  (field must ${required.declaration})
  ${second === "undeclared" ? "" : `(field may ${optional.declaration} :optional true)`}
  (effect (start-instance) (end-instance)))`);
        const sent = second === "omitted" ? {} : { may: optional.value };
        expect(send("client", "say", { must: required.value, ...sent })).toBe(
          required.allowed &&
            (second === "omitted" || (second === "sent" && optional.allowed)),
        );
        expect(send("client", "say", sent)).toBe(false);
      },
    ),
    { numRuns: 1000 },
  );
});

const named = (name: string, description: string) =>
  `(norm ${name} :description ${JSON.stringify(description)}) ; ${name}
(message say :sender either (effect (start-instance) (end-instance)))`;

it("publishes each document of a server as written with its name and description, and none when two share a name", () => {
  const norm = fc.record({
    name: fc.constantFrom("first", "second", "third", "fourth"),
    description: fc.string({ unit: "grapheme" }),
  });
  fc.assert(
    fc.property(fc.array(norm, { maxLength: 4 }), (norms) => {
      const documents = norms.map(({ name, description }) =>
        named(name, description),
      );
      const published = Either.map(
        compileNorms(documents),
        (compiled) => compiled.published,
      );
      const unique =
        norms.length > 0 &&
        new Set(norms.map(({ name }) => name)).size === norms.length;
      expect(Either.getOrUndefined(published)).toEqual(
        unique
          ? norms.map((each, index): unknown =>
              expect.objectContaining({ ...each, document: documents[index] }),
            )
          : undefined,
      );
    }),
  );
});

effect(
  "publishes each example norm, and none with an unknown attribute or an unfinished declaration",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = fileURLToPath(
        new URL("../examples/meetings/", import.meta.url),
      );
      const files = (yield* fs.readDirectory(directory)).filter((file) =>
        file.endsWith(".lisp"),
      );
      expect(files).not.toEqual([]);
      for (const file of files) {
        const document = yield* fs.readFileString(directory + file);
        const declarations = [
          ...document.matchAll(/\((?:norm|message|field) [a-z-]+/gu),
        ];
        expect(compiles(document)).toBe(true);
        expect(compiles(document.trimEnd().replace(/\)$/u, ""))).toBe(false);
        fc.assert(
          fc.property(fc.constantFrom(...declarations), (declaration) => {
            const at = declaration.index + declaration[0].length;
            expect(
              compiles(
                `${document.slice(0, at)} :unheard 1${document.slice(at)}`,
              ),
            ).toBe(false);
          }),
        );
      }
    }).pipe(Effect.provide(NodeContext.layer)),
);
