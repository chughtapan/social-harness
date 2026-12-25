/** @file MCP tools, skill discovery and event subscriptions for either participant. */
import {
  createMcpExpressApp,
  requireBearerAuth,
} from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  type AuthInfo,
  createMcpHandler,
  McpServer,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import {
  type EventResult,
  EventsExtension,
} from "@modelcontextprotocol/server/ext/events";
import { nodeWebhookSender } from "@modelcontextprotocol/server/ext/events/node";
import {
  memorySkillFiles,
  SkillCatalog,
} from "@modelcontextprotocol/server/ext/skills";
import { Data, Effect, JSONSchema, Runtime, Schema } from "effect";
import packageJson from "../../../package.json" with { type: "json" };
import {
  ConversationError,
  type Conversations,
  MAXIMUM_WAIT_SECONDS,
} from "../../conversations.js";
import { ConversationEvent, cursorSchema, PAGE_SIZE } from "../../events.js";
import {
  AgentCard,
  ConversationId,
  MessageFields,
  newConversationId,
  newMsgId,
  Participant,
} from "../../messages.js";
import { type Norms, normsSkill } from "../../norms/index.js";
import {
  type AuthenticationSetting,
  mcpAuthentication,
} from "./authentication.js";

/** This package's version, reported to MCP clients and in telemetry. */
export const packageVersion: string = packageJson.version;

const SKILL_URI = "skill://norms/SKILL.md";
const INSTRUCTIONS = `Read the server’s norms at ${SKILL_URI} before sending your first message. If only tools are available, pass this URI to read_skill. Use read_events to receive messages and send_message with the conversation ID to reply. A Client Agent can start a conversation by omitting the conversation ID. Close the conversation when finished.`;
const conversationReference = Schema.Struct({ conversationId: ConversationId });
const conversationFilter = { conversationId: Schema.optional(ConversationId) };
const skillInput = Schema.Struct({ uri: Schema.Literal(SKILL_URI) });
const skillOutput = Schema.Struct({ text: Schema.String });
const sendInput = Schema.Struct({
  ...conversationFilter,
  message: MessageFields.annotations({
    description: "The fields of the Message.",
  }),
});
const readInput = Schema.Struct({
  ...conversationFilter,
  cursor: Schema.optional(cursorSchema).annotations({
    description: "Omitting the cursor starts at the beginning.",
  }),
  wait: Schema.optional(
    Schema.Number.pipe(
      Schema.positive(),
      Schema.lessThanOrEqualTo(MAXIMUM_WAIT_SECONDS),
    ),
  ).annotations({
    description: `Wait time in seconds, greater than 0 and at most ${MAXIMUM_WAIT_SECONDS}.`,
  }),
});
const readOutput = Schema.Struct({
  events: Schema.Array(
    Schema.Struct({
      eventId: Schema.NonEmptyString,
      timestamp: Schema.String,
      data: ConversationEvent,
    }),
  ).pipe(Schema.maxItems(PAGE_SIZE)),
  cursor: cursorSchema,
  hasMore: Schema.Boolean,
});
const decodePrincipal = Schema.decodeUnknown(Schema.parseJson(Participant));
const decodeAgentCard = Schema.decodeUnknownSync(AgentCard);

/** The firewall blocked the Server Agent's message. */
class MessageBlocked extends Data.TaggedError("MessageBlocked")<{
  readonly feedback: readonly string[];
}> {}

type ReadInput = typeof readInput.Type;
type SendInput = typeof sendInput.Type;
type RunPromise = ReturnType<typeof Runtime.runPromise<never>>;

/** The issuer and subject that identify the Server Agent's connections. */
interface ServerAgent {
  readonly issuer: string;
  readonly subject: string;
}

/** What the tools of one caller's connection share. */
interface ToolContext {
  readonly mcp: McpServer;
  readonly conversations: Conversations;
  readonly run: RunPromise;
  readonly caller: Participant;
  readonly skillText: string;
}

