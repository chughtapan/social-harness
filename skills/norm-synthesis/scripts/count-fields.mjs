#!/usr/bin/env node
/**
 * Counts what checks the content of each candidate's messages: its message
 * types, its text rules, and its text fields that nothing checks.
 *
 * Usage, from the root of the checkout or package:
 *   node skills/norm-synthesis/scripts/count-fields.mjs <folder>
 *
 * <folder> is one candidate or a folder of candidates, as for check-norms.mjs.
 * Exits 2 if there is nothing to count or a candidate does not pass the
 * checker.
 */
import { Either } from "effect";
import { basename } from "node:path";
import {
  candidatesIn,
  exit,
  loadHarness,
  normTexts,
  publishedNorms,
  textRuleFields,
} from "./candidates.mjs";

const USAGE =
  "Usage: node skills/norm-synthesis/scripts/count-fields.mjs <folder>";

main();

async function main() {
  const folder = process.argv[2];
  if (folder === undefined) {
    exit(2, USAGE);
  }
  const candidates = candidatesIn(folder);
  if (candidates.length === 0) {
    exit(2, `No candidate in ${folder}: no .lisp file and no subfolder.`);
  }
  const harness = await loadHarness();
  for (const candidate of candidates) {
    const set = await publishedNorms(harness, normTexts(candidate));
    if (Either.isLeft(set)) {
      exit(2, `${basename(candidate)}: ${set.left} Run check-norms.mjs.`);
    }
    report(basename(candidate), set.right);
  }
}

/** Prints the counts for one candidate, then the fields behind them. */
function report(name, norms) {
  const messageTypes = norms.flatMap((norm) =>
    norm.messageTypes.map((messageType) => ({ norm, messageType })),
  );
  const textRules = messageTypes.flatMap(({ norm, messageType }) =>
    textRuleFields(messageType).map(
      (field) => `${norm.name}.${messageType.name}.${field}`,
    ),
  );
  const unchecked = messageTypes.flatMap(uncheckedText);
  const compared = unchecked.filter((text) => text.compared).length;
  console.log(`candidate ${name}`);
  console.log(
    `  ${norms.length} norm(s), ${messageTypes.length} message type(s), ` +
      `${textRules.length} text rule(s), ` +
      `${unchecked.length} unchecked text field(s), ` +
      `${compared} of them compared in a precondition`,
  );
  console.log(`  text rules: ${textRules.join(", ") || "none"}`);
  const paths = unchecked.map(
    (text) => `${text.path}${text.compared ? " (compared)" : ""}`,
  );
  console.log(`  unchecked text: ${paths.join(", ") || "none"}`);
}

/**
 * The strings of a message type with no format, at any depth of a field that
 * has no text rule, and whether the message type's precondition compares the
 * field.
 */
function uncheckedText({ norm, messageType }) {
  const ruled = textRuleFields(messageType);
  const read = fieldsRead(messageType.precondition);
  return Object.entries(messageType.fieldsSchema.properties)
    .filter(([field]) => !ruled.includes(field))
    .flatMap(([field, schema]) =>
      plainStrings(schema, `${norm.name}.${messageType.name}.${field}`).map(
        (path) => ({ path, compared: read.includes(field) }),
      ),
    );
}

/** The paths of the strings under a schema that have no format. */
function plainStrings(schema, path) {
  if (schema.type === "string") {
    return schema.format === undefined ? [path] : [];
  }
  if (schema.type === "array") {
    return plainStrings(schema.items ?? {}, `${path}[]`);
  }
  if (schema.type === "object") {
    return Object.entries(schema.properties ?? {}).flatMap(([name, child]) =>
      plainStrings(child, `${path}.${name}`),
    );
  }
  return [];
}

/** The names of the fields a condition reads. No condition reads none. */
function fieldsRead(condition) {
  if (Array.isArray(condition)) {
    return condition.flatMap(fieldsRead);
  }
  if (condition === null || typeof condition !== "object") {
    return [];
  }
  const own = typeof condition.field === "string" ? [condition.field] : [];
  return [...own, ...Object.values(condition).flatMap(fieldsRead)];
}
