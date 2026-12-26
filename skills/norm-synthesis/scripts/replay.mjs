#!/usr/bin/env node
/**
 * Sends scripted conversations through the checks the firewall makes from a
 * candidate's norms: the message type, the fields, then the sender, the
 * instance, the limit and the precondition. No agent chooses the messages and
 * no text rule is judged.
 *
 * Usage, from the root of the checkout or package:
 *   node skills/norm-synthesis/scripts/replay.mjs <candidate> <script.json>
 *
 * The script is a list of conversations:
 *   [{ "name": "...", "messages": [
 *     { "sender": "client", "norm": "...", "type": "...", "fields": {},
 *       "at": 0, "expect": "blocked", "feedback": "..." } ] }]
 * `fields`, `at`, `expect` and `feedback` are optional. `at` is seconds since
 * the conversation began and defaults to the message before. `feedback` is
 * part of the feedback the message must be blocked with. Exits 1 if a message
 * with `expect` gets the other result or one with `feedback` is not blocked
 * with it, 2 if the candidate or script cannot be read.
 */
import { Either } from "effect";
import { readFileSync } from "node:fs";
import {
  exit,
  loadHarness,
  normTexts,
  publishedNorms,
  textRuleFields,
} from "./candidates.mjs";

const USAGE =
  "Usage: node skills/norm-synthesis/scripts/replay.mjs <candidate> <script.json>";

main();

async function main() {
  const [candidate, scriptPath] = process.argv.slice(2);
  if (candidate === undefined || scriptPath === undefined) {
    exit(2, USAGE);
  }
  const harness = await loadHarness();
  const set = await publishedNorms(harness, normTexts(candidate));
  if (Either.isLeft(set)) {
    exit(2, `${set.left} Run check-norms.mjs on ${candidate}.`);
  }
  const conversations = JSON.parse(readFileSync(scriptPath, "utf8"));
  let unexpected = 0;
  for (const conversation of conversations) {
    unexpected += replay(conversation, set.right, harness);
  }
  console.log(
    unexpected === 0
      ? "Every message with an expected result got it."
      : `${unexpected} message(s) did not get the expected result.`,
  );
  process.exit(unexpected === 0 ? 0 : 1);
}

/** Prints the result of each message of one conversation. Returns how many differ from what the script expects. */
function replay({ name, messages }, norms, harness) {
  console.log(`conversation ${name}`);
  const activeInstances = new Map();
  let at = 0;
  let unexpected = 0;
  for (const [position, scripted] of messages.entries()) {
    at = scripted.at ?? at;
    const feedback = send(scripted, at, norms, activeInstances, harness);
    const result = feedback === undefined ? "allowed" : "blocked";
    const missed = missedExpectation(scripted, result, feedback);
    unexpected += missed === undefined ? 0 : 1;
    const label = `${scripted.sender} ${scripted.norm}.${scripted.type}`;
    const detail =
      feedback === undefined
        ? unjudged(scripted, norms, harness)
        : `: ${feedback.join(" ")}`;
    const mark = missed === undefined ? "" : `  <- expected ${missed}`;
    console.log(
      `  ${String(position).padStart(2)} ${label}  ${result}${detail}${mark}`,
    );
  }
  const active = [...activeInstances.keys()].join(", ") || "none";
  console.log(`  active instances at the end: ${active}`);
  return unexpected;
}

/** What the script expects of a message and did not get, in words, or nothing if it got everything. */
function missedExpectation(scripted, result, feedback) {
  if (scripted.expect !== undefined && scripted.expect !== result) {
    return scripted.expect;
  }
  const part = scripted.feedback;
  if (part === undefined || feedback?.join(" ").includes(part)) {
    return undefined;
  }
  return `blocked with feedback containing ${JSON.stringify(part)}`;
}

/**
 * Checks one message as the firewall does and, if it is allowed, starts,
 * updates or ends the instance of its norm. Returns the feedback its sender
 * would read, or nothing if the norms allow it.
 */
function send(scripted, at, norms, activeInstances, harness) {
  const { sender, norm, type, fields } = scripted;
  const message = { sender, fields: { ...fields, norm, type } };
  const parsed = harness.parseMessage(norms, { message, timestamp: at * 1000 });
  if (Either.isLeft(parsed)) {
    return [parsed.left];
  }
  const instance = activeInstances.get(norm);
  const violations = [
    harness.fieldViolations(parsed.right),
    harness.sequenceViolations(parsed.right, instance),
  ];
  const feedback = violations.find((found) => found.length > 0);
  if (feedback !== undefined) {
    return feedback;
  }
  const updated = harness.updateInstance(parsed.right, instance);
  if (updated === undefined) {
    activeInstances.delete(norm);
  } else {
    activeInstances.set(norm, updated);
  }
  return undefined;
}

/** A note naming the fields of an allowed message whose text rules were not judged. */
function unjudged({ norm, type, fields }, norms, harness) {
  const messageType = harness.findMessageType(norms, { norm, type });
  const sent = textRuleFields(messageType).filter((field) =>
    Object.hasOwn(fields ?? {}, field),
  );
  return sent.length > 0 ? ` (text rules not judged: ${sent.join(", ")})` : "";
}