/** A tool's description and its schemas in the form the MCP SDK takes. */
interface ToolDefinition<A, I, B, J> {
  readonly description: string;
  readonly inputSchema: StandardSchemaWithJSON<I, A>;
  readonly outputSchema: StandardSchemaWithJSON<J, B>;
  readonly annotations?: typeof READ_ONLY;
}

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };

/** Every connection registers these, so their schemas are converted once. */
const READ_SKILL = {
  description: `Read the server’s norms at ${SKILL_URI} before sending your first message.`,
  inputSchema: standardSchema(skillInput),
  outputSchema: standardSchema(skillOutput),
  annotations: READ_ONLY,
};
const SEND_MESSAGE = {
  description:
    "The conversation ID confirms that Social Harness accepted the request. Use read_events to see the outcome. A Client Agent can start a conversation by omitting the conversation ID.",
  inputSchema: standardSchema(sendInput),
  outputSchema: standardSchema(conversationReference),
};
const READ_EVENTS = {
  description: `Returns up to ${PAGE_SIZE} events. Each event carries its payload in data. Save the cursor to resume.`,
  inputSchema: standardSchema(readInput),
  outputSchema: standardSchema(readOutput),
  annotations: READ_ONLY,
};
const CLOSE_CONVERSATION = {
  description: "Close a conversation. Its history stays readable.",
  inputSchema: standardSchema(conversationReference),
  outputSchema: standardSchema(conversationReference),
};

/** Identify each caller from the verified connection. The two agents use the same tools. */
export const mcpHandler: (
  conversations: Conversations,
  serverAgent: ServerAgent,
  norms: Norms,
) => Effect.Effect<McpHandler, string> = Effect.fn("mcpHandler")(
  function* (conversations, serverAgent, norms) {
    const runtime = yield* Effect.runtime();
    const run = Runtime.runPromise(runtime);
    const { text: skillText } = normsSkill(norms);
    const skills = yield* loadSkillCatalog(skillText);
    const events = conversationEvents(conversations, serverAgent, run);
    return createMcpHandler(({ authInfo }) => {
      const mcp = new McpServer(
        { name: "sharnessd", version: packageVersion },
        { extensions: [events, skills], instructions: INSTRUCTIONS },
      );
      const caller = callerOf(serverAgent, authInfo);
      registerTools({ mcp, conversations, run, caller, skillText });
      return mcp;
    });
  },
);

/** The handler that answers MCP requests. */
type McpHandler = ReturnType<typeof createMcpHandler>;

/** What serving MCP takes from the settings. */
interface McpAppSettings {
  readonly host: string;
  readonly port: number;
  readonly authentication: AuthenticationSetting;
  readonly serverAgent: { readonly subject: string };
  readonly norms: Norms;
}

/**
 * The application that serves MCP at `/mcp` behind the configured verifier,
 * and publishes issuer metadata when available. `otherHosts` are the other
 * public hosts whose requests the application answers.
 */
export const mcpApp = Effect.fn("mcpApp")(function* (
  { host, port, authentication, serverAgent, norms }: McpAppSettings,
  conversations: Conversations,
  otherHosts: readonly string[],
) {
  const { subject } = serverAgent;
  const { issuer, resource, bearerAuth, metadataRouter } =
    yield* mcpAuthentication(authentication, host, port, subject);
  const handler = yield* mcpHandler(conversations, { issuer, subject }, norms);

  const app = createMcpExpressApp({
    host,
    allowedHosts: [resource.hostname, ...otherHosts],
    allowedOrigins: [resource.hostname],
  });
  if (metadataRouter !== undefined) {
    app.use(metadataRouter);
  }
  const authenticate = requireBearerAuth(bearerAuth);
  const answer = toNodeHandler(handler);
  app.all("/mcp", authenticate, (request, response) =>
    answer(request, response, request.body),
  );
  return app;
});

