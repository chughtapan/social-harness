/** @file Checks message content against the JSON Schema for its type. */

import { Ajv, type ErrorObject } from "ajv";
import { Record as Records } from "effect";
import type { ParsedMessage } from "./instance.js";

const DATE = String.raw`(\d{4})-(\d{2})-(\d{2})`;

const DATE_PATTERN = new RegExp(`^${DATE}$`, "u");

const TIME = String.raw`([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)`;
const TIME_PATTERN = new RegExp(`^${TIME}$`, "u");

const DATE_TIME_PATTERN = new RegExp(`^${DATE}T${TIME}$`, "u");

/** ISO 8601 allows a decimal fraction only in the last component, after a point or a comma. */
const LAST_FRACTION_PATTERN = /[.,]\d+(?=[A-Z]$)/u;
const LAST_COMPONENT_PATTERN = /\d[A-Z]$/u;
const DURATION_DATE_PATTERN = /^P(\d+Y)?(\d+M)?(\d+W)?(\d+D)?$/u;
const DURATION_TIME_PATTERN = /^(\d+H)?(\d+M)?(\d+S)?$/u;

/**
 * String fields support RFC 3339 dates, times and date-times and ISO 8601
 * durations. Use uppercase letters and valid calendar dates.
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

/** Returns feedback for each field error or an empty list on success. */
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

function isDuration(text: string): boolean {
  const whole = text.replace(LAST_FRACTION_PATTERN, "");
  // This refuses `P` and `P1DT`, which the patterns of the two parts accept.
  if (!LAST_COMPONENT_PATTERN.test(whole)) {
    return false;
  }
  const [datePart = "", timePart] = whole.split(/T(.*)/su);
  if (!DURATION_DATE_PATTERN.test(datePart)) {
    return false;
  }
  return timePart === undefined || DURATION_TIME_PATTERN.test(timePart);
}
