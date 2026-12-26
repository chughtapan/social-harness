#!/usr/bin/env node
/**
 * Checks candidate norm sets with the parser and the set check the daemon
 * runs at startup.
 *
 * Usage, from the root of the checkout or package:
 *   node skills/norm-synthesis/scripts/check-norms.mjs <folder>
 *
 * <folder> is one candidate or a folder of candidates. A candidate is a folder
 * that holds .lisp files, or one whose norms/ subfolder holds them. Exits 1 if
 * any document or set fails, 2 if there is nothing to check.
 */
import { Effect, Either } from "effect";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const NORMS = resolve(import.meta.dirname, "../../../dist/norms/index.js");

main();

async function main() {
  const folder = process.argv[2];
  if (folder === undefined || !isDirectory(folder)) {
    exit(
      2,
      "Usage: node skills/norm-synthesis/scripts/check-norms.mjs <folder>",
    );
  }
  if (!existsSync(NORMS)) {
    exit(2, `The daemon is not built: ${NORMS} is missing. Run pnpm build.`);
  }
  const norms = await import(pathToFileURL(NORMS).href);
  const candidates = candidatesIn(resolve(folder));
  if (candidates.length === 0) {
    exit(2, `No .lisp files in ${folder} or its subfolders.`);
  }
  let failed = false;
  for (const candidate of candidates) {
    failed = (await check(candidate, norms)) || failed;
  }
  process.exit(failed ? 1 : 0);
}

/** Prints the result for each document of a candidate and for its set. Returns whether anything failed. */
async function check(candidate, { parseNorm, serverNorms }) {
  console.log(`candidate ${basename(candidate)}`);
  const directory = normsDirectory(candidate);
  const texts = new Map(
    lispFiles(directory).map((file) => [
      file,
      readFileSync(join(directory, file), "utf8"),
    ]),
  );
  for (const [file, text] of texts) {
    const parsed = parseNorm(text);
    console.log(
      Either.isLeft(parsed)
        ? `  FAIL ${file}: ${parsed.left}`
        : `  ok   ${file} (norm ${parsed.right.name})`,
    );
  }
  const set = await Effect.runPromise(Effect.either(serverNorms(texts)));
  console.log(
    Either.isLeft(set)
      ? `  FAIL set: ${set.left}`
      : `  ok   set: ${set.right.length} norm(s) published`,
  );
  return Either.isLeft(set);
}

function candidatesIn(folder) {
  if (lispFiles(normsDirectory(folder)).length > 0) {
    return [folder];
  }
  return readdirSync(folder)
    .map((entry) => join(folder, entry))
    .filter((entry) => lispFiles(normsDirectory(entry)).length > 0)
    .sort();
}

/** The folder that holds a candidate's documents: the candidate, or its norms/ subfolder. */
function normsDirectory(candidate) {
  return lispFiles(candidate).length > 0 ? candidate : join(candidate, "norms");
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

function exit(status, message) {
  console.error(message);
  process.exit(status);
}
