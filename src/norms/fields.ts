/**
 * @file The formats a string field can require, and whether the fields of a
 * message meet their JSON Schema.
 */

import { Ajv, type ErrorObject } from "ajv";
import { Record as Records } from "effect";
import type { ParsedMessage } from "./instance.js";

const DATE = String.raw`(\d{4})-(\d{2})-(\d{2})`;

const DATE_PATTERN = new RegExp(`^${DATE}$`, "u");

const TIME = String.raw`([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)`;
const TIME_PATTERN = new RegExp(`^${TIME}$`, "u");

const DATE_TIME_PATTERN = new RegExp(`^${DATE}T${TIME}$`, "u");

const LAST_COMPONENT_PATTERN = /\d[A-Z]$/u;
const DURATION_DATE_PATTERN = /^P(\d+Y)?(\d+M)?(\d+W)?(\d+D)?$/u;
const DURATION_TIME_PATTERN = /^(\d+H)?(\d+M)?(\d+(\.\d+)?S)?$/u;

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

const validator = new Ajv({
  allErrors: true,
  ownProperties: true,
  addUsedSchema: false,
});
for (const [name, isWritten] of Records.toEntries(formats)) {
  validator.addFormat(name, isWritten);
}

/** Returns each way the content of a message breaks the fields schema of its message type, in words. */
export function fieldViolations({
  header,
  content,
}: ParsedMessage): readonly string[] {
  const validate = validator.compile(header.messageType.fieldsSchema);
  if (validate(content)) {
    return [];
  }
  const errors = validate.errors ?? [];
  return errors.map(describeFieldError);
}

function describeFieldError(error: ErrorObject): string {
  if (error.keyword === "additionalProperties") {
    const name = String(error.params.additionalProperty);
    return `Unexpected field ${error.instancePath}/${name}.`;
  }
  return validator.errorsText([error], { dataVar: "fields" });
}

function isTime(text: string): boolean {
  return TIME_PATTERN.test(text);
}

function isDateTime(text: string): boolean {
  if (!DATE_TIME_PATTERN.test(text)) {
    return false;
  }
  const date = text.slice(0, "YYYY-MM-DD".length);
  return isDate(date);
}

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
