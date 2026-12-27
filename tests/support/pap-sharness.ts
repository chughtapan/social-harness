/**
 * @file `sharness` with only the `pap` adapter, in a test's own process: the
 * adapter's routes on a loopback socket, without a database.
 */

import { ConfigProvider, Effect } from "effect";
import express from "express";
import { mountServerEndpoint } from "../../src/adapters/pap/index.js";
import { ConversationError } from "../../src/conversations.js";
import { normsSkill, serverNorms } from "../../src/norms/index.js";
import { listening, sendToPort } from "./pap-server.js";

/** The text of the one norm the server publishes. */
const BOOKING = `(norm booking :description "Ask for a day.")
(message ask :sender either
  (field day :type string)
  (effect (start-instance) (end-instance)))`;

/**
 * The `pap` adapter of a server whose key is `apiKey`, as a send that reaches
 * it whatever host the request names, and the text of the norms skill it
 * publishes. It answers every message as unavailable.
 */
export const papSharness = Effect.fn("papSharness")(function* (apiKey: string) {
  const norms = yield* serverNorms(new Map([["booking", BOOKING]]));
  const skill = normsSkill(norms);
  const app = express();
  const send = () =>
    Effect.fail(new ConversationError({ type: "unavailable" }));
  const aliases = { add: () => Effect.void, resolve: Effect.succeed };
  const mounting = mountServerEndpoint(app, { send }, skill, aliases);
  const settings = new Map([["SHARNESS_PAP_API_KEY", apiKey]]);
  yield* Effect.withConfigProvider(mounting, ConfigProvider.fromMap(settings));
  const port = yield* listening(app);
  return { send: sendToPort(port), skillText: skill.text };
});
