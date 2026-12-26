/**
 * @file A PAP Server for one Server Agent that nothing serves yet. It is built
 * on the TypeScript PAP SDK, `@datalayer/personal-agent-protocol`, which
 * publishes the discovery document at `/.well-known/poppy.json`, serves the
 * conversations endpoint at `/poppy/conversations`, verifies the Session JWT
 * of each request and records each conversation.
 *
 * Copy this file, replace the body of `respond` with a call to your agent,
 * install the SDK from npm, and run `node pap-server.ts` with Node 24. The
 * server reads these environment variables once, when it starts.
 *
 * - `PAP_DOMAIN` is the public HTTPS host Client Agents use for the server,
 *   such as `agent.example.com`, without a scheme or a path.
 * - `PAP_PORT` is the port the server listens on.
 * - `PAP_NAME` is the name of the owner, published in the discovery document.
 * - `PAP_DESCRIPTION` says what the Server Agent can help with, published in
 *   the discovery document.
 *
 * The server listens for plain HTTP. Terminate TLS in front of it and route
 * `https://PAP_DOMAIN/` to `PAP_PORT`. `PAP_DOMAIN` must be the host Client
 * Agents name: the SDK checks each Session JWT against
 * `https://PAP_DOMAIN` and ignores the `Host` header, so a request signed for
 * another host is refused. The server fetches each Client Agent's metadata
 * document and key set over HTTPS, so it needs outbound HTTPS, and it refuses
 * a Client Agent whose host resolves to a private address.
 *
 * Conversations and Sessions are kept in the SDK's `MemoryCompanyStore`, in
 * this process, and are lost when it stops. To keep them, implement the SDK's
 * `CompanyStore` interface and contribute it at `CompanyStores` beside the
 * agent. Run one process until you do.
 *
 * The server has no OAuth issuer, so no user signs in and `respond` learns
 * which Client Agent wrote (`turn.clientId`), never which account. It offers
 * no scopes, no operations that need approval, no feedback endpoint and no
 * web browsing. It does not connect the Server Agent to Social Harness: put
 * the shadow proxy, `proxy.ts`, in front of it for that.
 */

import {
  buildCompany,
  CompanyAgents,
  CompanyConfig,
  companyRequestListener,
  type CompanyService,
  type Turn,
} from "@datalayer/personal-agent-protocol/server";
import { createServer } from "node:http";

/**
 * The Server Agent: the reply to what a Client Agent said in a conversation.
 * Replace the body with a call to your agent. `turn.conversationId` names the
 * conversation and `turn.text` holds the message.
 */
export function respond(turn: Turn): Promise<string> {
  return Promise.resolve(`The placeholder agent received: ${turn.text ?? ""}`);
}

/**
 * Answers one message of a conversation with the text of the reply. When it
 * rejects, the Client Agent is told the agent could not answer.
 */
export type ServerAgent = (turn: Turn) => Promise<string>;

/** What a PAP Server publishes, and the agent that answers for it. */
export interface PapServerOptions {
  /** The public HTTPS host Client Agents use, without a scheme. */
  readonly domain: string;
  /** The owner's name. */
  readonly name: string;
  /** What the Server Agent can help with. */
  readonly description: string;
  /** Answers each message. */
  readonly agent: ServerAgent;
  /**
   * Fetches the documents Client Agents publish. When absent, the SDK uses a
   * fetch that refuses hosts on private networks.
   */
  readonly fetch?: typeof fetch;
}

/** Builds the PAP Server for `options.agent` with the SDK's defaults. */
export function papServer(options: PapServerOptions): CompanyService {
  const config = new CompanyConfig({
    name: options.name,
    domain: options.domain,
    agentDescription: options.description,
    scopes: [],
    scopeDescriptions: {},
    oauth: false,
    device: false,
    direct: false,
    operations: false,
    feedback: false,
  });
  const respondTo = async (turn: Turn) => [
    { text: await options.agent(turn).catch(unanswered) },
  ];
  const agent = {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- The installed @datalayer/reactor exports none of the types the PAP SDK declarations name, so a contribution point is untyped.
    point: CompanyAgents,
    value: { respond: respondTo },
    options: { id: "agent" },
  };
  return buildCompany(config, {
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    plugins: [{ name: "server-agent", version: "1", contributes: [agent] }],
  });
}

/**
 * The reply to a message the agent failed on. Without a reply the SDK leaves
 * the conversation waiting for one.
 */
function unanswered(error: unknown): string {
  console.error("The agent failed on a message:", error);
  return "The agent could not answer this message.";
}

/** Starts the PAP Server that the environment variables describe. */
function main(): void {
  const port = Number(setting("PAP_PORT"));
  const service = papServer({
    domain: setting("PAP_DOMAIN"),
    name: setting("PAP_NAME"),
    description: setting("PAP_DESCRIPTION"),
    agent: respond,
  });
  const listener = companyRequestListener(service, { onError: console.error });
  createServer(listener).listen(port, () => {
    console.error(`PAP Server for ${service.config.base} on port ${port}`);
  });
}

/** The value of the environment variable `name`. The process stops when it is not set. */
function setting(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    console.error(`Set ${name}. The top of pap-server.ts says what it holds.`);
    process.exit(1);
  }
  return value;
}

if (process.argv[1] === import.meta.filename) {
  main();
}
