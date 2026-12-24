/** @file Check message schemas, turn order and relationships between messages in a norm. */
import { Either, FastCheck as fc } from "effect";
import { expect, it } from "vitest";
import { say } from "../../tests/support/host.js";
import {
  AgentId,
  ClientId,
  externalMsgId,
  type Message,
  type Participant,
  UserId,
} from "../messages.js";
import {
  applyAllowed,
  compileDefinitions,
  type Instance,
  transition,
} from "../norms.js";

const client = {
  clientId: ClientId.make("app"),
  userId: UserId.make("user"),
  agentId: AgentId.make("agent"),
};
const server = "server";

function normFrom(document: string) {
  const {
    published: [norm],
    rulesFor,
  } = Either.getOrThrow(compileDefinitions([document]));
  if (!norm) {
    throw new Error("Expected one norm");
  }
  return { initial: { state: "new", norm } as const, rulesFor };
}

function message(sender: Participant, fields: Message["fields"]): Message {
  return { sender, fields, id: externalMsgId.make("candidate") };
}

function sequence({ initial }: ReturnType<typeof normFrom>) {
  let instance: Instance = initial;
  return (sender: Participant, fields: Message["fields"], now = 0) => {
    const result = transition(instance, message(sender, fields), now);
    if (result.type === "rejected") {
      return false;
    }
    instance = result.instance.state === "ended" ? initial : result.instance;
    return true;
  };
}

const turns = normFrom(`
(norm turns)
(message offer :sender either
  (field value :type string)
  (effect (start-instance) (set offered ?value) (set turn ?recipient)))
(message counter :sender either
  (field value :type string)
  (precondition (equals turn ?sender))
  (effect (set offered ?value) (set turn ?recipient)))
(message choose :sender either
  (field value :type string)
  (precondition (and (equals turn ?sender) (equals ?value offered)))
  (effect (clear offered) (clear turn) (set selected)))
(message finish :sender either (effect (end-instance)))
`);

const step = fc.record({
  author: fc.constantFrom<Participant>(client, server),
  type: fc.oneof(
    { weight: 2, arbitrary: fc.constant("offer") },
    { weight: 5, arbitrary: fc.constant("counter") },
    { weight: 2, arbitrary: fc.constant("choose") },
    { weight: 1, arbitrary: fc.constant("finish") },
  ),
  value: fc.constantFrom("a", "b"),
});

it("permits exactly the messages the turn rules allow, whoever sends them", () => {
  fc.assert(
    fc.property(fc.array(step, { maxLength: 12 }), (steps) => {
      const send = sequence(turns);
      let open = false;
      let offer: (typeof steps)[number] | undefined;
      for (const taken of steps) {
        const recipient = offer !== undefined && offer.author !== taken.author;
        const responds =
          taken.type === "counter" ||
          (taken.type === "choose" && taken.value === offer?.value);
        const allowed = open
          ? taken.type === "finish" || (recipient && responds)
          : taken.type === "offer";
        const fields = {
          norm: "turns",
          type: taken.type,
          ...(taken.type === "finish" ? {} : { value: taken.value }),
        };
        expect(send(taken.author, fields)).toBe(allowed);
        if (allowed) {
          open = taken.type !== "finish";
          offer =
            taken.type === "offer" || taken.type === "counter"
              ? taken
              : undefined;
        }
      }
    }),
    { numRuns: 500 },
  );
});

it("permits a message with a delay and a limit only once its fact is that old and while it was sent fewer times than the limit", () => {
  fc.assert(
    fc.property(
      fc.record({
        wait: fc.nat({ max: 50 }),
        elapsed: fc.nat({ max: 60_000 }),
        maximum: fc.integer({ min: 1, max: 3 }),
        sent: fc.nat({ max: 4 }),
      }),
      ({ wait, elapsed, maximum, sent }) => {
        const timed = normFrom(`
(norm timed)
(message hold :sender client
  (field wait :type integer :minimum 0)
  (effect (start-instance) (set wait-seconds ?wait)))
(message poll :sender either :max-per-instance ${maximum}
  (precondition (elapsed wait-seconds)))
(message finish :sender server (effect (end-instance)))
`);
        const send = sequence(timed);
        const start = 1_000;
        const due = start + wait * 1000;
        expect(send(client, { norm: "timed", type: "hold", wait }, start)).toBe(
          true,
        );
        const poll = (now: number) =>
          send(server, { norm: "timed", type: "poll" }, now);
        for (let count = 0; count < sent; count += 1) {
          expect(poll(due)).toBe(count < maximum);
        }
        expect(poll(start + elapsed)).toBe(
          start + elapsed >= due && sent < maximum,
        );
      },
    ),
  );
});

