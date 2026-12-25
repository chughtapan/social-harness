/**
 * @file The PAP endpoint of a server in a test's own process, with the
 * server agent signed in over MCP and a personal agent that sends the
 * endpoint requests as Poppy defines them.
 */

import { Effect, Schema } from "effect";
import { clientAgentEndpoints } from "../../src/adapters/pap/index.js";
import { ConversationId } from "../../src/messages.js";
import {
  inProcessServer,
  type InProcessServerOptions,
} from "./in-process-server.js";
import { poppyAgent, type Signing } from "./poppy-agent.js";

/** The PAP conversation ID in an accepted response. */
export const conversationIdOf = (body: unknown) =>
  Schema.decodeUnknownSync(Schema.Struct({ conversation_id: ConversationId }))(
    body,
  ).conversation_id;

/** A PAP agent's plain text input. */
export const text = (words: string) => ({
  author: { type: "agent" },
  text: words,
});

/** The public URL the endpoint is served under. No listener answers it. */
export const POPPY_URL = "https://company.test/poppy";

/** The company's identifier, which Session JWTs name as their audience. */
export const COMPANY = "https://company.test";

/** A response as a test reads it: its status, and its `Retry-After` and JSON body, each null without one. */
export interface Answered {
  readonly status: number;
  readonly retryAfter: string | null;
  readonly body: Readonly<Record<string, unknown>> | null;
}

/** Who sends a request, what it carries and how it is signed. */
interface CallOptions {
  readonly userId?: string;
  readonly body?: object;
  readonly signing?: Signing;
}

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
  const agent = yield* poppyAgent({ audience: COMPANY });
  const endpoint = yield* clientAgentEndpoints({
    conversations: opened.conversations,
    store: opened.store,
    norms: opened.norms,
    url: new URL(POPPY_URL),
    identifier: COMPANY,
    allowLoopbackAgents: true,
    ca: agent.cert,
  });
  const send = (request: Request) =>
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise(() => endpoint.fetch(request));
      const received = yield* Effect.tryPromise(() => response.text());
      const body =
        received === ""
          ? null
          : yield* Schema.decodeUnknown(JsonBody)(received);
      const answered: Answered = {
        status: response.status,
        retryAfter: response.headers.get("retry-after"),
        body,
      };
      return answered;
    }).pipe(Effect.orDie);
  const call = (
    method: string,
    path: string,
    { userId = "user-one", body, signing }: CallOptions = {},
  ) =>
    Effect.gen(function* () {
      const url = `${POPPY_URL}${path}`;
      const request = yield* agent.request(method, url, {
        userId,
        body,
        signing,
      });
      return yield* send(request);
    });
  return { ...opened, alice, agent, endpoint, call, send };
});
