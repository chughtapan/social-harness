/**
 * @file The PAP endpoint of a server in a test's own process, with the
 * server agent signed in over MCP and a personal agent that sends the
 * endpoint requests as Poppy defines them.
 */

import { SqlClient } from "@effect/sql";
import { Effect, Schema } from "effect";
import { clientAgentEndpoints } from "../../src/adapters/pap/index.js";
import { Conversations } from "../../src/conversations.js";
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

/**
 * A server, as `inProcessServer` makes it with `options`, its server agent
 * Alice signed in, its Poppy endpoint, and a personal agent. `call` sends the endpoint a
 * request to the path under `POPPY_URL`, as the agent's user `userId`,
 * signed as `signing` says.
 */
export const inProcessPoppy = Effect.fn("inProcessPoppy")(function* (
  options: InProcessServerOptions = {},
) {
  const opened = yield* inProcessServer(options);
  const alice = yield* opened.signInAs("alice");
  const agent = yield* poppyAgent(COMPANY);
  const endpoint = yield* clientAgentEndpoints({
    skill: opened.skill,
    url: new URL(POPPY_URL),
    identifier: COMPANY,
    allowLocalAgents: true,
    ca: agent.cert,
  }).pipe(
    Effect.provideService(Conversations, opened.conversations),
    Effect.provideService(SqlClient.SqlClient, opened.database.sql),
  );
  // A response as a test reads it: its status and its JSON body, null without one.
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
