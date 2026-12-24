/** @file An act object prints as text that reads back as the same act, and only well-formed act objects decode. */

import { Either, FastCheck as fc, Schema } from "effect";
import { expect, test } from "vitest";
import { type Act, actObject, readAct, writeAct } from "./hosted.js";

/** Names as the norm language writes them. */
const name = fc.stringMatching(/^[a-z][a-z0-9-]{0,15}$/u);

/** Field values of every kind, nested a few levels deep, with records that have at least one field. */
const { value } = fc.letrec<{ value: Act["fields"][string] }>((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    fc.string(),
    fc.double({ noNaN: true, noDefaultInfinity: true }),
    fc.constant(-0),
    fc.integer(),
    fc.boolean(),
    fc.array(tie("value"), { maxLength: 4 }),
    fc.dictionary(name, tie("value"), { minKeys: 1, maxKeys: 4 }),
  ),
}));

const acts = fc.record({
  performative: name,
  norm: name,
  fields: fc.dictionary(
    name.filter((field) => field !== "norm"),
    value,
    { maxKeys: 5 },
  ),
});

test("writes every act as text that reads back as the same act", () => {
  fc.assert(
    fc.property(acts, (act) => {
      expect(Either.getOrThrow(readAct(writeAct(act)))).toEqual(act);
    }),
  );
});

test("decodes an act object without fields as an act with none", () => {
  expect(
    Schema.decodeUnknownSync(actObject)({
      performative: "close",
      norm: "exchange",
    }),
  ).toEqual({ performative: "close", norm: "exchange", fields: {} });
});

test("refuses an act object with a name the norm language has no word for, a field named norm, an empty record or a null", () => {
  for (const fields of [
    { Slot: "10:00" },
    { norm: "booking" },
    { choice: {} },
    { slot: null },
  ]) {
    expect(
      Schema.decodeUnknownEither(actObject)({
        performative: "select",
        norm: "booking",
        fields,
      })._tag,
    ).toBe("Left");
  }
  expect(
    Schema.decodeUnknownEither(actObject)({
      performative: "Select",
      norm: "booking",
    })._tag,
  ).toBe("Left");
});