/** The client's `open` starts an instance and the server's `close` ends it. */
const exchange = normFrom(`
(norm exchange)
(message open :sender client
  (field value :type string)
  (effect (start-instance) (set opened)))
(message close :sender server
  (precondition opened)
  (effect (end-instance)))
`);

it("refuses text when the published norm does not support it", () => {
  fc.assert(
    fc.property(fc.string({ minLength: 1 }), (text) => {
      expect(sequence(exchange)(client, say(text))).toBe(false);
    }),
    { numRuns: 60 },
  );
});

it("passes a message with one text rule for each described string or list field it states, which requires the field to contain only what its description says", () => {
  const described = normFrom(`
(norm described)
(message ask :sender client
  (effect (start-instance) (end-instance))
  (field topic :type string :description "The subject.")
  (field slots :type list :description "One slot.")
  (field note :type string :optional true :description "A short note.")
  (field plain :type string :optional true)
  (field count :type integer :optional true :description "How many."))
`);
  const ask = message(client, {
    type: "ask",
    norm: "described",
    topic: "x",
    slots: ["mon"],
    plain: "y",
    count: 2,
  });

  expect(transition(described.initial, ask, 0).type).toBe("accepted");
  expect(described.rulesFor(ask)).toMatchObject([
    {
      id: "described.ask.topic",
      text: "topic must contain only what its description says: The subject.",
    },
    {
      id: "described.ask.slots",
      text: "each item of slots must contain only what its description says: One slot.",
    },
  ]);
});

const open = { norm: "exchange", type: "open", value: "x" };
const close = { norm: "exchange", type: "close" };

it("refuses a message from the wrong sender both at the start and during an instance", () => {
  const send = sequence(exchange);
  expect(send(server, open)).toBe(false);
  expect(send(client, open)).toBe(true);
  expect(send(client, close)).toBe(false);
});

it("refuses a follow-up before an instance opens and after it ends", () => {
  const send = sequence(exchange);
  expect(send(server, close)).toBe(false);
  expect(send(client, open)).toBe(true);
  expect(send(server, close)).toBe(true);
  expect(send(server, close)).toBe(false);
});

it.each([
  { allowed: true, continues: "accepted" },
  { allowed: false, continues: "rejected" },
])(
  "continues an instance only from an allowed opening message ($allowed)",
  ({ allowed, continues }) => {
    const { initial } = exchange;
    const state = allowed
      ? applyAllowed(initial, message(client, open), 1)
      : initial;
    expect(transition(state, message(server, close), 2).type).toBe(continues);
  },
);

it.each([
  { what: "a text message", sender: server, fields: say("hello") },
  {
    what: "an unknown message type",
    sender: server,
    fields: { ...close, type: "unknown" },
  },
  {
    what: "an unexpected field",
    sender: server,
    fields: { ...close, extra: "unasked" },
  },
  {
    what: "a second opening",
    sender: client,
    fields: { ...open, value: "again" },
  },
  {
    what: "a message of another norm",
    sender: server,
    fields: { ...close, norm: "other" },
  },
] as const)("refuses $what in an active instance", ({ sender, fields }) => {
  const send = sequence(exchange);
  expect(send(client, open)).toBe(true);
  expect(send(sender, fields)).toBe(false);
});

/** A norm whose one message, `open`, has the declared fields. */
const sampleOf = (fields: readonly string[]) =>
  normFrom(`
(norm sample)
(message open :sender client
  (effect (start-instance) (end-instance))
  ${fields.join("\n  ")})
`);

const accepted = (declaration: string, value: unknown) =>
  sequence(sampleOf([`(field field ${declaration})`]))(client, {
    norm: "sample",
    type: "open",
    field: value,
  });

it("names exactly the fields a message is missing, adds or gets wrong", () => {
  const names = ["slot", "hours", "note", "constructor", "prototype"];
  const field = fc.record({
    declared: fc.boolean(),
    required: fc.boolean(),
    stated: fc.constantFrom("absent", "valid", "invalid"),
  });
  fc.assert(
    fc.property(fc.tuple(field, field, field, field, field), (fields) => {
      const named = fields.map((state, index) => ({
        ...state,
        name: names[index] ?? "",
      }));
      const { initial } = sampleOf(
        named
          .filter((state) => state.declared)
          .map(
            (state) =>
              `(field ${state.name} :type string :max-length 3${state.required ? "" : " :optional true"})`,
          ),
      );
      const fieldsSent = Object.fromEntries(
        named
          .filter((state) => state.stated !== "absent")
          .map((state) => [
            state.name,
            state.stated === "valid" ? "yes" : "never",
          ]),
      );
      const result = transition(
        initial,
        message(client, { norm: "sample", type: "open", ...fieldsSent }),
        0,
      );
      const expected = named
        .filter((state) => {
          if (!state.declared) {
            return state.stated !== "absent";
          }
          return state.stated === "absent"
            ? state.required
            : state.stated === "invalid";
        })
        .map((state) => state.name);
      const feedback = result.type === "rejected" ? result.feedback : [];
      expect(
        names.filter((name) => feedback.some((item) => item.includes(name))),
      ).toEqual(expected);
      expect(feedback).toHaveLength(expected.length);
    }),
  );
});

