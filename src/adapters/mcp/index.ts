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
import type { NormsSkill } from "../../norms/index.js";
import packageJson from "../../../package.json" with { type: "json" };
import {
  ConversationError,
  ConversationEvent,
  type Conversations,
  Cursor,
  MAXIMUM_WAIT_SECONDS,
  PAGE_SIZE,
  START_CURSOR,
} from "../../conversations.js";
import { AgentCard } from "../../identity.js";
import {
  ConversationId,
  MessageFields,
  newConversationId,
  newMsgId,
  Participant,
} from "../../messages.js";
import { mcpAuthentication, mcpConfig } from "./authentication.js";

const SKILL_URI = "skill://norms/SKILL.md";

const INSTRUCTIONS = `Read the server’s norms at ${SKILL_URI} before sending your first message. If only tools are available, pass this URI to read_skill. Use read_events to receive messages and send_message with the conversation ID to reply. A Client Agent can start a conversation by omitting the conversation ID. Close the conversation when finished.`;

const conversationFilter = { conversationId: Schema.optional(ConversationId) };

const decodeAgentCard = Schema.decodeUnknownSync(AgentCard);

const decodePrincipal = Schema.decodeUnknown(Schema.parseJson(Participant));

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };

const skillInput = Schema.Struct({ uri: Schema.Literal(SKILL_URI) });

const skillOutput = Schema.Struct({ text: Schema.String });

/** Every connection registers these, so their schemas are converted once. */
const READ_SKILL = {
  description: `Read the server’s norms at ${SKILL_URI} before sending your first message.`,
  inputSchema: standardSchema(skillInput),
  outputSchema: standardSchema(skillOutput),
  annotations: READ_ONLY,
};

const conversationReference = Schema.Struct({ conversationId: ConversationId });

const sendInput = Schema.Struct({
  ...conversationFilter,
  message: MessageFields.annotations({
    description: "The fields of the Message.",
  }),
});

type SendInput = typeof sendInput.Type;

const SEND_MESSAGE = {
  description:
    "The conversation ID confirms that Social Harness accepted the request. Use read_events to see the outcome. A Client Agent can start a conversation by omitting the conversation ID.",
  inputSchema: standardSchema(sendInput),
  outputSchema: standardSchema(conversationReference),
};

