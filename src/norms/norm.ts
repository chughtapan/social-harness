/**
 * @file The data model of a norm. The parser produces these values and the
 * structure check runs on them. Every type here is plain data that prints
 * as JSON.
 *
 * An act is one message's content: a performative, a norm name and field
 * values. A performative is the name of a kind of act, such as `offer`. An
 * instance is one run of a norm in a conversation, from an act that starts
 * it to an act that ends it. A fact is a named flag of an instance, which
 * acts set and clear.
 *
 * A norm is a set of forms, one per performative. A form says which fields
 * an act carries, who may send it, which facts must be set first, and which
 * facts it sets and clears.
 */

import { Predicate } from "effect";

/** The member of a conversation that sends a message: the client or the server agent. */
export type Role = "client" | "server";

/**
 * One norm. `document` is the text it was compiled from, and `digest` is
 * the SHA-256 of that text.
 */
export interface Norm {
  readonly name: string;
  readonly description: string;
  readonly forms: readonly Form[];
  readonly document: string;
  readonly digest: string;
}

/**
 * The form of one performative, including its turn rule: the conditions
 * for sending an act of it.
 *
 * The form requires all of these: `by` permits the sender, every fact in
 * `when` is set, fewer than `max` acts of this performative were sent in
 * the instance, the `delay` has passed, and every relation in `relations`
 * is satisfied. The structure check also requires a valid reply reference.
 *
 * `starts` means the act starts an instance, and `ends` means it ends one.
 * When an act that does not end the instance passes, the facts in `clears`
 * are cleared and then the facts in `sets` are set.
 */
export interface Form {
  readonly performative: string;
  readonly by: Senders;
  readonly fields: readonly Field[];
  readonly starts: boolean;
  readonly ends: boolean;
  readonly when: readonly string[];
  readonly clears: readonly string[];
  readonly sets: readonly string[];
  readonly max?: number;
  readonly delay?: Delay;
  readonly relations: readonly Relation[];
}

/**
 * Who may send an act: a member with one of `roles`, or the member that
 * received the message which set `fact`.
 */
export type Senders =
  | { readonly kind: "roles"; readonly roles: readonly Role[] }
  | { readonly kind: "recipient"; readonly fact: string };

/**
 * One field of a form or of a record. An act must include it unless it is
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
 * A required wait before an act. The earlier act that set `fact` carries a
 * number of seconds in its field `secondsField`. The new act may be sent
 * only once that many seconds have passed since the earlier act.
 */
export interface Delay {
  readonly fact: string;
  readonly secondsField: string;
}

/**
 * A constraint between a field of this act and a field of an earlier act.
 * `field` must equal the source field (`equals`), be one of its items
 * (`member`), or have only items found in it (`subset`).
 */
export interface Relation {
  readonly operator: "equals" | "member" | "subset";
  readonly field: string;
  readonly source: { readonly act: EarlierAct; readonly field: string };
}

/** A reference to an earlier act in the reply chain: the latest act with a given performative, or the act that set a given fact. */
export type EarlierAct =
  | { readonly kind: "performative"; readonly performative: string }
  | { readonly kind: "fact"; readonly fact: string };

/** A field's value: any JSON value except null. */
export type FieldValue =
  | string
  | number
  | boolean
  | readonly FieldValue[]
  | { readonly [name: string]: FieldValue };

/** One act. `fields` maps each field name the act includes to its value. */
export interface Act {
  readonly performative: string;
  readonly norm: string;
  readonly fields: Readonly<Record<string, FieldValue>>;
}

/**
 * Whether `text` is a valid name for a norm, performative, field or fact: a
 * lowercase letter followed by lowercase letters, digits or hyphens, at
 * most 64 characters in all.
 */
export function isName(text: string): boolean {
  return /^[a-z][a-z0-9-]{0,63}$/u.test(text);
}

/** Whether a value is a list, rather than a record or a single value. */
export function isList(value: FieldValue): value is readonly FieldValue[] {
  return Array.isArray(value);
}

/** Finds a form's field by name, or returns undefined. */
export function fieldOf(form: Form, name: string): Field | undefined {
  return form.fields.find((field) => field.name === name);
}

/** The field types whose text the decision provider can judge. */
const JUDGED: readonly string[] = ["string", "list", "record"];

/**
 * The fields of a form that the decision provider judges: string, list and
 * record fields that have a description. `subject` is how the field's text
 * rule refers to it. Numbers and booleans are never judged.
 */
export function judgedFields(form: Form) {
  return form.fields.flatMap((field) =>
    field.description === undefined || !JUDGED.includes(field.type)
      ? []
      : [
          {
            name: field.name,
            subject:
              field.type === "list" ? `each item of ${field.name}` : field.name,
            description: field.description,
          },
        ],
  );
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

/** Whether `actual` satisfies the operator against `expected`: equal to it, one of its items, or a subset of its items. */
export function isSatisfied(
  operator: Relation["operator"],
  actual: unknown,
  expected: unknown,
) {
  const among = (item: unknown) =>
    Array.isArray(expected) && expected.some((other) => isEqual(item, other));
  switch (operator) {
    case "equals":
      return isEqual(actual, expected);
    case "member":
      return among(actual);
    case "subset":
      return Array.isArray(actual) && actual.every(among);
    default: {
      const exhaustive: never = operator;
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

/** Whether two values are the same: lists in the same order, and records with the same fields in any order. */
function isEqual(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((item, index) => {
        const other: unknown = right[index];
        return other !== undefined && isEqual(item, other);
      })
    );
  }
  if (!Predicate.isRecord(left) || !Predicate.isRecord(right)) {
    return left === right;
  }
  const names = Object.keys(left);
  return (
    names.length === Object.keys(right).length &&
    names.every((name) => {
      const mine = left[name];
      const theirs = Object.hasOwn(right, name) ? right[name] : undefined;
      return (
        mine !== undefined && theirs !== undefined && isEqual(mine, theirs)
      );
    })
  );
}