it("refuses a value another type of field is given", () => {
  const kinds = [
    { declaration: ":type string", value: "a" },
    { declaration: ":type integer", value: 1 },
    { declaration: ":type list", value: ["a"] },
  ];
  for (const asked of kinds) {
    for (const given of kinds) {
      expect(accepted(asked.declaration, given.value)).toBe(asked === given);
    }
  }
});

it("requires an integer within its bounds and whole", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: -100, max: 100 }),
      fc.integer({ min: 0, max: 50 }),
      fc.oneof(
        fc.integer({ min: -200, max: 200 }),
        fc.double({ min: -200, max: 200, noNaN: true }),
      ),
      (minimum, span, value) => {
        const maximum = minimum + span;
        expect(
          accepted(
            `:type integer :minimum ${minimum} :maximum ${maximum}`,
            value,
          ),
        ).toBe(Number.isInteger(value) && value >= minimum && value <= maximum);
      },
    ),
  );
});

it("reads any quoted string and counts its length in code points against its bounds", () => {
  fc.assert(
    fc.property(
      fc.string({ unit: "grapheme", maxLength: 8 }),
      fc.integer({ min: 0, max: 4 }),
      fc.integer({ min: 0, max: 4 }),
      (text, minLength, span) => {
        const maxLength = minLength + span;
        const length = Array.from(text).length;
        expect(
          accepted(
            `:type string :min-length ${minLength} :max-length ${maxLength}`,
            text,
          ),
        ).toBe(length >= minLength && length <= maxLength);
      },
    ),
  );
});

it.each([
  ["date", "2026-11-23", ["2026-02-30", "2026-11-3", "23-11-2026"]],
  ["time", "10:00:00Z", ["10:00", "24:00:00Z", "10:00:00"]],
  [
    "date-time",
    "2026-11-23T10:00:00+01:00",
    ["2026-11-23 10:00:00Z", "2026-02-30T10:00:00Z", "2026-11-23"],
  ],
  ["duration", "PT30M", ["30M", "P", "PT"]],
])(
  "requires a string with the %s format to be written in it",
  (format, valid, invalid) => {
    const declared = `:type string :format ${format}`;
    expect(accepted(declared, valid)).toBe(true);
    for (const text of invalid) {
      expect([text, accepted(declared, text)]).toEqual([text, false]);
    }
  },
);

it("requires every item of a list with a format to be written in it", () => {
  const declared = ":type list :format date";
  expect(accepted(declared, ["2026-11-23", "2026-11-24"])).toBe(true);
  expect(accepted(declared, ["2026-11-23", "tomorrow"])).toBe(false);
});

it.each<[string, string, readonly unknown[], readonly unknown[]]>([
  ["a number", ":type number :minimum 0", [0, 1.5], [-1, "1", true]],
  ["a boolean", ":type boolean", [true, false], ["true", 1]],
  [
    "a record",
    ":type record (field day :type string :format date) (field seats :type integer :optional true)",
    [{ day: "2026-11-23" }, { seats: 2, day: "2026-11-23" }],
    [{}, { day: "soon" }, { day: "2026-11-23", extra: 1 }, ["2026-11-23"]],
  ],
  [
    "a list of records",
    ":type list :min-items 1 (item :type record (field day :type string :format date))",
    [[{ day: "2026-11-23" }]],
    [[], [{ day: "soon" }], ["2026-11-23"]],
  ],
  [
    "a list of integers",
    ":type list (item :type integer :minimum 1)",
    [[1, 2], []],
    [[0], ["1"]],
  ],
])(
  "requires %s to have its declared shape",
  (...[, declared, valid, invalid]) => {
    for (const value of valid) {
      expect([value, accepted(declared, value)]).toEqual([value, true]);
    }
    for (const value of invalid) {
      expect([value, accepted(declared, value)]).toEqual([value, false]);
    }
  },
);

it("requires a list of nonempty items whose count is within its bounds", () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom("a", "b", ""), { maxLength: 5 }),
      fc.integer({ min: 0, max: 3 }),
      fc.integer({ min: 0, max: 3 }),
      (items, minItems, span) => {
        const maxItems = minItems + span;
        expect(
          accepted(
            `:type list :min-items ${minItems} :max-items ${maxItems}`,
            items,
          ),
        ).toBe(
          items.length >= minItems &&
            items.length <= maxItems &&
            !items.includes(""),
        );
      },
    ),
  );
});

