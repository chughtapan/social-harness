#!/usr/bin/env node
/**
 * Prints what a stated limit of each candidate's norms must rest on: which
 * agent can start an instance again, what each message type reads and changes,
 * and how many times one instance can set each fact.
 *
 * Usage, from the root of the checkout or package:
 *   node skills/norm-synthesis/scripts/count-limits.mjs <folder>
 *
 * <folder> is one candidate or a folder of candidates, as for check-norms.mjs.
 * Exits 2 if there is nothing to count or a candidate does not pass the
 * checker.
 *
 * Every count is an upper bound for one instance. A message type with no
 * :max-per-instance can still have one: when its precondition needs a fact
 * that its effect clears, it is sent at most once each time that fact is set.
 */
import { exit, loadHarness, publishedCandidates } from "./candidates.mjs";

const USAGE =
  "Usage: node skills/norm-synthesis/scripts/count-limits.mjs <folder>";

const AGENTS = ["client", "server"];

main();

async function main() {
  const folder = process.argv[2];
  if (folder === undefined) {
    exit(2, USAGE);
  }
  const harness = await loadHarness();
  for (const { name, norms } of await publishedCandidates(harness, folder)) {
    console.log(`candidate ${name}`);
    for (const norm of norms) {
      report(norm, harness);
    }
  }
}

/** Prints who starts and ends the instances of a norm, its message types, and its facts with the message types that set them. */
function report({ name, messageTypes }, harness) {
  const bounds = boundsIn(messageTypes, harness);
  console.log(`  norm ${name}`);
  console.log(
    `    started by: ${sendersOf(messageTypes, "startInstance")}; ` +
      `ended by: ${sendersOf(messageTypes, "endInstance")}`,
  );
  for (const agent of AGENTS) {
    console.log(`    ${restart(agent, messageTypes)}`);
  }
  console.log("    message types:");
  for (const messageType of messageTypes) {
    const bound = bounds.get(messageType.name);
    console.log(
      `      ${messageType.name} (${messageType.sender}, ${describeLimit(messageType, bound)}): ` +
        describeChanges(messageType, harness),
    );
  }
  const facts = factsSet(messageTypes);
  console.log(
    `    times one instance can set each fact:${facts.size === 0 ? " none is set" : ""}`,
  );
  for (const fact of facts) {
    console.log(`      ${fact}: ${describeGroup(fact, messageTypes, bounds)}`);
  }
}

/** The agents that can send a message type with this effect, each with the message types. */
function sendersOf(messageTypes, effect) {
  const senders = AGENTS.map((agent) => [
    agent,
    sentWith(agent, messageTypes, effect),
  ]).filter(([, names]) => names.length > 0);
  return senders
    .map(([agent, names]) => `${agent} (${names.join(", ")})`)
    .join(", ");
}

/** Whether a limit on an agent's messages lasts the conversation, as a sentence. */
function restart(agent, messageTypes) {
  const ends = sentWith(agent, messageTypes, "endInstance").length > 0;
  const starts = sentWith(agent, messageTypes, "startInstance").length > 0;
  const other = AGENTS.find((name) => name !== agent);
  if (ends && starts) {
    return `The ${agent} can end the instance and start it again, so a limit on its messages is per instance and NOT per conversation.`;
  }
  if (ends) {
    return `The ${agent} can end the instance but not start it again: a limit on its messages is per conversation unless the ${other} starts another instance.`;
  }
  return `The ${agent} cannot end the instance: a limit on its messages is per conversation unless the ${other} ends the instance.`;
}

/** The names of the message types an agent can send that have this effect. */
function sentWith(agent, messageTypes, effect) {
  return messageTypes
    .filter(
      (messageType) =>
        messageType.effect?.[effect] &&
        [agent, "either"].includes(messageType.sender),
    )
    .map(({ name }) => name);
}

/** The limit of a message type, then its bound when that is lower. */
function describeLimit(messageType, { count, facts }) {
  const limit = ownLimit(messageType);
  const own = describeOwnLimit(messageType);
  return count < limit
    ? `${own}, but at most ${count}: once each time ${facts.join(" or ")} is set`
    : own;
}

function describeOwnLimit({ effect, maxPerInstance }) {
  if (effect?.startInstance || effect?.endInstance) {
    return "once per instance";
  }
  return maxPerInstance === undefined
    ? "NO LIMIT"
    : `:max-per-instance ${maxPerInstance}`;
}

