/** @file The MCP client calls the server handler without opening a socket. */

import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Context, Effect, Layer } from "effect";
import type { SignedIn } from "./host.js";
import { loadMcpSkill, mcpHandler } from "../../src/adapters/mcp/index.js";
import {
  Conversations,
  conversationsLayer,
} from "../../src/conversations/index.js";
import {
  firewallConfig,
  firewallLayer,
  type FirewallRule,
} from "../../src/firewall/index.js";
import { normsSkill, serverNorms } from "../../src/norms/index.js";
import { EventStore } from "../../src/storage.js";
import { openTestDatabase, testStoreLayer } from "./database.js";

/** The issuer of every owner a test signs in by name. */
const issuer = "urn:social-harness:test";

/** The URL the SDK client addresses; no listener answers it. */
const endpoint = new URL("http://127.0.0.1/mcp");

/** Tests can supply norms and replace the default text check. */
export interface InProcessServerOptions {
  /** The server includes the built-in `message` norm by default. */
  readonly norms?: ReadonlyMap<string, string>;
  /** The rule that replaces the check of described fields. */
  readonly rule?: FirewallRule;
}

/** Each server uses an isolated database schema. */
export const inProcessServer = Effect.fn("inProcessServer")(function* (
  options: InProcessServerOptions = {},
) {
  const { sql } = yield* openTestDatabase();
  const norms = yield* Effect.orDie(serverNorms(options.norms ?? new Map()));
  const config = yield* Effect.orDie(firewallConfig(new Map(), new Set()));
  const firewall = options.rule
    ? { ...config, textFirewallRule: Effect.succeed(options.rule) }
    : config;
  const services = conversationsLayer(norms).pipe(
    Layer.provide(firewallLayer(norms, firewall)),
    Layer.provideMerge(testStoreLayer(sql)),
  );
  const context = yield* Layer.build(services);
  const conversations = Context.get(context, Conversations);
  const store = Context.get(context, EventStore);
  const skill = normsSkill(norms);
  const mcpSkill = yield* Effect.orDie(loadMcpSkill(skill));
  const handler = yield* Effect.provide(
    mcpHandler({ issuer, subject: "alice" }, () => mcpSkill),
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
  return { context, conversations, store, skill, sql, signInAs };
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
