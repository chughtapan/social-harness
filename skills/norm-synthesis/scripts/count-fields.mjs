#!/usr/bin/env node
/**
 * Counts what checks the content of each candidate's messages: its message
 * types, its text rules, its text fields that nothing checks, and its nested
 * text fields. A field inside a record or an inner list is nested. The norm
 * language gives it no description, so without a format only the text rule of
 * the top-level field that encloses it covers it.
 *
 * Usage, from the root of the checkout or package:
 *   node skills/norm-synthesis/scripts/count-fields.mjs <folder>
 *
 * <folder> is one candidate or a folder of candidates, as for check-norms.mjs.
 * Exits 2 if there is nothing to count or a candidate does not pass the
 * checker.
 */
import {
  exit,
  loadHarness,
  publishedCandidates,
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
  const harness = await loadHarness();
  for (const { name, norms } of await publishedCandidates(harness, folder)) {
    report(name, norms);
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
  const enclosing = messageTypes.flatMap(enclosingRules);
  const nested = enclosing.flatMap(({ paths }) => paths);
  console.log(`candidate ${name}`);
  console.log(
    `  ${norms.length} norm(s), ${messageTypes.length} message type(s), ` +
      `${textRules.length} text rule(s), ` +
      `${unchecked.length} unchecked text field(s), ` +
      `${compared} of them compared in a precondition, ` +
      `${nested.length} nested text field(s) covered only by the enclosing field's text rule`,
  );
  console.log(`  text rules: ${textRules.join(", ") || "none"}`);
  const paths = unchecked.map(
    (text) => `${text.path}${text.compared ? " (compared)" : ""}`,
  );
  console.log(`  unchecked text: ${paths.join(", ") || "none"}`);
  console.log(
    `  nested text, by the text rule that covers it:${enclosing.length === 0 ? " none" : ""}`,
  );
  for (const { rule, paths: covered } of enclosing) {
    console.log(`    ${rule}: ${covered.join(", ")}`);
  }
}

/** Each text rule of a message type that is all that covers some nested strings, with the paths of those strings inside its field. */
function enclosingRules({ norm, messageType }) {
  return textRuleFields(messageType)
    .map((field) => ({
      rule: `${norm.name}.${messageType.name}.${field}`,
      paths: plainStrings(messageType.fieldsSchema.properties[field], "")
        // The rule of a string or of a list of strings judges the text itself.
        .filter((path) => path !== "" && path !== "[]"),
    }))
    .filter(({ paths }) => paths.length > 0);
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
