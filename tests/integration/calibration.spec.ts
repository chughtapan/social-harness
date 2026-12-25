/** @file What the calibration skill's command writes for the conversations in a database. */

import { Command, FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { Array as Arr, Duration, Effect, Redacted, Schema } from "effect";
import { basename, join, resolve } from "node:path";
import { expect, it } from "vitest";
import { openEvents } from "../../src/database.js";
import { ConversationId } from "../../src/messages.js";
import { openTestDatabase } from "../support/database.js";
import { agent, messageFrom } from "../support/host.js";
import { papServer, processTrace } from "./server-fixture.js";

const root = resolve(import.meta.dirname, "../..");
const decodeObject = Schema.decodeUnknownSync(Schema.parseJson(Schema.Object));
const booking = `(norm booking)
(message request :sender client (effect (start-instance)))
(message hold :sender server)
(message confirm :sender server (effect (end-instance)))`;

/** One visit of a client in which the server holds, and confirms if the client stays. */
function visit(index: number, stays: boolean) {
  const conversationId = ConversationId.make(`conversation-${index}`);
  const start = Duration.toMillis(Duration.hours(index));
  const types = ["request", "hold", ...(stays ? ["confirm"] : [])];
  return types.flatMap((type, step) => {
    const sender = type === "request" ? agent(`client-${index}`) : "server";
    const fields = { norm: "booking", type };
    const message = messageFrom(sender, fields, `message-${step}`);
    const timestamp = start + step;
    return [
      { type: "message", conversationId, timestamp, message },
      { type: "allowed", conversationId, timestamp, msgId: message.id },
    ];
  });
}

it(
  "writes signatures that sharnessd starts with, and the share of instances the clients abandoned",
  processTrace(
    Effect.gen(function* () {
      const { url } = yield* openTestDatabase();
      const store = yield* openEvents(url);
      const visits = Arr.makeBy(40, (index) => visit(index, index % 10 !== 0));
      yield* store.append(visits.flat());

      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(join(directory, "norms"));
      yield* fs.writeFileString(join(directory, "norms/booking.lisp"), booking);
      const output = join(directory, "signatures");
      const command = Command.make(
        "node",
        join(root, "skills/calibration/calibrate.js"),
        ...["--load", "5", "--output", output, "--reputation"],
      );
      const exitCode = yield* command.pipe(
        Command.env({
          SHARNESS_DATABASE_URL: Redacted.value(url),
          SHARNESS_DIRECTORY: directory,
        }),
        Command.exitCode,
        Effect.provide(NodeContext.layer),
      );
      expect(exitCode).toBe(0);

      const signatures: Record<string, object> = {};
      for (const file of yield* fs.readDirectory(output)) {
        const text = yield* fs.readFileString(join(output, file));
        signatures[basename(file, ".json")] = decodeObject(text);
      }
      yield* papServer(signatures);

      const names = new Set(Object.keys(signatures));
      expect(names).toEqual(
        new Set([
          "client-conversations",
          "client-messages-booking.confirm",
          "client-messages-booking.hold",
          "client-messages-booking.request",
          "server-clients-booking.request",
          "server-clients-sum-booking.request",
          "server-messages-booking.request",
          "server-messages-sum-booking.request",
        ]),
      );
      expect(signatures).toMatchObject({
        "client-conversations": { threshold: { usualAbandonment: 0.1 } },
      });
    }),
  ),
  60_000,
);
