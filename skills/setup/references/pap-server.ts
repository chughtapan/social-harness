/** @file Serves one Server Agent over PAP with the TypeScript PAP SDK. */

import {
  buildCompany,
  type CompanyAgent,
  CompanyAgents,
  CompanyConfig,
  companyRequestListener,
  type CompanyService,
  type Reply,
  type Turn,
} from "@datalayer/personal-agent-protocol/server";
import { createServer } from "node:http";

/**
 * The Server Agent: the replies to what a Client Agent said in a
 * conversation. Replace the body with a call to your agent.
 * `turn.conversationId` names the conversation. `turn.text` holds a text
 * message and `turn.data` a structured one. Each reply carries `text` or
 * `data`.
 */
export function respond(turn: Turn): Promise<readonly Reply[]> {
  const text = `The placeholder agent received: ${turn.text ?? ""}`;
  return Promise.resolve([{ text }]);
}

/** What a PAP Server publishes, and the agent that answers for it. */
export interface PapServerOptions {
  /** The public HTTPS host Client Agents use, without a scheme. */
  readonly domain: string;
  /** The owner's name. */
  readonly name: string;
  /** What the Server Agent can help with. */
  readonly description: string;
  /** Answers each message of a conversation. */
  readonly agent: CompanyAgent;
  /**
   * Fetches the documents Client Agents publish. When absent, the SDK uses a
   * fetch that refuses hosts on private networks.
   */
  readonly fetch?: typeof fetch;
}

/**
 * Builds the PAP Server for `options.agent`. `sections/pap-server.md` in the
 * setup skill describes what it serves and leaves out.
 */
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
  const agent = {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- The installed @datalayer/reactor exports none of the types the PAP SDK declarations name, so a contribution point is untyped.
    point: CompanyAgents,
    value: options.agent,
    options: { id: "agent" },
  };
  return buildCompany(config, {
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    plugins: [{ name: "server-agent", version: "1", contributes: [agent] }],
  });
}

function main(): void {
  const port = Number(setting("PAP_PORT"));
  const service = papServer({
    domain: setting("PAP_DOMAIN"),
    name: setting("PAP_NAME"),
    description: setting("PAP_DESCRIPTION"),
    agent: { respond },
  });
  const listener = companyRequestListener(service, { onError: console.error });
  createServer(listener).listen(port, () => {
    console.error(`PAP Server for ${service.config.base} on port ${port}`);
  });
}

/** Exits the process when the environment variable `name` is not set. */
function setting(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    console.error(`Set ${name}.`);
    process.exit(1);
  }
  return value;
}

if (process.argv[1] === import.meta.filename) {
  main();
}
