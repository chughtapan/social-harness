/** @file The MCP client calls the server handler without opening a socket. */

import { SqlClient } from "@effect/sql";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Effect, Layer } from "effect";
import type { FirewallRule } from "../../src/firewall.js";
import type { SignedIn } from "./host.js";
import { mcpHandler } from "../../src/adapters/mcp/index.js";
import { serve } from "../../src/server.js";
import { openTestDatabase } from "./database.js";

/** The issuer of every owner a test signs in by name. */
const issuer = "urn:social-harness:test";

/** The URL the SDK client addresses; no listener answers it. */
const endpoint = new URL("http://127.0.0.1/mcp");

/** Tests can supply norms and replace the default text check. */
export interface InProcessServerOptions {
  /** The server includes the built-in `message` norm by default. */
  readonly norms?: ReadonlyMap<string, string>;
  /** The rule that replaces the check of described fields. */
  readonly firewall?: FirewallRule;
}

/** Each server uses an isolated database schema. */
export const inProcessServer = Effect.fn("inProcessServer")(function* (
  options: InProcessServerOptions = {},
) {
  const database = yield* openTestDatabase();
  const directory = {
    norms: options.norms ?? new Map<string, string>(),
    signatures: new Map<string, string>(),
    revision: "test",
  };
  const { conversations, store, skill } = yield* Effect.orDie(
    serve({
      directory,
      database: Layer.succeed(SqlClient.SqlClient, database.sql),
      rules: options.firewall && [options.firewall],
    }),
  );
  const handler = yield* mcpHandler(
    conversations,
    { issuer, subject: "alice" },
    skill,
  );
  const signInAs = (owner: Owner) =>
    Effect.gen(function* () {
      const identity =
        typeof owner === "string" ? { issuer, subject: owner } : owner;
      const authInfo = {
        token: "",
        clientId: identity.issuer,
        scopes: [],
        extra: { agentId: identity.subject, ...identity },
      };
      const mcp = yield* connect((request) =>
        handler.fetch(request, { authInfo }),
      );
      const signedIn: SignedIn = { mcp };
      return signedIn;
    });
  return { conversations, store, skill, database, signInAs };
});

/** An owner by subject under the test issuer, or by its full identity. */
type Owner =
  | string
  | {
      readonly issuer: string;
      readonly subject: string;
      readonly agentId?: string;
    };

function connect(answer: (request: Request) => ReturnType<typeof fetch>) {
  return Effect.gen(function* () {
    const mcp = new Client(
      { name: "server-test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    const transport = new StreamableHTTPClientTransport(endpoint, {
      fetch: (input, init) => answer(new Request(input, init)),
    });
    yield* Effect.tryPromise(() => mcp.connect(transport)).pipe(Effect.orDie);
    yield* Effect.addFinalizer(() =>
      Effect.tryPromise(() => mcp.close()).pipe(Effect.ignore),
    );
    return mcp;
  });
}
