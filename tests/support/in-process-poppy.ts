/**
 * @file The Poppy endpoint of a server in a test's own process, with the
 * server agent signed in over MCP and a personal agent that sends the
 * endpoint requests as Poppy defines them.
 */

import { Effect, Schema } from "effect";
import { poppyEndpoint } from "../../src/adapters/pap/index.js";
import { ConversationId } from "../../src/messages.js";
import { inProcessServer } from "./in-process-server.js";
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
export const POPPY_URL = "http://127.0.0.1/poppy";

/** The company's identifier, which Session JWTs name as their audience. */
export const COMPANY = "https://company.test";

/** A response as a test reads it: its status, its `Retry-After` and `WWW-Authenticate`, and its JSON body, or null without one. */
export interface Answered {
  readonly status: number;
  readonly retryAfter: string | null;
  readonly challenge: string | null;
  readonly body: Readonly<Record<string, unknown>> | null;
}

/** A JSON object a response carries. */
export const JsonBody = Schema.parseJson(
  Schema.Record({ key: Schema.String, value: Schema.Unknown }),
);

/**
 * A server, as `inProcessServer` makes it with `options`, its server agent
 * Alice signed in, its Poppy endpoint, and a personal agent. With `signIn`,
 * personal agents sign in at the OAuth issuer `issuer`, the company's
 * identifier, to accounts that grant `scopes`. `call` sends the endpoint a
 * request to the path under `POPPY_URL`, as the agent's user `userId`,
 * signed as `signing` says.
 */
export const inProcessPoppy = Effect.fn("inProcessPoppy")(function* (
  options: Parameters<typeof inProcessServer>[0] & {
    readonly signIn?: {
      readonly issuer: string;
      readonly scopes: readonly [string, ...string[]];
    };
  } = {},
) {
  const opened = yield* inProcessServer(options);
  const alice = yield* opened.signInAs("alice");
  const identifier = options.signIn?.issuer ?? COMPANY;
  const endpoint = yield* poppyEndpoint({
    server: opened.server,
    store: opened.store,
    norms: opened.norms,
    url: new URL(POPPY_URL),
    identifier,
    ...(options.signIn === undefined
      ? {}
      : { signIn: { scopes: options.signIn.scopes } }),
    allowLoopbackAgents: true,
  }).pipe(Effect.orDie);
  const agent = yield* poppyAgent({ audience: identifier });
  const send = (request: Request) =>
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise(() => endpoint.fetch(request));
      const result = yield* Effect.tryPromise(() => response.text());
      const answered: Answered = {
        status: response.status,
        retryAfter: response.headers.get("retry-after"),
        challenge: response.headers.get("www-authenticate"),
        body:
          result === "" ? null : yield* Schema.decodeUnknown(JsonBody)(result),
      };
      return answered;
    }).pipe(Effect.orDie);
  const call = (
    method: string,
    path: string,
    {
      userId = "user-one",
      body,
      signing,
    }: {
      readonly userId?: string;
      readonly body?: object;
      readonly signing?: Signing;
    } = {},
  ) =>
    Effect.flatMap(
      agent.request(method, `${POPPY_URL}${path}`, { userId, body, signing }),
      send,
    );
  return { ...opened, alice, agent, endpoint, call, send };
});
