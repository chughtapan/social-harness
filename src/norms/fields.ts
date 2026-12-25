/**
 * @file What a field of a message declares, and the JSON Schema that checks
 * it. Start at {@link Field}.
 */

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

/** The JSON Schema that accepts exactly these fields. */
export function objectSchema(
  fields: readonly Field[],
): JSONSchema.JsonSchema7Object {
  const required: string[] = [];
  const properties: Record<string, JSONSchema.JsonSchema7> = {};
  for (const { name, description, optional, ...shape } of fields) {
    if (!optional) {
      required.push(name);
    }
    const schema = shapeSchema(shape);
    properties[name] = { ...schema, description };
  }
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

function shapeSchema(shape: Shape): JSONSchema.JsonSchema7 {
  switch (shape.type) {
    case "string":
    case "boolean":
      return shape;
    case "integer":
      return { ...shape, type: "integer" };
    case "number":
      return { ...shape, type: "number" };
    case "list": {
      const { item, format, minItems, maxItems } = shape;
      const textItem = { type: "string", minLength: 1, format } as const;
      const items = item === undefined ? textItem : shapeSchema(item);
      return { type: "array", items, minItems, maxItems };
    }
    case "record":
      return objectSchema(shape.fields);
    default: {
      const exhaustive: never = shape;
      return exhaustive;
    }
  }
}

/**
 * Whether text is written in each format a string field can require, as JSON
 * Schema defines them: an RFC 3339 `date`, `time` or `date-time`, or an ISO
 * 8601 `duration`. A date must exist, so `2026-02-30` is not one. Letters are
 * upper case.
 */
export const formats = {
  date: isDate,
  time: isTime,
  "date-time": isDateTime,
  duration: isDuration,
};
/** One of {@link formats}. */
export type Format = keyof typeof formats;

function isTime(text: string): boolean {
  return TIME_PATTERN.test(text);
}

const TIME = String.raw`([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)`;
const TIME_PATTERN = new RegExp(`^${TIME}$`, "u");

function isDateTime(text: string): boolean {
  if (!DATE_TIME_PATTERN.test(text)) {
    return false;
  }
  const date = text.slice(0, "YYYY-MM-DD".length);
  return isDate(date);
}

const DATE = String.raw`(\d{4})-(\d{2})-(\d{2})`;
const DATE_TIME_PATTERN = new RegExp(`^${DATE}T${TIME}$`, "u");

function isDate(text: string): boolean {
  if (!DATE_PATTERN.test(text)) {
    return false;
  }
  const midnight = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(midnight.getTime())) {
    return false;
  }
  // A day past the end of its month parses as a day of the next month.
  return midnight.toISOString().startsWith(text);
}

const DATE_PATTERN = new RegExp(`^${DATE}$`, "u");

/** Whether `text` is an ISO 8601 duration such as `P1D` or `PT30M`: a date part, then an optional time part after `T`, with at least one component. */
function isDuration(text: string): boolean {
  // This refuses `P` and `P1DT`, which the patterns of the two parts accept.
  if (!LAST_COMPONENT_PATTERN.test(text)) {
    return false;
  }
  const [datePart = "", timePart] = text.split(/T(.*)/su);
  if (!DURATION_DATE_PATTERN.test(datePart)) {
    return false;
  }
  return timePart === undefined || DURATION_TIME_PATTERN.test(timePart);
}

const LAST_COMPONENT_PATTERN = /\d[A-Z]$/u;
const DURATION_DATE_PATTERN = /^P(\d+Y)?(\d+M)?(\d+W)?(\d+D)?$/u;
const DURATION_TIME_PATTERN = /^(\d+H)?(\d+M)?(\d+(\.\d+)?S)?$/u;
