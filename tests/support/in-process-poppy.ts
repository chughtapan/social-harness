/** @file Tests send PAP requests directly to the handler while the Server Agent uses MCP. */

import { SqlClient } from "@effect/sql";
import { Effect, Schema } from "effect";
import { clientAgentEndpoints } from "../../src/adapters/pap/index.js";
import { ConversationId } from "../../src/messages.js";
import {
  inProcessServer,
  type InProcessServerOptions,
} from "./in-process-server.js";
import { poppyAgent, type RequestOptions } from "./poppy-agent.js";

/** The company's identifier, which Session JWTs name as their audience. */
export const COMPANY = "https://company.test";

/** The public URL the endpoint is served under. No listener answers it. */
export const POPPY_URL = "https://company.test/poppy";

/** A JSON object a response carries. */
export const JsonBody = Schema.parseJson(
  Schema.Record({ key: Schema.String, value: Schema.Unknown }),
);

/** Signs Alice in as the Server Agent. Pass paths relative to `POPPY_URL` to `call`. */
export const inProcessPoppy = Effect.fn("inProcessPoppy")(function* (
  options: InProcessServerOptions = {},
) {
  const opened = yield* inProcessServer(options);
  const alice = yield* opened.signInAs("alice");
  const agent = yield* poppyAgent(COMPANY);
  const endpoint = yield* clientAgentEndpoints({
    conversations: opened.conversations,
    skill: opened.skill,
    url: new URL(POPPY_URL),
    identifier: COMPANY,
    allowLocalAgents: true,
    ca: agent.cert,
  }).pipe(Effect.provideService(SqlClient.SqlClient, opened.database.sql));
  const send = (request: Request) =>
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise(() => endpoint.fetch(request));
      const received = yield* Effect.tryPromise(() => response.text());
      const body =
        received === ""
          ? null
          : yield* Schema.decodeUnknown(JsonBody)(received);
      return { status: response.status, body };
    }).pipe(Effect.orDie);
  const call = (
    method: string,
    path: string,
    options: Partial<RequestOptions> = {},
  ) =>
    Effect.gen(function* () {
      const url = `${POPPY_URL}${path}`;
      const request = yield* agent.request(method, url, {
        userId: "user-one",
        ...options,
      });
      return yield* send(request);
    });
  return { ...opened, alice, agent, endpoint, call, send };
});

/** A PAP agent's plain text input. */
export const text = (words: string) => ({
  author: { type: "agent" },
  text: words,
});

/** The PAP conversation ID in an accepted response. */
export const conversationIdOf = (body: unknown) =>
  Schema.decodeUnknownSync(Schema.Struct({ conversation_id: ConversationId }))(
    body,
  ).conversation_id;
