/**
 * @file The server in a test's own process: `conversations.ts` opened on a test
 * database with the server agent's real firewall. A test signs agents in and
 * calls their tools as a host does, through the MCP SDK's handler.
 */

import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Effect, Either } from "effect";
import type { FirewallRule } from "../../src/firewall.js";
import type { SignedIn } from "./host.js";
import { mcpHandler } from "../../src/adapters/mcp/index.js";
import { openConversations } from "../../src/conversations.js";
import { openEvents } from "../../src/database.js";
import {
  compileNorms,
  MESSAGE_NORM_DOCUMENT,
  normsSkill,
} from "../../src/norms/index.js";
import { openTestDatabase, type TestDatabase } from "./database.js";

/** The issuer of every owner a test signs in by name. */
const issuer = "urn:social-harness:test";

/** The URL the SDK client addresses; no listener answers it. */
const endpoint = new URL("http://127.0.0.1/mcp");

/** What a test replaces in the server it opens. */
export interface InProcessServerOptions {
  /** The norm documents of the server. The built-in `message` norm without them. */
  readonly documents?: readonly string[];
  readonly firewall?: FirewallRule;
  /** The database of another server, to serve the same conversations. */
  readonly database?: TestDatabase;
}

/** A server's conversations and event store on a test database, and a sign-in for its agents. */
export const inProcessServer = Effect.fn("inProcessServer")(function* (
  options: InProcessServerOptions = {},
) {
  const database = options.database ?? (yield* openTestDatabase());
  const store = yield* openEvents(database.url);
  const documents = options.documents ?? [MESSAGE_NORM_DOCUMENT];
  const norms = Either.getOrThrow(compileNorms(documents));
  const skill = normsSkill(norms, documents);
  const rules = options.firewall ? [options.firewall] : [];
  const conversations = yield* openConversations(store, norms, rules);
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