/** What a message type does to the instance and its facts, and the facts its precondition reads. */
function describeChanges({ precondition, effect }, harness) {
  const read = new Set(
    harness.testsIn(precondition).flatMap((test) => factsReadBy(test, harness)),
  );
  const changes = [
    effect?.startInstance && "starts the instance",
    effect?.endInstance && "ends the instance",
    read.size > 0 && `reads ${[...read].join(", ")}`,
    effect?.clearFacts?.length > 0 && `clears ${effect.clearFacts.join(", ")}`,
    effect?.setFacts && `sets ${Object.keys(effect.setFacts).join(", ")}`,
  ].filter(Boolean);
  return changes.join("; ") || "changes nothing";
}

/** The facts the message types set, each once. */
function factsSet(messageTypes) {
  return new Set(
    messageTypes.flatMap(({ effect }) => Object.keys(effect?.setFacts ?? {})),
  );
}

/** The sum of the limits of the message types that set a fact, then the sum of their bounds when that is lower. */
function describeGroup(fact, messageTypes, bounds) {
  const group = settersOf(fact, messageTypes);
  const unlimited = group.filter((type) => ownLimit(type) === Infinity);
  const limits = group.map((type) => [type.name, ownLimit(type)]);
  const counts = group.map(({ name }) => [name, bounds.get(name).count]);
  const byLimits =
    unlimited.length > 0
      ? `UNBOUNDED sum, no limit on ${unlimited.map(({ name }) => name).join(", ")}`
      : `at most ${describeSum(limits)}`;
  if (total(counts) < total(limits)) {
    return `${byLimits}; still at most ${describeSum(counts)}, by the facts each clears`;
  }
  return unlimited.length > 0
    ? `${byLimits} (set by ${group.map(({ name }) => name).join(", ")})`
    : byLimits;
}

function describeSum(counts) {
  const terms = counts.map(([name, count]) => `${name} ${count}`);
  return `${total(counts)} = ${terms.join(" + ")}`;
}

function total(counts) {
  return counts.reduce((sum, [, count]) => sum + count, 0);
}

/**
 * How many messages of each type one instance can permit at most, under the
 * type's name, with the facts that give the bound when the type's own limit
 * does not.
 */
function boundsIn(messageTypes, harness) {
  const bounds = new Map(
    messageTypes.map((type) => [type.name, { count: ownLimit(type) }]),
  );
  // Each pass can lower a bound that another rests on. A bound is a whole number or Infinity, so the passes end.
  let lowered = true;
  while (lowered) {
    lowered = false;
    for (const messageType of messageTypes) {
      for (const facts of factsUsedUp(messageType, harness)) {
        const setters = new Set(
          facts.flatMap((fact) => settersOf(fact, messageTypes)),
        );
        const count = total(
          [...setters].map(({ name }) => [name, bounds.get(name).count]),
        );
        if (count < bounds.get(messageType.name).count) {
          bounds.set(messageType.name, { count, facts });
          lowered = true;
        }
      }
    }
  }
  return bounds;
}

/** How many messages of a type its own declaration lets one instance permit. */
function ownLimit({ effect, maxPerInstance }) {
  return effect?.startInstance || effect?.endInstance
    ? 1
    : (maxPerInstance ?? Infinity);
}

function settersOf(fact, messageTypes) {
  return messageTypes.filter(({ effect }) =>
    Object.hasOwn(effect?.setFacts ?? {}, fact),
  );
}

/**
 * Groups of facts of which every message of a type uses up at least one: the
 * precondition needs one of the group to be set, and the effect clears them
 * all.
 */
function factsUsedUp({ precondition, effect }, harness) {
  const cleared = effect?.clearFacts ?? [];
  return precondition === undefined
    ? []
    : factsNeeded(precondition, cleared, harness);
}

/** The groups of cleared facts of which a condition needs at least one to be set. A negated condition needs none. */
function factsNeeded(condition, cleared, harness) {
  if ("and" in condition) {
    return condition.and.flatMap((part) => factsNeeded(part, cleared, harness));
  }
  if ("or" in condition) {
    return condition.or
      .map((part) => factsNeeded(part, cleared, harness))
      .reduce((groups, others) =>
        groups.flatMap((group) =>
          others.map((other) => [...new Set([...group, ...other])]),
        ),
      );
  }
  if ("not" in condition) {
    return [];
  }
  return factsReadBy(condition, harness)
    .filter((fact) => cleared.includes(fact))
    .map((fact) => [fact]);
}

/** The facts a test reads. The test does not hold unless each is set. */
function factsReadBy(test, { valuesIn }) {
  return valuesIn(test)
    .filter((value) => "fact" in value)
    .map(({ fact }) => fact);
}