const readInput = Schema.Struct({
  ...conversationFilter,
  cursor: Schema.optional(Cursor).annotations({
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

type ReadInput = typeof readInput.Type;

const readOutput = Schema.Struct({
  events: Schema.Array(
    Schema.Struct({
      eventId: Schema.NonEmptyString,
      timestamp: Schema.String,
      data: ConversationEvent,
    }),
  ).pipe(Schema.maxItems(PAGE_SIZE)),
  cursor: Cursor,
  hasMore: Schema.Boolean,
});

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

const CONVERSATION_ERRORS = {
  closed: "This conversation is closed.",
  unknown_conversation: "Unknown conversation. Check the conversation ID.",
  unavailable: "Service temporarily unavailable. Try again.",
};

/**
 * The application that serves MCP at `/mcp` behind the configured verifier,
 * and publishes issuer metadata when available.
 */
export const mcpApp = Effect.fn("mcpApp")(function* (
  { host, port, skill }: McpAppConfig,
  conversations: Conversations,
) {
  const { authentication, serverSubject: subject } = yield* mcpConfig;
  const { issuer, resource, bearerAuth, metadataRouter } =
    yield* mcpAuthentication(authentication, host, port, subject);
  const handler = yield* mcpHandler(conversations, { issuer, subject }, skill);

  const app = createMcpExpressApp({
    host,
    allowedHosts: [resource.hostname],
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

/** What serving MCP takes from the server's configuration. */
interface McpAppConfig {
  readonly host: string;
  readonly port: number;
  readonly skill: NormsSkill;
}

/** The handler that answers MCP requests. */
type McpHandler = ReturnType<typeof createMcpHandler>;

/** Identify each caller from the verified connection. The two agents use the same tools. */
export const mcpHandler: (
  conversations: Conversations,
  serverAgent: ServerAgent,
  skill: NormsSkill,
) => Effect.Effect<McpHandler, string> = Effect.fn("mcpHandler")(
  function* (conversations, serverAgent, skill) {
    const runtime = yield* Effect.runtime();
    const run = Runtime.runPromise(runtime);
    const skills = yield* loadSkillCatalog(skill.text);
    const events = conversationEvents(conversations, serverAgent, run);
    return createMcpHandler(({ authInfo }) => {
      const mcp = new McpServer(
        { name: "sharness", version: packageJson.version },
        { extensions: [events, skills], instructions: INSTRUCTIONS },
      );
      const caller = callerOf(serverAgent, authInfo);
      registerTools({ mcp, conversations, run, caller, skillText: skill.text });
      return mcp;
    });
  },
);

/** The issuer and subject that identify the Server Agent's connections. */
interface ServerAgent {
  readonly issuer: string;
  readonly subject: string;
}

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

type RunPromise = ReturnType<typeof Runtime.runPromise<never>>;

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
function checkSubscription(
  conversations: Conversations,
  principal: string | null,
  cursor: string | null,
  maxEvents: number,
  conversationId?: ConversationId,
) {
  return Effect.gen(function* () {
    const subscriber = yield* decodePrincipal(principal);
    if (cursor === null) {
      const lastCursor = yield* conversations.lastCursor;
      return { events: [], cursor: lastCursor, hasMore: false };
    }
    const startCursor = yield* Schema.decode(Cursor)(cursor);
    return yield* readEventResult(
      conversations,
      subscriber,
      { conversationId, cursor: startCursor },
      maxEvents,
    );
  });
}

/** A subscription and a tool read return the same events and stable IDs. */
const readEventResult = Effect.fn("readMcpEvents")(function* (
  conversations: Conversations,
  reader: Participant,
  input: ReadInput,
  maxEvents: number,
) {
  const page = yield* conversations.readEvents(reader, input);
  // A subscriber may ask for fewer events than a page holds.
  const kept = page.entries.slice(0, maxEvents);
  const cut = kept.length < page.entries.length;
  const events = kept.map(({ cursor: eventId, ...data }) => {
    const timestamp = new Date(data.timestamp).toISOString();
    return { eventId, timestamp, data };
  });
  return {
    events,
    cursor: cut
      ? (kept.at(-1)?.cursor ?? input.cursor ?? START_CURSOR)
      : page.cursor,
    hasMore: cut || page.hasMore,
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
    ({ conversationId }) => {
      const closing = conversations.close(conversationId, caller);
      return Effect.map(closing, () => ({ conversationId }));
    },
  );
}

/** What the tools of one caller's connection share. */
interface ToolContext {
  readonly mcp: McpServer;
  readonly conversations: Conversations;
  readonly run: RunPromise;
  readonly caller: Participant;
  readonly skillText: string;
}

function sendMessage(
  conversations: Conversations,
  sender: Participant,
  { conversationId, message: fields }: SendInput,
) {
  return Effect.gen(function* () {
    const id = yield* newMsgId;
    const message = { id, sender, fields };
    const sendingIn = yield* conversationToSendIn(
      conversations,
      conversationId,
    );
    const result = yield* conversations.send(sendingIn, message);
    // A Client Agent reads the feedback as a reply in the conversation.
    if (result.type === "blocked" && sender === "server") {
      return yield* new MessageBlocked({ feedback: result.feedback });
    }
    return { conversationId: sendingIn };
  });
}

/** A new conversation's ID, or the named one if a conversation has it. Agents do not choose IDs. */
function conversationToSendIn(
  conversations: Conversations,
  conversationId?: ConversationId,
) {
  return Effect.gen(function* () {
    if (conversationId === undefined) {
      return yield* newConversationId;
    }
    const { client } = yield* conversations.state(conversationId);
    if (client === undefined) {
      return yield* new ConversationError({ type: "unknown_conversation" });
    }
    return conversationId;
  });
}

/** The firewall blocked the Server Agent's message. */
class MessageBlocked extends Data.TaggedError("MessageBlocked")<{
  readonly feedback: readonly string[];
}> {}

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

/** A tool's description and its schemas in the form the MCP SDK takes. */
interface ToolDefinition<A, I, B, J> {
  readonly description: string;
  readonly inputSchema: StandardSchemaWithJSON<I, A>;
  readonly outputSchema: StandardSchemaWithJSON<J, B>;
  readonly annotations?: typeof READ_ONLY;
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
