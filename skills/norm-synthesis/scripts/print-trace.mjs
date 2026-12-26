#!/usr/bin/env node
/**
 * Prints a trace file without its outcome records: first its keys, then the
 * events of each conversation.
 *
 * Usage:
 *   node skills/norm-synthesis/scripts/print-trace.mjs <file> [--hide <keys>]
 *   node skills/norm-synthesis/scripts/print-trace.mjs <file> --list <path>
 *     [--messages <key>=<values>] [--hide <keys>]
 *
 * <file> is JSON, or JSON Lines read as one list. With no --list it prints
 * each key path with its type and count, and no value. --list names the lists
 * of events by key path, such as `chats.events`, or `.` for the file itself,
 * and prints each list's events in order. --messages says which events are
 * messages, such as `kind=user,assistant`: those are numbered from 0 in each
 * list and printed whole, and every other event is cut short.
 *
 * A key named in HIDDEN or in --hide is never printed with its value, at any
 * depth. Lists are separated by commas. Exits 2 if the file or a path cannot
 * be read.
 */
import { readFileSync } from "node:fs";

/** The keys that hold outcome records in the traces seen so far. */
const HIDDEN = ["outcome", "note", "why", "error", "grade", "verdict"];

/** How many characters of an event that is not a message are printed. */
const CUT = 200;

const USAGE =
  "Usage: node skills/norm-synthesis/scripts/print-trace.mjs <file> " +
  "[--list <path>] [--messages <key>=<values>] [--hide <keys>]";

main();

function main() {
  const { file, list, messages, hide } = options(process.argv.slice(2));
  if (file === undefined) {
    exit(USAGE);
  }
  const hidden = new Set([...HIDDEN, ...hide]);
  const trace = read(file);
  if (list === undefined) {
    printKeys(trace, hidden);
  } else {
    printEvents(trace, list, messages, hidden);
  }
}

/** The file and the flags of a command line. */
function options(args) {
  const flags = {};
  const rest = [];
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index];
    if (name.startsWith("--")) {
      index += 1;
      flags[name.slice(2)] = args[index];
    } else {
      rest.push(name);
    }
  }
  const [key, values] = (flags.messages ?? "").split("=");
  return {
    file: rest[0],
    list: flags.list,
    messages: flags.messages && { key, values: (values ?? "").split(",") },
    hide: (flags.hide ?? "").split(",").filter((name) => name !== ""),
  };
}

function read(file) {
  try {
    const text = readFileSync(file, "utf8");
    return file.endsWith(".jsonl")
      ? text
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line))
      : JSON.parse(text);
  } catch (error) {
    return exit(`Cannot read ${file}: ${error.message}`);
  }
}

/** Prints every key path with the types of its values and how many there are. */
function printKeys(trace, hidden) {
  const paths = new Map();
  countKeys(trace, "", hidden, paths);
  const width = Math.max(...[...paths.keys()].map((path) => path.length));
  for (const [path, types] of paths) {
    const counts = [...types].map(([type, count]) => `${type} x${count}`);
    console.log(`${path.padEnd(width)}  ${counts.join(", ")}`);
  }
}

/** Adds the value at a path, and everything under it that is not hidden, to the counts. */
function countKeys(value, path, hidden, paths) {
  if (Array.isArray(value)) {
    count(paths, path || ".", `list of ${value.length}`);
    for (const item of value) {
      countKeys(item, `${path}[]`, hidden, paths);
    }
    return;
  }
  if (value === null || typeof value !== "object") {
    count(paths, path || ".", value === null ? "null" : typeof value);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const childPath = path === "" ? key : `${path}.${key}`;
    if (hidden.has(key)) {
      count(paths, childPath, "hidden");
    } else {
      countKeys(child, childPath, hidden, paths);
    }
  }
}

function count(paths, path, type) {
  const types = paths.get(path) ?? new Map();
  types.set(type, (types.get(type) ?? 0) + 1);
  paths.set(path, types);
}

/** Prints the events of each list at the path, under a line that names the list. */
function printEvents(trace, path, messages, hidden) {
  const keys = path === "." ? [] : path.split(".");
  const lists = listsAt(trace, keys, "", {});
  if (lists.length === 0) {
    exit(`No list at ${path}. Run without --list to see the key paths.`);
  }
  for (const { name, parent, events } of lists) {
    console.log(`\n## ${name} ${JSON.stringify(scalars(parent, hidden))}`);
    let position = 0;
    for (const event of events) {
      const text = JSON.stringify(visible(event, hidden));
      if (messages === undefined) {
        console.log(`     ${cut(text)}`);
      } else if (messages.values.includes(String(at(event, messages.key)))) {
        console.log(`[${String(position).padStart(2)}] ${text}`);
        position += 1;
      } else {
        console.log(`   . ${cut(text)}`);
      }
    }
  }
}

/** Every list reached by following the keys from a value through each item of the lists on the way, with its name and the record that holds it. */
function listsAt(value, keys, name, parent) {
  if (Array.isArray(value) && keys.length > 0) {
    return value.flatMap((item, index) =>
      listsAt(item, keys, `${name}[${index}]`, parent),
    );
  }
  if (keys.length === 0) {
    return Array.isArray(value)
      ? [{ name: name || ".", parent, events: value }]
      : [];
  }
  if (value === null || typeof value !== "object") {
    return [];
  }
  const [key, ...rest] = keys;
  const childName = name === "" ? key : `${name}.${key}`;
  return listsAt(value[key], rest, childName, value);
}

/** The fields of a record that are single values and not hidden. */
function scalars(record, hidden) {
  const shown = Object.entries(visible(record, hidden)).filter(
    ([, value]) => value === null || typeof value !== "object",
  );
  return Object.fromEntries(shown);
}

/** A value without its hidden keys, at any depth. */
function visible(value, hidden) {
  if (Array.isArray(value)) {
    return value.map((item) => visible(item, hidden));
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  const kept = Object.entries(value).filter(([key]) => !hidden.has(key));
  return Object.fromEntries(
    kept.map(([key, child]) => [key, visible(child, hidden)]),
  );
}

/** The value at a dotted key of an event, such as `message.role`. */
function at(event, key) {
  return key.split(".").reduce((value, part) => value?.[part], event);
}

function cut(text) {
  return text.length > CUT ? `${text.slice(0, CUT)}…` : text;
}

function exit(message) {
  console.error(message);
  return process.exit(2);
}
