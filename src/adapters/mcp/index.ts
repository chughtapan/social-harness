/** @file MCP tools, skill discovery and event subscriptions for either participant. */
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
import type { Norms } from "../../norms.js";
import packageJson from "../../../package.json" with { type: "json" };
import {
  ConversationError,
  type Conversations,
  MAXIMUM_WAIT_SECONDS,
} from "../../conversations.js";
import {
  ConversationEvent,
  cursorSchema as cursor,
  PAGE_SIZE,
} from "../../events.js";
import {
  AgentCard,
  ConversationId,
  MessageFields,
  newMsgId,
  Participant,
} from "../../messages.js";
import { normsSkill } from "../norms-skill.js";
import { waitForEvents } from "../wait-for-events.js";

/** This package's version, reported to MCP clients and in telemetry. */
export const packageVersion: string = packageJson.version;

const SKILL_URI = "skill://norms/SKILL.md";
const INSTRUCTIONS = `Read the server’s norms at ${SKILL_URI} before sending your first message. If only tools are available, pass this URI to read_skill. Use read_events to receive messages and send_message with the conversation ID to reply. A Client Agent can start a conversation by omitting the conversation ID. Close the conversation when finished.`;
const ref = Schema.Struct({ conversationId: ConversationId });
const filter = { conversationId: Schema.optional(ConversationId) };
const skillInput = Schema.Struct({ uri: Schema.Literal(SKILL_URI) });
const skillOutput = Schema.Struct({ text: Schema.String });
const sendInput = Schema.Struct({
  ...filter,
  message: MessageFields.annotations({
    description: "The fields of the Message.",
  }),
});
const read = Schema.Struct({
  ...filter,
  cursor: Schema.optional(cursor).annotations({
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
const eventResult = Schema.Struct({
  events: Schema.Array(
    Schema.Struct({
      eventId: Schema.NonEmptyString,
      timestamp: Schema.String,
      data: ConversationEvent,
    }),
  ).pipe(Schema.maxItems(PAGE_SIZE)),
  cursor,
  hasMore: Schema.Boolean,
});
const decodePrincipal = Schema.decodeUnknown(Schema.parseJson(Participant));
const decodeAgentCard = Schema.decodeUnknownSync(AgentCard);

class ToolError extends Data.TaggedError("ToolError")<{
  readonly reason: string;
  readonly message: string;
  readonly feedback?: readonly string[];
}> {}

interface Registration {
  readonly mcp: McpServer;
  readonly conversations: Conversations;
  readonly run: ReturnType<typeof Runtime.runPromise<never>>;
}

/** A subscription and a tool read return the same events and stable IDs. */
const occurrences = Effect.fn("readMcpEvents")(function* (
  conversations: Conversations,
  reader: Participant,
  params: typeof read.Type,
  maxEvents?: number,
) {
  const page = yield* waitForEvents(conversations, reader, {
    ...params,
    limit: Math.min(maxEvents ?? PAGE_SIZE, PAGE_SIZE),
  });
  return {
    events: page.entries.map((entry) => {
      const { cursor: eventId, ...data } = entry;
      return {
        eventId,
        timestamp: new Date(data.timestamp).toISOString(),
        data,
      };
    }),
    cursor: page.cursor,
    hasMore: page.hasMore,
  } satisfies EventResult<ConversationEvent>;
});

/** Identify each caller from the verified connection. The two agents use the same tools. */
export const mcpHandler: (
  conversations: Conversations,
  serverAgent: { readonly issuer: string; readonly subject: string },
  norms: Norms,
) => Effect.Effect<McpHandler, Error> = Effect.fn("mcpHandler")(
  function* (conversations, serverAgent, norms) {
    const run = Runtime.runPromise(yield* Effect.runtime());
    const { text } = normsSkill(norms);
    const skills = yield* Effect.tryPromise({
      try: () =>
        SkillCatalog.load(memorySkillFiles({ "norms/SKILL.md": text }), {
          strict: true,
        }),
      catch: () => new Error("Could not load the norms skill."),
    });
    const caller = (auth?: AuthInfo): Participant =>
      auth?.extra?.issuer === serverAgent.issuer &&
      auth.extra.subject === serverAgent.subject
        ? "server"
        : decodeAgentCard({
            clientId: auth?.clientId,
            userId: auth?.extra?.subject,
            agentId: auth?.extra?.agentId,
          });
    const start = Effect.map(conversations.latest, (latest) => ({
      events: [],
      cursor: latest,
      hasMore: false,
    }));
    const events = new EventsExtension({
      getPrincipal: ({ http }) => JSON.stringify(caller(http?.authInfo)),
      checkIntervalMs: 1000,
      webhookTtlMs: 30 * 60_000,
      webhookSender: nodeWebhookSender(),
    });
    events.registerEvent("org.social-harness/conversation", {
      description: "Conversation messages and closures visible to this agent.",
      inputSchema: standard(Schema.Struct(filter)),
      payloadSchema: standard(ConversationEvent),
      check: ({ principal, maxEvents, signal }, input, after) =>
        run(
          Effect.flatMap(decodePrincipal(principal), (participant) =>
            after === null
              ? start
              : occurrences(
                  conversations,
                  participant,
                  { ...input, cursor: after },
                  maxEvents,
                ),
          ),
          { signal },
        ),
    });
    return createMcpHandler(({ authInfo }) => {
      const mcp = new McpServer(
        { name: "sharnessd", version: packageVersion },
        { extensions: [events], instructions: INSTRUCTIONS },
      );
      skills.attach(mcp);
      registerTools({ mcp, conversations, run }, caller(authInfo), text);
      return mcp;
    });
  },
);

/** The handler that answers MCP requests. */
export type McpHandler = ReturnType<typeof createMcpHandler>;

function registerTools(at: Registration, reader: Participant, text: string) {
  const { conversations } = at;
  register(
    at,
    "read_skill",
    {
      description: `Read the server’s norms at ${SKILL_URI} before sending your first message.`,
      input: skillInput,
      output: skillOutput,
      readOnly: true,
    },
    () => Effect.succeed({ text }),
  );
  register(
    at,
    "send_message",
    {
      description:
        "The conversation ID confirms that Social Harness accepted the request. Use read_events to see the outcome. A Client Agent can start a conversation by omitting the conversation ID.",
      input: sendInput,
      output: ref,
    },
    ({ conversationId, message }) =>
      Effect.gen(function* () {
        const result = yield* conversations.send(
          { id: yield* newMsgId, sender: reader, fields: message },
          conversationId,
        );
        if (result.type === "unavailable") {
          return yield* unavailable();
        }
        // A Client Agent reads the feedback as a reply in the conversation.
        if (result.type === "blocked" && reader === "server") {
          return yield* new ToolError({
            reason: "blocked",
            message: result.feedback.join("\n"),
            feedback: result.feedback,
          });
        }
        return { conversationId: result.conversationId };
      }),
  );
  register(
    at,
    "read_events",
    {
      description: `Returns up to ${PAGE_SIZE} events. Each event carries its payload in data. Save the cursor to resume.`,
      input: read,
      output: eventResult,
      readOnly: true,
    },
    (input) => occurrences(conversations, reader, input),
  );
  register(
    at,
    "close_conversation",
    {
      description: "Close a conversation. Its history stays readable.",
      input: ref,
      output: ref,
    },
    (input) =>
      Effect.as(conversations.close(input.conversationId, reader), input),
  );
}

function register<A, I, B extends object, J extends object, E>(
  { mcp, run }: Registration,
  name: string,
  tool: {
    readonly description: string;
    readonly input: Schema.Schema<A, I>;
    readonly output: Schema.Schema<B, J>;
    readonly readOnly?: true;
  },
  execute: (input: A) => Effect.Effect<B, E>,
) {
  const outputSchema: StandardSchemaWithJSON<object, object> = standard(
    tool.output,
  );
  mcp.registerTool(
    name,
    {
      description: tool.description,
      inputSchema: standard(tool.input),
      outputSchema,
      annotations: tool.readOnly && {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    (input, ctx) =>
      run(
        execute(input).pipe(
          Effect.map((structuredContent) => ({ structuredContent })),
          Effect.catchAll((error) => Effect.succeed(failed(error))),
          Effect.catchAllDefect((defect) =>
            Effect.logError("A tool call ended unexpectedly", defect).pipe(
              Effect.as({
                isError: true as const,
                content: [
                  {
                    type: "text" as const,
                    text: "The server could not complete this call. Try again; if it keeps failing, check the server's log.",
                  },
                ],
              }),
            ),
          ),
        ),
        { signal: ctx.mcpReq.signal },
      ),
  );
}

function failed(error: unknown) {
  const { reason, feedback, message } = toolError(error);
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
    structuredContent: feedback ? { reason, feedback } : { reason },
  };
}

function toolError(error: unknown) {
  if (error instanceof ToolError) {
    return error;
  }
  if (error instanceof ConversationError) {
    return new ToolError({
      reason: error.type,
      message:
        error.type === "closed"
          ? "This conversation is closed."
          : "Unknown conversation. Check the conversation ID.",
    });
  }
  return unavailable();
}

function unavailable() {
  return new ToolError({
    reason: "unavailable",
    message: "Service temporarily unavailable. Try again.",
  });
}

/**
 * Converts an Effect schema to the Standard Schema form the MCP SDK takes.
 * The SDK needs a JSON Schema alongside the validator, which Effect's own
 * conversion does not include. Unknown fields are rejected.
 */
function standard<A, I>(
  schema: Schema.Schema<A, I>,
): StandardSchemaWithJSON<I, A> {
  const definitions: Record<string, JSONSchema.JsonSchema7> = {};
  const root = JSONSchema.fromAST(schema.ast, {
    definitions,
    target: "jsonSchema2020-12",
    topLevelReferenceStrategy: "skip",
  });
  const json = () => ({
    ...root,
    ...(Object.keys(definitions).length === 0 ? {} : { $defs: definitions }),
  });
  return {
    "~standard": {
      ...Schema.standardSchemaV1(schema, { onExcessProperty: "error" })[
        "~standard"
      ],
      jsonSchema: { input: json, output: json },
    },
  };
}
