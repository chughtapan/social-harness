/** @file Exposes conversations and the norms skill over MCP. */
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
  type ConversationReadEventsParams,
  Conversations,
  eventCursor,
  MAXIMUM_WAIT_SECONDS,
  PAGE_SIZE,
} from "../../conversations/index.js";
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

const INSTRUCTIONS = `The server publishes its norms at ${SKILL_URI}, also available through read_skill. A Client Agent can start a conversation by omitting the conversation ID from send_message.

send_message returns a conversation ID and a cursor. The sender can pass both to read_events to read the sent message and any replies.`;

const conversationFilter = {
  conversationId: Schema.optional(ConversationId).annotations({
    description:
      "Without a conversation ID, the read covers all of the agent’s conversations.",
  }),
};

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
  conversationId: Schema.optional(ConversationId).annotations({
    description: "A Client Agent starts a new conversation when omitted.",
  }),
  message: MessageFields.annotations({
    description: "The message content.",
  }),
});

type SendInput = typeof sendInput.Type;

const SEND_MESSAGE = {
  description: "Sends a message in a new or existing conversation.",
  inputSchema: standardSchema(sendInput),
  outputSchema: standardSchema(
    Schema.Struct({
      conversationId: ConversationId.annotations({
        description:
          "The conversation in which Social Harness accepted the message.",
      }),
      cursor: eventCursor.annotations({
        description: "A read from this cursor includes the sent message.",
      }),
    }),
  ),
};

