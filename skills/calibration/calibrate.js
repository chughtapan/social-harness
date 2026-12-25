/** @file Writes the calibrated signatures for the legitimate conversations in a sharnessd database, one file for each. */

import { NodeFileSystem } from "@effect/platform-node";
import { Effect, Redacted, Utils } from "effect";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { openEvents } from "../../dist/database.js";
import { checkedMessage } from "../../dist/events.js";
import { observationBuilder } from "../../dist/monitoring/observations.js";
import { ABUSER_ABANDONMENT } from "../../dist/monitoring/reputation.js";
import { inferredTypesOf } from "../../dist/monitoring/type-inference.js";
import { messageNorms } from "../../dist/norms/index.js";
import { readNorms } from "../../dist/settings.js";
import {
  abandonmentOf,
  clientSignatures,
  serverSignatures,
  visitsOf,
} from "./calibration.js";

const usage = `Usage: node calibrate.js --load <conversations an hour> --output <new directory>
  [--alert-share 0.05] [--return-visits 2] [--weekly-false-alarms 1]
  [--reputation] [--settled]

Reads the database at SHARNESS_DATABASE_URL and the norms in SHARNESS_DIRECTORY.`;

const { values } = parseArgs({
  options: {
    load: { type: "string" },
    output: { type: "string" },
    "alert-share": { type: "string", default: "0.05" },
    "return-visits": { type: "string", default: "2" },
    "weekly-false-alarms": { type: "string", default: "1" },
    reputation: { type: "boolean", default: false },
    settled: { type: "boolean", default: false },
  },
});
const databaseUrl = process.env.SHARNESS_DATABASE_URL;
const directory = process.env.SHARNESS_DIRECTORY;
const load = Number(values.load);
const alertShare = Number(values["alert-share"]);
const returnVisits = Number(values["return-visits"]);
const weeklyAlarms = Number(values["weekly-false-alarms"]);
const isValid =
  values.output !== undefined &&
  databaseUrl !== undefined &&
  load > 0 &&
  alertShare > 0 &&
  alertShare < 1 &&
  returnVisits >= 0 &&
  weeklyAlarms > 0;
if (!isValid) {
  fail(usage);
}

const norms = (await normsIn("norms")) ?? messageNorms;
const inferredNorms = await normsIn("inferred-norms");
const observations = await Effect.runPromise(
  Effect.scoped(storedObservations()),
);
const visits = visitsOf(observations);
if (visits.every(({ messages }) => messages.length === 0)) {
  fail("The database has no allowed messages with a message type.");
}

const abandonment = abandonmentOf(observations);
if (
  values.reputation &&
  !(abandonment > 0 && abandonment < ABUSER_ABANDONMENT)
) {
  fail(
    `Clients abandoned ${abandonment} of the instances. Reputation needs a share above 0 and below ${ABUSER_ABANDONMENT}.`,
  );
}
const generator = new Utils.PCGRandom(1);
const random = () => generator.number();
const signatures = {
  ...clientSignatures(visits, {
    alertShare,
    returnVisits,
    usualAbandonment: values.reputation ? abandonment : undefined,
    random,
  }),
  ...serverSignatures(visits, {
    load,
    weeklyAlarms,
    isSettled: values.settled,
    random,
  }),
};
mkdirSync(values.output);
for (const [name, signature] of Object.entries(signatures)) {
  const text = `${JSON.stringify(signature, undefined, 2)}\n`;
  writeFileSync(join(values.output, `${name}.json`), text);
}
console.log(`Calibrated on ${visits.length} visits.`);

/** The norms in one of the server's directories, or nothing without one. */
async function normsIn(name) {
  if (directory === undefined) {
    return undefined;
  }
  const reading = readNorms(join(directory, name));
  return await Effect.runPromise(Effect.provide(reading, NodeFileSystem.layer));
}

/** What monitoring observed of the stored messages. */
function storedObservations() {
  return Effect.gen(function* () {
    const store = yield* openEvents(Redacted.make(databaseUrl));
    const read = yield* store.historyReader;
    const observationsOf = observationBuilder(
      norms.published,
      inferredNorms?.published,
    );
    const found = [];
    let cursor;
    for (;;) {
      const page = yield* read({ cursor });
      for (const event of page.entries) {
        const checked = checkedMessage(event);
        if (checked === undefined) {
          continue;
        }
        const inferredTypes =
          inferredNorms && (yield* inferredTypesOf(store, checked));
        found.push(...observationsOf(checked, inferredTypes));
      }
      if (!page.hasMore) {
        return found;
      }
      cursor = page.cursor;
    }
  });
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
