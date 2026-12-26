#!/usr/bin/env node
/**
 * Checks candidate norm sets with the parser and the set check the daemon
 * runs at startup, with plain text off.
 *
 * Usage, from the root of the checkout or package:
 *   node skills/norm-synthesis/scripts/check-norms.mjs <folder>
 *
 * <folder> is one candidate or a folder of candidates. A candidate is a folder
 * that holds .lisp files, or one whose norms/ subfolder holds them. Exits 1 if
 * any document or set fails or a candidate holds no document, 2 if there is
 * nothing to check.
 */
import { Either } from "effect";
import { basename } from "node:path";
import {
  candidatesIn,
  exit,
  loadHarness,
  normTexts,
  publishedNorms,
} from "./candidates.mjs";

const USAGE =
  "Usage: node skills/norm-synthesis/scripts/check-norms.mjs <folder>";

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
  let failed = false;
  for (const candidate of candidates) {
    failed = (await check(candidate, harness)) || failed;
  }
  process.exit(failed ? 1 : 0);
}

/** Prints the result for each document of a candidate and for its set. Returns whether anything failed. */
async function check(candidate, harness) {
  console.log(`candidate ${basename(candidate)}`);
  const texts = normTexts(candidate);
  if (texts.size === 0) {
    console.log("  FAIL no .lisp file in this folder or in its norms/ folder");
    return true;
  }
  for (const [file, text] of texts) {
    const parsed = harness.parseNorm(text);
    console.log(
      Either.isLeft(parsed)
        ? `  FAIL ${file}: ${parsed.left}`
        : `  ok   ${file} (norm ${parsed.right.name})`,
    );
  }
  const set = await publishedNorms(harness, texts);
  if (Either.isLeft(set)) {
    console.log(`  FAIL set: ${set.left}`);
    return true;
  }
  const names = set.right.map(({ name }) => name).join(", ");
  console.log(`  ok   set: ${set.right.length} norm(s) published: ${names}`);
  return false;
}