/** The client offers slots, the server keeps some of them, and the client picks one of those kept. */
const picking = normFrom(`
(norm picking)
(message offer :sender client
  (field slots :type list :min-items 1)
  (effect (start-instance) (set offered ?slots)))
(message keep :sender server
  (field slots :type list :min-items 1)
  (precondition (subset ?slots offered))
  (effect (set kept ?slots)))
(message pick :sender client
  (field slot :type string)
  (precondition (member ?slot kept))
  (effect (end-instance)))
`);

it("requires a list to be a subset of an earlier list, and a string to be one of an earlier list's items", () => {
  const item = fc.constantFrom("mon", "tue", "wed");
  fc.assert(
    fc.property(
      fc.array(item, { minLength: 1, maxLength: 3 }),
      fc.array(item, { minLength: 1, maxLength: 3 }),
      item,
      (offered, kept, picked) => {
        const send = sequence(picking);
        expect(
          send(client, { norm: "picking", type: "offer", slots: offered }),
        ).toBe(true);
        const within = kept.every((slot) => offered.includes(slot));
        expect(
          send(server, { norm: "picking", type: "keep", slots: kept }),
        ).toBe(within);
        expect(
          send(client, { norm: "picking", type: "pick", slot: picked }),
        ).toBe(within && kept.includes(picked));
      },
    ),
  );
});

/** `grade` sets flags and values, and `check` passes only if its precondition holds. */
const checking = (precondition: string) => {
  const send = sequence(
    normFrom(`
(norm checking)
(message grade :sender client
  (field tags :type list)
  (field record :type record (field day :type string) (field seats :type integer))
  (effect (start-instance) (set graded) (set tagged ?tags) (set booked ?record) (set turn ?recipient)))
(message other :sender client (effect (set unused) (set later ?recipient)))
(message check :sender either
  (field record :type record (field seats :type integer) (field day :type string))
  (precondition ${precondition})
  (effect (end-instance)))`),
  );
  send(client, {
    norm: "checking",
    type: "grade",
    tags: [],
    record: { day: "mon", seats: 2 },
  });
  return send(server, {
    norm: "checking",
    type: "check",
    record: { seats: 2, day: "mon" },
  });
};

it.each([
  ["graded", true],
  ["unused", false],
  ["(not unused)", true],
  ["(and graded unused)", false],
  ["(or unused graded)", true],
  ["(not (and graded unused))", true],
  ["(equals turn ?sender)", true],
  ["(equals turn ?recipient)", false],
  ["(equals ?record booked)", true],
  ["(subset tagged tagged)", true],
  ["(equals later ?sender)", false],
  ["(not (equals later ?sender))", true],
])("decides whether the precondition %s holds", (precondition, holds) => {
  expect(checking(precondition)).toBe(holds);
});

it("replaces a fact’s value and restarts its time when a message sets it again", () => {
  const send = sequence(
    normFrom(`
(norm again)
(message begin :sender client
  (field wait :type integer)
  (effect (start-instance) (set wait-seconds ?wait)))
(message extend :sender client
  (field wait :type integer)
  (effect (set wait-seconds ?wait)))
(message finish :sender client
  (precondition (elapsed wait-seconds))
  (effect (end-instance)))`),
  );
  const finish = { norm: "again", type: "finish" };
  expect(send(client, { norm: "again", type: "begin", wait: 5 }, 0)).toBe(true);
  expect(send(client, { norm: "again", type: "extend", wait: 2 }, 4_000)).toBe(
    true,
  );
  expect(send(client, finish, 5_999)).toBe(false);
  expect(send(client, finish, 6_000)).toBe(true);
});

it("explains each part of the precondition that a message does not meet", () => {
  const { initial } = normFrom(`
(norm explained)
(message begin :sender client
  (field slots :type list)
  (effect (start-instance) (set offered ?slots) (set turn ?recipient)))
(message pick :sender either
  (field slot :type string)
  (precondition (and offered (equals turn ?sender) (member ?slot offered)))
  (effect (end-instance)))`);
  const begun = applyAllowed(
    initial,
    message(client, { norm: "explained", type: "begin", slots: ["mon"] }),
    0,
  );
  const pick = { norm: "explained", type: "pick", slot: "tue" };
  expect(transition(begun, message(client, pick), 0)).toEqual({
    type: "rejected",
    feedback: [
      "This message requires that turn equals the sender.",
      "This message requires that the field slot is an item of offered.",
    ],
  });
});
