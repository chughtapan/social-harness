/**
 * @file A test Client Agent for a PAP Server, built on the TypeScript PAP
 * SDK, `@datalayer/personal-agent-protocol`. It sends one message, text or
 * structured, and prints what the conversation then holds. The PAP validator
 * sends only its own test messages, so the tests of an enforcement mode use
 * this client for the messages of the owner's norms.
 *
 * This is reference code: use it as it is, or adapt it and keep the
 * behaviour described here.
 *
 * The client is the test agent that the PAP validator creates with `keygen`
 * and keeps in the `.poppy` folder of the working directory. It signs with
 * `private-key.jwk` as the `client_id` in `config.json`, for the User ID the
 * validator keeps there for the PAP Server. Run the validator's `check`
 * against the PAP Server once before this client, so that the User ID
 * exists.
 *
 * Install the SDK from npm and run one of these with Node 24.
 *
 * ```sh
 * node test-client.ts DOMAIN skills
 * node test-client.ts DOMAIN send MESSAGE [CONVERSATION]
 * node test-client.ts DOMAIN read CONVERSATION
 * ```
 *
 * `DOMAIN` is `organization.domain` in the PAP Server's `poppy.json`.
 *
 * `skills` prints each skill the PAP Server's tasks endpoint lists: a line
 * with its name, then its text.
 *
 * `send` sends `MESSAGE` as an agent's message. It is JSON with `text` or
 * with `data`, such as
 * `{"data": {"norm": "booking", "type": "request", "topic": "Roadmap"}}`.
 * `CONVERSATION` is the ID of the conversation the message continues.
 * Without it the message starts a conversation. The client reads the
 * conversation until the PAP Server has finished answering. It then prints
 * the conversation ID and each message the conversation holds as one line of
 * JSON: its `role`, `user` for a client message and `company` for a reply,
 * and its `text` or `data`.
 *
 * `read` prints the conversation `CONVERSATION` as `send` does, and sends
 * nothing.
 *
 * When the PAP Server refuses a request, the client prints the HTTP status
 * and the error code, and exits with status 1. The PAP SDK gives a client no
 * `error_description`.
 */

