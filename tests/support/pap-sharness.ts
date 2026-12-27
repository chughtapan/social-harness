/**
 * @file `sharness` with only the `pap` adapter, in a test's own process: the
 * adapter's routes on a loopback socket, with the server's conversations on a
 * test database.
 */

import { SqlClient } from "@effect/sql";
import { ConfigProvider, Effect } from "effect";
import express from "express";
import {
  mountServerEndpoint,
  storedAliases,
} from "../../src/adapters/pap/index.js";
import { isFirewallEvent } from "../../src/firewall.js";
import {
  inProcessServer,
  type InProcessServerOptions,
} from "./in-process-server.js";
import { listening, sendToPort } from "./pap-server.js";

/** The text of the one norm the server publishes unless a test names others. */
const BOOKING = `(norm booking :description "Ask for a day.")
(message ask :sender either
  (field day :type string)
  (effect (start-instance) (end-instance)))`;

/**
 * The `pap` adapter of a server whose key is `apiKey`, as a send that reaches
 * it whatever host the request names, and the text of the norms skill it
 * publishes. `exchanged` waits until the server has checked `count` messages,
 * then returns every message it has checked, in the order of the checks, with
 * its conversation and its result.
 */
export const papSharness = Effect.fn("papSharness")(function* (
  apiKey: string,
  options: InProcessServerOptions = {},
) {
  const norms = options.norms ?? new Map([["booking", BOOKING]]);
  const { conversations, store, skill, database } = yield* inProcessServer({
    ...options,
    norms,
  });
  const aliases = yield* Effect.provideService(
    storedAliases,
    SqlClient.SqlClient,
    database.sql,
  ).pipe(Effect.orDie);
  const app = express();
  const mounting = mountServerEndpoint(app, conversations, skill, aliases);
  const settings = new Map([["SHARNESS_PAP_API_KEY", apiKey]]);
  yield* Effect.withConfigProvider(mounting, ConfigProvider.fromMap(settings));
  const port = yield* listening(app);
  const checked = Effect.gen(function* () {
    const { entries } = yield* store.readPage();
    return entries.flatMap((event) => {
      const { conversationId, messageEvent } = event;
      return isFirewallEvent(event) && messageEvent !== undefined
        ? [{ conversationId, ...messageEvent.message, result: event.type }]
        : [];
    });
  }).pipe(Effect.orDie);
  const exchanged = Effect.fn("papSharness.exchanged")(function* (
    count: number,
  ) {
    let found = yield* checked;
    for (let waits = 0; found.length < count && waits < 100; waits += 1) {
      yield* Effect.sleep("20 millis");
      found = yield* checked;
    }
    return found;
  });
  return { send: sendToPort(port), skillText: skill.text, exchanged };
});
