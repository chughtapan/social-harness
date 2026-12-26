/**
 * @file `sharness` with only the `pap` adapter, in a test's own process: the
 * adapter's routes on a loopback socket, without a database.
 */

import { ConfigProvider, Effect } from "effect";
import express from "express";
import {
  type Send,
  sendOverHttp,
} from "../../skills/setup/references/proxy.js";
import { mountServerEndpoint } from "../../src/adapters/pap/index.js";
import { ConversationError } from "../../src/conversations.js";
import { normsSkill, serverNorms } from "../../src/norms/index.js";

/** The text of the one norm the server publishes. */
const BOOKING = `(norm booking :description "Ask for a day.")
(message ask :sender either
  (field day :type string)
  (effect (start-instance) (end-instance)))`;

/**
 * The `pap` adapter of a server whose key is `apiKey`, as a send that reaches
 * it whatever host the request names, the port it listens on, and the text
 * of the norms skill it publishes. It answers every message as unavailable.
 */
export const papSharness = Effect.fn("papSharness")(function* (apiKey: string) {
  const norms = yield* serverNorms(new Map([["booking", BOOKING]]));
  const skill = normsSkill(norms);
  const app = express();
  const send = () =>
    Effect.fail(new ConversationError({ type: "unavailable" }));
  const mounting = mountServerEndpoint(app, { send }, skill);
  const settings = new Map([["SHARNESS_PAP_API_KEY", apiKey]]);
  yield* Effect.withConfigProvider(mounting, ConfigProvider.fromMap(settings));
  const server = yield* Effect.async<ReturnType<typeof app.listen>>(
    (resume) => {
      const opened = app.listen(0, "127.0.0.1", () => {
        resume(Effect.succeed(opened));
      });
    },
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      server.closeAllConnections();
      server.close();
    }),
  );
  const address = server.address();
  const port =
    typeof address === "object" && address !== null ? address.port : 0;
  const reach: Send = (request) => {
    const { pathname, search } = new URL(request.url);
    const address = `http://127.0.0.1:${port}${pathname}${search}`;
    return sendOverHttp(new Request(address, request));
  };
  return { send: reach, port, skillText: skill.text };
});