const readInput = Schema.Struct({
  ...conversationFilter,
  cursor: Schema.optional(eventCursor).annotations({
    description:
      "The read resumes after this cursor. Without one, the agent receives only new events.",
  }),
  wait: Schema.optional(
    Schema.Number.pipe(
      Schema.positive(),
      Schema.lessThanOrEqualTo(MAXIMUM_WAIT_SECONDS),
    ),
  ).annotations({
    description:
      "Maximum time in seconds to wait for an event. By default, the call returns immediately.",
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
  cursor: eventCursor.annotations({
    description: "Where the next read resumes.",
  }),
  hasMore: Schema.Boolean.annotations({
    description: "Whether another matching event is available after this page.",
  }),
});

const READ_EVENTS = {
  description: "Returns messages and reports when a conversation ends.",
  inputSchema: standardSchema(readInput),
  outputSchema: standardSchema(readOutput),
  annotations: READ_ONLY,
};

const CLOSE_CONVERSATION = {
  description:
    "Either participant can close the conversation. A closed conversation accepts no further messages.",
  inputSchema: standardSchema(conversationReference),
  outputSchema: standardSchema(conversationReference),
};

const CONVERSATION_ERRORS = {
  closed: "This conversation is closed.",
  unknown_conversation: "Unknown conversation. Check the conversation ID.",
  unavailable: "Service temporarily unavailable. Try again.",
};

/** Keep the issuer and local token expiry fixed across directory changes. */
export const mcpApp = Effect.fn("mcpApp")(function* (
  host: string,
  port: number,
) {
  const { authentication, serverSubject: subject } = yield* mcpConfig;
  const auth = yield* mcpAuthentication(authentication, host, port, subject);
  return (skill: NormsSkill) => createApp(host, subject, auth, skill);
});

type Authentication = Effect.Effect.Success<
  ReturnType<typeof mcpAuthentication>
>;

/** Serves MCP at `/mcp` and issuer metadata when available. */
const createApp = Effect.fnUntraced(function* (
  host: string,
  subject: string,
  auth: Authentication,
  skill: NormsSkill,
) {
  const { issuer, resource, bearerAuth, metadataRouter } = auth;
  const handler = yield* mcpHandler({ issuer, subject }, skill);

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

/** Identify each caller from the verified connection. The two agents use the same tools. */
export const mcpHandler = Effect.fn("mcpHandler")(function* (
  serverAgent: ServerAgent,
  skill: NormsSkill,
) {
  const runtime = yield* Effect.runtime<Conversations>();
  const run = Runtime.runPromise(runtime);
  const skills = yield* loadSkillCatalog(skill.text);
  const events = conversationEvents(serverAgent, run);
  return createMcpHandler(({ authInfo }) => {
    const mcp = new McpServer(
      { name: "sharness", version: packageJson.version },
      { extensions: [events, skills], instructions: INSTRUCTIONS },
    );
    const caller = callerOf(serverAgent, authInfo);
    registerTools({ mcp, run, caller, skillText: skill.text });
    return mcp;
  });
});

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
function conversationEvents(serverAgent: ServerAgent, run: RunPromise) {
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
    description: "Conversation events.",
    inputSchema: standardSchema(Schema.Struct(conversationFilter)),
    payloadSchema: standardSchema(ConversationEvent),
    check: ({ principal, maxEvents, signal }, { conversationId }, cursor) => {
      const checking = checkSubscription(
        principal,
        cursor,
        maxEvents,
        conversationId,
      );
      return run(checking, { signal });
    },
  });
  return events;
}

type RunPromise = ReturnType<typeof Runtime.runPromise<Conversations>>;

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

function checkSubscription(
  principal: string | null,
  cursor: string | null,
  maxEvents?: number,
  conversationId?: ConversationId,
) {
  return Effect.gen(function* () {
    const subscriber = yield* decodePrincipal(principal);
    const start =
      cursor === null ? undefined : yield* Schema.decode(eventCursor)(cursor);
    return yield* readEventResult(subscriber, {
      conversationId,
      cursor: start,
      maxEvents,
    });
  });
}

/** A subscription and a tool read return the same events and stable IDs. */
const readEventResult = Effect.fn("readMcpEvents")(function* (
  reader: Participant,
  input: ConversationReadEventsParams,
) {
  const conversations = yield* Conversations;
  const page = yield* conversations.readEvents(reader, input);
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
  const { caller, skillText } = context;
  registerTool(context, "read_skill", READ_SKILL, () =>
    Effect.succeed({ text: skillText }),
  );
  registerTool(context, "send_message", SEND_MESSAGE, (input) =>
    sendMessage(caller, input),
  );
  registerTool(context, "read_events", READ_EVENTS, (input) =>
    readEventResult(caller, input),
  );
  registerTool(
    context,
    "close_conversation",
    CLOSE_CONVERSATION,
    ({ conversationId }) =>
      Effect.gen(function* () {
        const conversations = yield* Conversations;
        yield* conversations.close(conversationId, caller);
        return { conversationId };
      }),
  );
}

interface ToolContext {
  readonly mcp: McpServer;
  readonly run: RunPromise;
  readonly caller: Participant;
  readonly skillText: string;
}

function sendMessage(
  sender: Participant,
  { conversationId, message: fields }: SendInput,
) {
  return Effect.gen(function* () {
    const conversations = yield* Conversations;
    const id = yield* newMsgId;
    const message = { id, sender, fields };
    // Agents cannot choose a new conversation's ID.
    if (conversationId !== undefined) {
      const { client } = yield* conversations.state(conversationId);
      if (client === undefined) {
        return yield* new ConversationError({ type: "unknown_conversation" });
      }
    }
    const sendingIn = conversationId ?? (yield* newConversationId);
    const result = yield* conversations.send(sendingIn, message);
    // A Client Agent reads the feedback as a reply in the conversation.
    if (result.type === "blocked" && sender === "server") {
      return yield* new MessageBlocked({ feedback: result.feedback });
    }
    return { conversationId: sendingIn, cursor: result.cursor };
  });
}

/** The Server Agent receives feedback as a tool error. */
class MessageBlocked extends Data.TaggedError("MessageBlocked")<{
  readonly feedback: readonly string[];
}> {}

function registerTool<A, I, B extends object, J extends object>(
  { mcp, run }: ToolContext,
  name: string,
  tool: ToolDefinition<A, I, B, J>,
  execute: (input: A) => Effect.Effect<B, unknown, Conversations>,
) {
  const outputSchema: StandardSchemaWithJSON<object, object> =
    tool.outputSchema;
  mcp.registerTool(name, { ...tool, outputSchema }, (input, { mcpReq }) => {
    const answering = toolResult(execute(input));
    return run(answering, { signal: mcpReq.signal });
  });
}

interface ToolDefinition<A, I, B, J> {
  readonly description: string;
  readonly inputSchema: StandardSchemaWithJSON<I, A>;
  readonly outputSchema: StandardSchemaWithJSON<J, B>;
  readonly annotations?: typeof READ_ONLY;
}

/** A failure or defect becomes a tool error with guidance for the caller. */
function toolResult(execution: Effect.Effect<object, unknown, Conversations>) {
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
    "The server could not complete this call. Try again later.",
  );
});

function errorResult(text: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text }],
  };
}

/**
 * The MCP SDK needs a JSON Schema alongside the validator, which Effect's own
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
