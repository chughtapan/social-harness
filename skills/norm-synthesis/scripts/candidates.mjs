/**
 * What the norm-synthesis scripts share: the built harness, the candidates in
 * a folder, and the norms each candidate publishes.
 */
import { Effect, Either } from "effect";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const NORMS = resolve(import.meta.dirname, "../../../dist/norms/index.js");

/** Where the harness keeps the functions that take a condition apart. */
const INSTANCE = resolve(
  import.meta.dirname,
  "../../../dist/norms/instance.js",
);

/** The JSON Schema types of the fields a text rule can cover. */
const TEXT_RULE_TYPES = ["string", "array", "object"];

/**
 * The harness's norm functions. Plain text is off unless SHARNESS_PLAIN_TEXT
 * is already set, so a set is the candidate's norms without the built-in one.
 */
export async function loadHarness() {
  if (!existsSync(NORMS)) {
    exit(2, `The daemon is not built: ${NORMS} is missing. Run pnpm build.`);
  }
  process.env.SHARNESS_PLAIN_TEXT ??= "false";
  const { testsIn, valuesIn } = await import(pathToFileURL(INSTANCE).href);
  return { ...(await import(pathToFileURL(NORMS).href)), testsIn, valuesIn };
}

/** The name and published norms of each candidate under a folder. Exits if there is no candidate or one does not pass the checker. */
export async function publishedCandidates(harness, folder) {
  const candidates = candidatesIn(folder);
  if (candidates.length === 0) {
    exit(2, `No candidate in ${folder}: no .lisp file and no subfolder.`);
  }
  const published = [];
  for (const candidate of candidates) {
    const name = basename(candidate);
    const set = await publishedNorms(harness, normTexts(candidate));
    if (Either.isLeft(set)) {
      exit(2, `${name}: ${set.left} Run check-norms.mjs.`);
    }
    published.push({ name, norms: set.right });
  }
  return published;
}

/** The candidates under a folder: the folder when it holds documents, otherwise each of its subfolders. */
export function candidatesIn(folder) {
  if (!isDirectory(folder)) {
    return [];
  }
  if (normTexts(folder).size > 0) {
    return [resolve(folder)];
  }
  return readdirSync(folder)
    .map((entry) => resolve(folder, entry))
    .filter(isDirectory)
    .sort();
}

/** The text of each norm document of a candidate, under its file name. The documents are in the candidate or in its norms/ subfolder. */
export function normTexts(candidate) {
  const directory =
    lispFiles(candidate).length > 0 ? candidate : join(candidate, "norms");
  return new Map(
    lispFiles(directory).map((file) => [
      file,
      readFileSync(join(directory, file), "utf8"),
    ]),
  );
}

/** The norms a daemon would publish from the texts, or what is wrong with them, as an Either. */
export function publishedNorms({ serverNorms }, texts) {
  return Effect.runPromise(Effect.either(serverNorms(texts)));
}

/** The names of the fields of a message type that the firewall gives a text rule: each described string, list or record. */
export function textRuleFields({ fieldsSchema }) {
  return Object.entries(fieldsSchema.properties)
    .filter(
      ([, schema]) =>
        schema.description !== undefined &&
        TEXT_RULE_TYPES.includes(String(schema.type)),
    )
    .map(([name]) => name);
}

export function exit(status, message) {
  console.error(message);
  process.exit(status);
}

function lispFiles(folder) {
  return isDirectory(folder)
    ? readdirSync(folder)
        .filter((file) => file.endsWith(".lisp"))
        .sort()
    : [];
}

function isDirectory(path) {
  return existsSync(path) && statSync(path).isDirectory();
}