function loadSkillCatalog(skillText: string) {
  return Effect.tryPromise({
    try: () => {
      const skillFiles = memorySkillFiles({ "norms/SKILL.md": skillText });
      return SkillCatalog.load(skillFiles, { strict: true });
    },
    catch: () => "Could not load the norms skill.",
  });
}

/** The event subscriptions, shared by every connection. */
function conversationEvents(
  conversations: Conversations,
  serverAgent: ServerAgent,
  run: RunPromise,
) {
  const events = new EventsExtension({
    getPrincipal: ({ http }) => {
      const caller = callerOf(serverAgent, http?.authInfo);
      return JSON.stringify(caller);
    },
    checkIntervalMs: 1000,
    webhookTtlMs: 30 * 60_000,
    webhookSender: nodeWebhookSender(),
  });
  events.registerEvent("org.social-harness/conversation", {
    description: "Conversation messages and closures visible to this agent.",
    inputSchema: standardSchema(Schema.Struct(conversationFilter)),
    payloadSchema: standardSchema(ConversationEvent),
    check: ({ principal, maxEvents, signal }, { conversationId }, cursor) => {
      const checking = checkSubscription(
        conversations,
        principal,
        cursor,
        maxEvents ?? PAGE_SIZE,
        conversationId,
      );
      return run(checking, { signal });
    },
  });
  return events;
}

function callerOf(serverAgent: ServerAgent, authInfo?: AuthInfo): Participant {
  const issuer = authInfo?.extra?.issuer;
  const subject = authInfo?.extra?.subject;
  if (issuer === serverAgent.issuer && subject === serverAgent.subject) {
    return "server";
  }
  return decodeAgentCard({
    clientId: authInfo?.clientId,
    userId: subject,
    agentId: authInfo?.extra?.agentId,
  });
}

/** A subscription without a cursor starts after the last event in the store. */
const checkSubscription = Effect.fnUntraced(function* (
  conversations: Conversations,
  principal: string | null,
  cursor: string | null,
  maxEvents: number,
  conversationId?: ConversationId,
) {
  const subscriber = yield* decodePrincipal(principal);
  if (cursor === null) {
    const latest = yield* conversations.latest;
    return { events: [], cursor: latest, hasMore: false };
  }
  return yield* readEventResult(
    conversations,
    subscriber,
    { conversationId, cursor },
    maxEvents,
  );
});

/** A subscription and a tool read return the same events and stable IDs. */
const readEventResult = Effect.fn("readMcpEvents")(function* (
  conversations: Conversations,
  reader: Participant,
  input: ReadInput,
  maxEvents: number,
) {
  const limit = Math.min(maxEvents, PAGE_SIZE);
  const page = yield* conversations.readEvents(reader, input, limit);
  const events = page.entries.map(({ cursor: eventId, ...data }) => {
    const timestamp = new Date(data.timestamp).toISOString();
    return { eventId, timestamp, data };
  });
  return {
    events,
    cursor: page.cursor,
    hasMore: page.hasMore,
  } satisfies EventResult<ConversationEvent>;
});

function registerTools(context: ToolContext) {
  const { conversations, caller, skillText } = context;
  registerTool(context, "read_skill", READ_SKILL, () =>
    Effect.succeed({ text: skillText }),
  );
  registerTool(context, "send_message", SEND_MESSAGE, (input) =>
    sendMessage(conversations, caller, input),
  );
  registerTool(context, "read_events", READ_EVENTS, (input) =>
    readEventResult(conversations, caller, input, PAGE_SIZE),
  );
  registerTool(
    context,
    "close_conversation",
    CLOSE_CONVERSATION,
    ({ conversationId }) =>
      closeConversation(conversations, caller, conversationId),
  );
}

