/** @file Parsed norm declarations and constraints shared by the compiler and the norm service. */

import { type Brand, Schema } from "effect";
import type { Condition, Effect, Sender } from "./message-type.js";

/** The message type within its norm. */
export const messageTypeName = Schema.NonEmptyString.pipe(
  Schema.brand("MessageTypeName"),
);
/**
 * The message type within its norm.
 *
 * @category Norm definition
 */
export type MessageTypeName = Brand.Branded<string, "MessageTypeName">;

/** A norm and the document it was compiled from. */
export interface Norm {
  readonly name: string;
  readonly description: string;
  readonly forms: readonly Form[];
  readonly document: string;
}

/** One message declaration before the compiler converts its fields to JSON Schema. */
export interface Form {
  readonly name: MessageTypeName;
  readonly sender: Sender;
  readonly fields: readonly Field[];
  readonly maxPerInstance?: number;
  readonly precondition?: Condition;
  readonly effect: Effect;
}

/**
 * One field of a form or of a record. A message must include it unless it is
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

/**
 * The formats a string field can require, as JSON Schema defines them:
 * an RFC 3339 `date`, `time` or `date-time`, or an ISO 8601 `duration`.
 */
export const FORMATS = ["date", "time", "date-time", "duration"] as const;
/** One of {@link FORMATS}. */
export type Format = (typeof FORMATS)[number];

/**
 * Whether `text` is a valid name for a norm, message type, field or fact: a
 * lowercase letter followed by lowercase letters, digits or hyphens, at
 * most 64 characters in all.
 */
export function isName(text: string): boolean {
  return /^[a-z][a-z0-9-]{0,63}$/u.test(text);
}

/** Finds a form's field by name, or returns undefined. */
export function fieldOf(form: Form, name: string): Field | undefined {
  return form.fields.find((field) => field.name === name);
}

/** The field types whose text the decision provider can judge. */
const JUDGED: readonly string[] = ["string", "list", "record"];

/** The decision provider judges each described string, list or record. */
export function judgedFields(norm: string, form: Form) {
  return form.fields.flatMap(({ name, type, description }) => {
    if (description === undefined || !JUDGED.includes(type)) {
      return [];
    }
    const subject = type === "list" ? `each item of ${name}` : name;
    return [
      {
        field: name,
        id: `${norm}.${form.name}.${name}`,
        text: `${subject} must contain only what its description says: ${description}`,
      },
    ];
  });
}

const DATE = String.raw`(\d{4})-(\d{2})-(\d{2})`;
const TIME = String.raw`([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)`;
/**
 * Whether `text` is written in `format`. A date must also be a real calendar
 * date, so `2026-02-30` is not one. Letters are upper case.
 */
export function hasFormat(text: string, format: Format): boolean {
  switch (format) {
    case "date":
      return new RegExp(`^${DATE}$`, "u").test(text) && isCalendarDate(text);
    case "time":
      return new RegExp(`^${TIME}$`, "u").test(text);
    case "date-time":
      return (
        new RegExp(`^${DATE}T${TIME}$`, "u").test(text) &&
        isCalendarDate(text.slice(0, 10))
      );
    case "duration":
      return isDuration(text);
    default: {
      const exhaustive: never = format;
      return exhaustive;
    }
  }
}

/** Whether `text` is an ISO 8601 duration such as `P1D` or `PT30M`: a date part, then an optional time part after `T`, with at least one component. */
function isDuration(text: string): boolean {
  const [days = "", time, ...more] = text.slice(1).split("T");
  if (!text.startsWith("P") || more.length > 0 || time === "") {
    return false;
  }
  return (
    days + (time ?? "") !== "" &&
    /^(\d+Y)?(\d+M)?(\d+W)?(\d+D)?$/u.test(days) &&
    /^(\d+H)?(\d+M)?(\d+(\.\d+)?S)?$/u.test(time ?? "")
  );
}

/** Whether a `YYYY-MM-DD` text names a day that exists. */
function isCalendarDate(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(date);
}
