/**
 * @file The server in a test's own process, on a test database and with no
 * listener. A test signs agents in and
 * calls their tools as a host does, through the MCP SDK's handler.
 */

import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Context, Effect, Layer } from "effect";
import type { SignedIn } from "./host.js";
import { mcpHandler } from "../../src/adapters/mcp/index.js";
import { Conversations, conversationsLayer } from "../../src/conversations.js";
import {
  firewallLayer,
  type FirewallRule,
  textRuleCheck,
} from "../../src/firewall.js";
import { normsSkill, serverNorms } from "../../src/norms/index.js";
import { EventStore } from "../../src/storage.js";
import { openTestDatabase, openTestStore } from "./database.js";

/** The issuer of every owner a test signs in by name. */
const issuer = "urn:social-harness:test";

/** The URL the SDK client addresses; no listener answers it. */
const endpoint = new URL("http://127.0.0.1/mcp");

/** What a test replaces in the server it opens. */
export interface InProcessServerOptions {
  /** The text of each norm file by its name. The server also has the built-in `message` norm. */
  readonly norms?: ReadonlyMap<string, string>;
  /** The rule that replaces the check of described fields. */
  readonly firewall?: FirewallRule;
}

/** A server's conversations and event store on a test database, and a sign-in for its agents. */
export const inProcessServer = Effect.fn("inProcessServer")(function* (
  options: InProcessServerOptions = {},
) {
  const database = yield* openTestDatabase();
  const store = yield* openTestStore(database.sql);
  const norms = yield* Effect.orDie(serverNorms(options.norms ?? new Map()));
  const rule = options.firewall ?? (yield* textRuleCheck());
  const services = conversationsLayer(norms).pipe(
    Layer.provide(firewallLayer(norms, [rule])),
    Layer.provide(Layer.succeed(EventStore, store)),
  );
  const context = yield* Layer.build(services);
  const conversations = Context.get(context, Conversations);
  const skill = normsSkill(norms);
  const handler = yield* Effect.provide(
    mcpHandler({ issuer, subject: "alice" }, skill),
    context,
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
