/**
 * @file The server in a test's own process: `server.ts` opened on a test
 * database with the server agent's real firewall. A test signs agents in and
 * calls their tools as a host does, through the MCP SDK's handler.
 */

import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Effect } from "effect";
import type { Answering } from "./decision-provider.js";
import type { SignedIn } from "./host.js";
import { mcpHandler } from "../../src/adapters/mcp/index.js";
import { openEvents } from "../../src/database.js";
import { makeDecisionProvider } from "../../src/decision-provider.js";
import { contentRules, type FirewallRule } from "../../src/firewall.js";
import { messageNorm, type Norms } from "../../src/norms.js";
import { openConversations } from "../../src/server.js";
import { openTestDatabase } from "./database.js";

/** The issuer of every owner a test signs in by name. */
const issuer = "urn:social-harness:test";

/** The URL the SDK client addresses; no listener answers it. */
const endpoint = new URL("http://127.0.0.1/mcp");

/** A shared event store and two adapter connections in the same process. */
export const inProcessServer = Effect.fn("inProcessServer")(function* (
  options: {
    readonly norms?: Norms;
    readonly provider?: Answering;
    readonly firewall?: FirewallRule;
  } = {},
) {
  const database = yield* openTestDatabase();
  const store = yield* openEvents(database.url);
  const norms = options.norms ?? messageNorm;
  const rules = options.firewall
    ? [options.firewall]
    : yield* contentRules(norms.rulesFor, {
        minimumProbability: 0.8,
        maximumConcurrentChecks: 4,
        provider:
          options.provider &&
          makeDecisionProvider({
            ...options.provider,
            timeoutMilliseconds: 5000,
          }),
      });
  const server = yield* openConversations(store, norms.published, rules);
  const handler = yield* mcpHandler(
    server,
    { issuer, subject: "alice" },
    norms,
  );
  return {
    server,
    store,
    norms,
    sql: database.sql,
    signInAs: (
      owner: string | { readonly issuer: string; readonly subject: string },
    ) =>
      Effect.gen(function* () {
        const identity =
          typeof owner === "string" ? { issuer, subject: owner } : owner;
        const authInfo = {
          token: "",
          clientId: identity.issuer,
          scopes: [],
          extra: { ...identity, agentId: identity.subject },
        };
        const mcp = yield* connect((request) =>
          handler.fetch(request, { authInfo }),
        );
        const signedIn: SignedIn = { mcp };
        return signedIn;
      }),
  };
});

/** An SDK client whose requests `answer` answers. The scope closes it. */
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
