/** @file What a field of a message declares, and the JSON Schema that checks it. */

import type { JSONSchema } from "effect";

/**
 * One field of a message type or of a record. A message must include it unless it is
 * `optional`. `description` says what the field should contain, and the
 * decision provider judges the field's text against it.
 */
export type Field = {
  readonly name: string;
  readonly optional: boolean;
  readonly description?: string;
} & Shape;

/**
 * What a value must be. The types are JSON's, with `integer` beside `number`.
 *
 * All bounds are inclusive. A string's bounds count code points and a list's
 * count items. A string with a `format` must be written in that format. A
 * list's items have the shape `item`; without one they are nonempty strings,
 * which the list's own `format` can constrain. A record has exactly the
 * fields it declares.
 */
export type Shape =
  | {
      readonly type: "string";
      readonly minLength?: number;
      readonly maxLength?: number;
      readonly format?: Format;
    }
  | {
      readonly type: "integer" | "number";
      readonly minimum?: number;
      readonly maximum?: number;
    }
  | { readonly type: "boolean" }
  | {
      readonly type: "list";
      readonly minItems?: number;
      readonly maxItems?: number;
      readonly format?: Format;
      readonly item?: Shape;
    }
  | { readonly type: "record"; readonly fields: readonly Field[] };

const DATE = String.raw`(\d{4})-(\d{2})-(\d{2})`;
const TIME = String.raw`([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)`;
const DATE_PATTERN = new RegExp(`^${DATE}$`, "u");
const TIME_PATTERN = new RegExp(`^${TIME}$`, "u");
const DATE_TIME_PATTERN = new RegExp(`^${DATE}T${TIME}$`, "u");

/**
 * Whether text is written in each format a string field can require, as JSON
 * Schema defines them: an RFC 3339 `date`, `time` or `date-time`, or an ISO
 * 8601 `duration`. A date must exist, so `2026-02-30` is not one. Letters are
 * upper case.
 */
export const formats = {
  date: isDate,
  time: (text: string) => TIME_PATTERN.test(text),
  "date-time": (text: string) =>
    DATE_TIME_PATTERN.test(text) && isDate(text.slice(0, 10)),
  duration: isDuration,
};
/** One of {@link formats}. */
export type Format = keyof typeof formats;

/** The JSON Schema that accepts exactly these fields. */
export function objectSchema(
  fields: readonly Field[],
): JSONSchema.JsonSchema7Object {
  const required: string[] = [];
  const properties = fields.map(({ name, description, optional, ...shape }) => {
    if (!optional) {
      required.push(name);
    }
    return [name, { ...fieldSchema(shape), description }] as const;
  });
  return {
    type: "object",
    properties: Object.fromEntries(properties),
    required,
    additionalProperties: false,
  };
}

function fieldSchema(shape: Shape): JSONSchema.JsonSchema7 {
  if (shape.type === "record") {
    return objectSchema(shape.fields);
  }
  if (shape.type === "list") {
    const { item, format, minItems, maxItems } = shape;
    return {
      type: "array",
      items:
        item === undefined
          ? { type: "string", minLength: 1, format }
          : fieldSchema(item),
      minItems,
      maxItems,
    };
  }
  if (shape.type === "string" || shape.type === "boolean") {
    return shape;
  }
  return shape.type === "integer"
    ? { ...shape, type: "integer" }
    : { ...shape, type: "number" };
}

function isDate(text: string): boolean {
  if (!DATE_PATTERN.test(text)) {
    return false;
  }
  const day = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(text);
}

/** Whether `text` is an ISO 8601 duration such as `P1D` or `PT30M`: a date part, then an optional time part after `T`, with at least one component. */
function isDuration(text: string): boolean {
  const [days = "", time] = text.split(/T(.*)/su);
  return (
    /\d[A-Z]$/u.test(text) &&
    /^P(\d+Y)?(\d+M)?(\d+W)?(\d+D)?$/u.test(days) &&
    (time === undefined || /^(\d+H)?(\d+M)?(\d+(\.\d+)?S)?$/u.test(time))
  );
}