const sendMessage = Effect.fnUntraced(function* (
  conversations: Conversations,
  sender: Participant,
  { conversationId, message: fields }: SendInput,
) {
  const id = yield* newMsgId;
  const message = { id, sender, fields };
  const sendingIn = yield* conversationToSendIn(conversations, conversationId);
  const result = yield* conversations.send(sendingIn, message);
  // A Client Agent reads the feedback as a reply in the conversation.
  if (result.type === "blocked" && sender === "server") {
    return yield* new MessageBlocked({ feedback: result.feedback });
  }
  return { conversationId: result.conversationId };
});

/** A new conversation's ID, or the named one if a conversation has it. Agents do not choose IDs. */
const conversationToSendIn = Effect.fnUntraced(function* (
  conversations: Conversations,
  conversationId?: ConversationId,
) {
  if (conversationId === undefined) {
    return yield* newConversationId;
  }
  const { client } = yield* conversations.state(conversationId);
  if (client === undefined) {
    return yield* new ConversationError({ type: "unknown_conversation" });
  }
  return conversationId;
});

const closeConversation = Effect.fnUntraced(function* (
  conversations: Conversations,
  reader: Participant,
  conversationId: ConversationId,
) {
  yield* conversations.close(conversationId, reader);
  return { conversationId };
});

function registerTool<A, I, B extends object, J extends object>(
  { mcp, run }: ToolContext,
  name: string,
  tool: ToolDefinition<A, I, B, J>,
  execute: (input: A) => Effect.Effect<B, unknown>,
) {
  const outputSchema: StandardSchemaWithJSON<object, object> =
    tool.outputSchema;
  mcp.registerTool(name, { ...tool, outputSchema }, (input, { mcpReq }) => {
    const answering = toolResult(execute(input));
    return run(answering, { signal: mcpReq.signal });
  });
}

/** Runs a tool call. A failure or a defect becomes a result that tells the caller what to do. */
function toolResult(execution: Effect.Effect<object, unknown>) {
  const succeeding = Effect.map(execution, (structuredContent) => ({
    structuredContent,
  }));
  return succeeding.pipe(
    Effect.catchAll((error) => Effect.succeed(failedResult(error))),
    Effect.catchAllDefect(defectResult),
  );
}

function failedResult(error: unknown) {
  if (error instanceof MessageBlocked) {
    const { feedback } = error;
    const structuredContent = { reason: "blocked", feedback };
    return { ...errorResult(feedback.join("\n")), structuredContent };
  }
  const reason =
    error instanceof ConversationError ? error.type : "unavailable";
  const structuredContent = { reason };
  return { ...errorResult(CONVERSATION_ERRORS[reason]), structuredContent };
}

const defectResult = Effect.fnUntraced(function* (defect: unknown) {
  yield* Effect.logError("A tool call ended unexpectedly", defect);
  return errorResult(
    "The server could not complete this call. Try again; if it keeps failing, check the server's log.",
  );
});

function errorResult(text: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text }],
  };
}

const CONVERSATION_ERRORS = {
  closed: "This conversation is closed.",
  unknown_conversation: "Unknown conversation. Check the conversation ID.",
  unavailable: "Service temporarily unavailable. Try again.",
};

/**
 * Converts an Effect schema to the Standard Schema form the MCP SDK takes.
 * The SDK needs a JSON Schema alongside the validator, which Effect's own
 * conversion does not include. Unknown fields are rejected.
 */
function standardSchema<A, I>(
  schema: Schema.Schema<A, I>,
): StandardSchemaWithJSON<I, A> {
  const definitions: Record<string, JSONSchema.JsonSchema7> = {};
  const root = JSONSchema.fromAST(schema.ast, {
    definitions,
    target: "jsonSchema2020-12",
    topLevelReferenceStrategy: "skip",
  });
  const hasDefinitions = Object.keys(definitions).length > 0;
  const jsonSchema = () =>
    hasDefinitions ? { ...root, $defs: definitions } : { ...root };
  const validator = Schema.standardSchemaV1(schema, {
    onExcessProperty: "error",
  });
  return {
    "~standard": {
      ...validator["~standard"],
      jsonSchema: { input: jsonSchema, output: jsonSchema },
    },
  };
}