import {
  buildPapReactor,
  companyIdentifier,
  ConversationClient,
  conversationEndpoint,
  DelegatedSessionSigner,
  discoverCompany,
  fetchSkill,
  InMemoryDelegatedKeys,
  PersonalAgentProtocolError,
  SessionClient,
  SessionFetchClient,
  SessionSigners,
  Signers,
  TasksClient,
} from "@datalayer/personal-agent-protocol";
import { JoseSigner } from "@datalayer/personal-agent-protocol/server";
import { createPrivateKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const USAGE = [
  "Usage: node test-client.ts DOMAIN skills",
  "       node test-client.ts DOMAIN send MESSAGE [CONVERSATION]",
  "       node test-client.ts DOMAIN read CONVERSATION",
  "The top of test-client.ts says what each prints.",
];

/** Where the test agent is kept, and how the client reaches the network. */
export interface ClientOptions {
  /** The folder that holds the test agent's `private-key.jwk` and `config.json`. */
  readonly folder: string;
  /**
   * Sends each request. Without it, the SDK's own fetch, which reaches public
   * addresses only.
   */
  readonly fetch?: typeof fetch;
}

/** What one run of the client prints, and its exit status. */
export interface Output {
  readonly lines: readonly string[];
  readonly status: 0 | 1;
}

/** One run of a command: who runs it, at which PAP Server, and with which arguments. */
interface Asked {
  readonly agent: TestAgent;
  /** The PAP Server's `organization.domain`. */
  readonly domain: string;
  /** The arguments after the command's name. */
  readonly rest: readonly string[];
  readonly options: ClientOptions;
}

/** The commands, by the name the command line gives each. */
const COMMANDS: Readonly<Record<string, (asked: Asked) => Promise<Output>>> = {
  skills,
  send,
  read,
};

/** Runs the command that `args` name, as the test agent in `options.folder`. */
export async function run(
  args: readonly string[],
  options: ClientOptions,
): Promise<Output> {
  const [domain, name = "", ...rest] = args;
  const command = COMMANDS[name];
  if (domain === undefined || command === undefined) {
    return failed(USAGE);
  }
  const agent = testAgent(options.folder);
  if (typeof agent === "string") {
    return failed([agent]);
  }
  const work = command({ agent, domain, rest, options });
  return await work.catch((error: unknown) => failed([refusal(error)]));
}

function failed(lines: readonly string[]): Output {
  return { lines, status: 1 };
}

/** One line that says why a request was refused, or why none was sent. */
function refusal(error: unknown): string {
  if (!(error instanceof PersonalAgentProtocolError)) {
    return error instanceof Error ? error.message : String(error);
  }
  const sent = error.details.error;
  const code = typeof sent === "string" ? sent : error.code;
  return error.statusCode === undefined
    ? `${code}: ${error.message}`
    : `HTTP ${error.statusCode} ${code}`;
}

type JsonObject = Readonly<Record<string, unknown>>;

/** The test agent the PAP validator keeps in a `.poppy` folder. */
interface TestAgent {
  /** The agent's `client_id`. */
  readonly clientId: string;
  /** The agent's User ID at each PAP Server the validator has checked, by the server's identifier. */
  readonly userIds: JsonObject;
  /** Signs with the agent's private key. */
  readonly signer: JoseSigner;
}

/** The test agent kept in `folder`, or one line that says what is missing there. */
function testAgent(folder: string): TestAgent | string {
  const key = jsonIn(join(folder, "private-key.jwk"));
  const config = jsonIn(join(folder, "config.json"));
  const clientId = config?.client_id;
  const userIds = config?.user_ids;
  const keyId = key?.kid;
  if (
    key === undefined ||
    typeof clientId !== "string" ||
    typeof keyId !== "string" ||
    !isObject(userIds)
  ) {
    return `Create the test agent in ${folder} first, with the PAP validator's keygen.`;
  }
  const privateKey = createPrivateKey({ key, format: "jwk" });
  const signer = new JoseSigner({ privateKey, algorithm: "ES256", keyId });
  return { clientId, userIds, signer };
}

/** The JSON object the file at `path` holds, or nothing when it holds none. */
function jsonIn(path: string): JsonObject | undefined {
  const value = existsSync(path)
    ? parsed(readFileSync(path, "utf8"))
    : undefined;
  return isObject(value) ? value : undefined;
}

/** The value `text` holds as JSON, or nothing when it is not JSON. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
    // eslint-disable-next-line agent-code-guard/bare-catch -- Text that is not JSON is an answer here, not a failure.
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A Session of the test agent at the PAP Server of `domain`, with what sends
 * requests in it, or one line that says why the agent has no Session there.
 * Rejects when the PAP Server cannot be discovered.
 */
async function connect({ agent, domain, options: given }: Asked) {
  const sending = given.fetch === undefined ? {} : { fetch: given.fetch };
  const reaching =
    given.fetch === undefined ? {} : { ...sending, assertSafeUrl: () => {} };
  const custody = new InMemoryDelegatedKeys();
  const sessionSigner = new DelegatedSessionSigner({
    custody,
    signer: agent.signer,
  });
  /* eslint-disable @typescript-eslint/no-unsafe-assignment -- The installed @datalayer/reactor exports none of the types the PAP SDK declarations name, so the reactor and its contribution points are untyped. */
  const contributes = [
    { point: Signers, value: agent.signer, options: { id: "agent-key" } },
    {
      point: SessionSigners,
      value: sessionSigner,
      options: { id: "delegated" },
    },
  ];
  const host = { name: "test-client", version: "1", contributes };
  const reactor = buildPapReactor(reaching, [host]);
  const discovery = { reactor, ...reaching };
  const company = await discoverCompany(domain, discovery);
  const identifier = companyIdentifier(company);
  const userId = agent.userIds[identifier];
  if (typeof userId !== "string") {
    return `Run the PAP validator's check against ${domain} first: it gives the test agent its User ID there.`;
  }
  const sessions = new SessionClient({ reactor, ...sending });
  const session = await sessions.start({
    clientId: agent.clientId,
    pairwiseUserId: userId,
    issuer: identifier,
    tenantId: "test",
    company,
  });
  const transport = new SessionFetchClient({ reactor, ...sending });
  const conversations = new ConversationClient({ reactor, transport });
  /* eslint-enable @typescript-eslint/no-unsafe-assignment -- The code below uses typed values only. */
  const tasks = new TasksClient({ transport });
  return { company, session, conversations, tasks, discovery };
}

/**
 * A Session as `connect` gives it, with the PAP Server's conversations
 * endpoint, or one line that says why the agent cannot read or send there.
 */
async function connectToConversations(asked: Asked) {
  const connected = await connect(asked);
  if (typeof connected === "string") {
    return connected;
  }
  const endpoint = conversationEndpoint(connected.company.document);
  return endpoint === undefined
    ? `${asked.domain} names no conversations endpoint.`
    : { ...connected, endpoint };
}

/** Prints each skill the tasks endpoint of the PAP Server lists: its name, then its text. */
async function skills(asked: Asked): Promise<Output> {
  const connected = await connect(asked);
  if (typeof connected === "string") {
    return failed([connected]);
  }
  const { company, session, tasks, discovery } = connected;
  const listed = await tasks.get(company, { session, fresh: true });
  const lines: string[] = [];
  for (const skill of listed.skills) {
    const bytes = await fetchSkill(skill, discovery);
    lines.push(`skill ${skill.name}`, new TextDecoder().decode(bytes));
  }
  return { lines, status: 0 };
}

/**
 * Sends the message `rest` names, in the conversation it names or in a new
 * one, and prints the conversation once the PAP Server has finished
 * answering.
 */
async function send(asked: Asked): Promise<Output> {
  const [text, conversationId] = asked.rest;
  const content = contentOf(parsed(text ?? ""));
  if (content === undefined) {
    return failed(["Give the message as JSON with text or with data."]);
  }
  const connected = await connectToConversations(asked);
  if (typeof connected === "string") {
    return failed([connected]);
  }
  const { endpoint, session, conversations } = connected;
  const message = { author: { type: "agent" as const }, ...content };
  const sent =
    conversationId === undefined
      ? await conversations.start(endpoint, message, { session })
      : await conversations.send(endpoint, conversationId, message, {
          session,
        });
  return await printed(connected, sent.conversation_id);
}

/** Prints the conversation `asked.rest` names, and sends no message. */
async function read(asked: Asked): Promise<Output> {
  const [conversationId] = asked.rest;
  if (conversationId === undefined) {
    return failed(USAGE);
  }
  const connected = await connectToConversations(asked);
  return typeof connected === "string"
    ? failed([connected])
    : await printed(connected, conversationId);
}

/** The test agent's Session at a PAP Server that has a conversations endpoint. */
type Connected = Exclude<
  Awaited<ReturnType<typeof connectToConversations>>,
  string
>;

/**
 * The conversation `id` once the PAP Server has finished answering: a line
 * with its ID, then each message it holds as one line of JSON.
 */
async function printed(
  { endpoint, session, conversations }: Connected,
  id: string,
): Promise<Output> {
  const page = await conversations.readUntilDone(endpoint, id, { session });
  const messages = page.events.flatMap((event) =>
    event.message === undefined ? [] : [event.message],
  );
  const lines = messages.map(({ role, text, data }) =>
    JSON.stringify({ role, text, data }),
  );
  return { lines: [`conversation ${id}`, ...lines], status: 0 };
}

/** What a message says: text, or the fields of a structured message. */
type Content = { readonly text: string } | { readonly data: JsonObject };

/** The content `value` holds, or nothing when it holds neither kind or both. */
function contentOf(value: unknown): Content | undefined {
  if (!isObject(value) || Object.keys(value).length !== 1) {
    return undefined;
  }
  const { text, data } = value;
  if (typeof text === "string") {
    return { text };
  }
  return isObject(data) ? { data } : undefined;
}

/** Runs the command the command line names and prints its output. */
async function main() {
  const output = await run(process.argv.slice(2), { folder: ".poppy" });
  const print = output.status === 0 ? console.log : console.error;
  print(output.lines.join("\n"));
  process.exitCode = output.status;
}

if (process.argv[1] === import.meta.filename) {
  await main();
}
