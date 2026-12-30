/** @file Calls MCP tools and decodes their results for tests. */

import type { Client } from "@modelcontextprotocol/client";
import { Effect, Schema } from "effect";
import { ConversationEvent } from "../../src/conversations/index.js";
import {
  type AgentCard,
  AgentId,
  ClientId,
  UserId,
} from "../../src/identity.js";
import {
  ConversationId,
  type Message,
  MsgId,
  type Participant,
} from "../../src/messages.js";

const ref = Schema.Struct({ conversationId: ConversationId });
const results = {
  read_skill: Schema.Struct({ text: Schema.String }),
  send_message: Schema.Struct({ ...ref.fields, cursor: Schema.String }),
  read_events: Schema.Struct({
    events: Schema.Array(
      Schema.Struct({
        eventId: Schema.String,
        timestamp: Schema.String,
        data: ConversationEvent,
      }),
    ),
    cursor: Schema.String,
    hasMore: Schema.Boolean,
  }),
  close_conversation: ref,
};
type ToolName = keyof typeof results;

const fields = Schema.decodeUnknownSync(
  Schema.Record({ key: Schema.String, value: Schema.Unknown }),
);

/** The connection of a signed-in agent. */
export interface SignedIn {
  readonly mcp: Client;
}

/**
 * Tool errors retain the structured fields and the text the model sees
 * in `message`. Interrupting the call aborts the request.
 */
export function callTool<Name extends ToolName>(
  agent: SignedIn,
  name: Name,
  input?: object,
): Effect.Effect<
  (typeof results)[Name]["Type"],
  Readonly<Record<string, unknown>>
>;
export function callTool(
  agent: SignedIn,
  name: ToolName,
  input: object = {},
): Effect.Effect<unknown, Readonly<Record<string, unknown>>> {
  const output: Schema.Schema.AnyNoContext = results[name];
  return Effect.gen(function* () {
    const call = Effect.tryPromise((signal) =>
      agent.mcp.callTool({ name, arguments: { ...input } }, { signal }),
    );
    const result = yield* Effect.orDie(call);
    if (result.isError === true) {
      const message = result.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
      const failure = { ...fields(result.structuredContent ?? {}), message };
      return yield* Effect.fail(failure);
    }
    const decoding = Schema.decodeUnknown(output)(result.structuredContent);
    const decoded: unknown = yield* Effect.orDie(decoding);
    return decoded;
  }).pipe(Effect.withSpan("callTool"));
}

/** Send the message fields through the same tool for both participants. */
export const send = (
  sender: SignedIn,
  input: {
    readonly conversationId?: string;
    readonly message: Readonly<Record<string, unknown>>;
  },
) => callTool(sender, "send_message", input);

/** The fields of a built-in text message. */
export { say } from "../../src/norms/index.js";

/** The cursor from which this agent can follow new events. */
export const currentCursor = (agent: SignedIn) =>
  Effect.map(callTool(agent, "read_events"), ({ cursor }) => cursor);

/** Messages in append order as received by the agent. */
export const messagesOf = (agent: SignedIn, params: ReadParams) =>
  Effect.map(readMessages(agent, params), ({ entries }) => entries);

/** Omit the conversation ID to read across conversations. */
export interface ReadParams {
  readonly conversationId?: string;
  readonly cursor: string;
}

/** Read all remaining messages from a conversation or across conversations. */
export const readMessages = Effect.fn("readMessages")(function* (
  agent: SignedIn,
  params: ReadParams,
) {
  const { events, cursor } = yield* readEvents(agent, params);
  const entries = events
    .map(({ data }) => data)
    .filter((event) => event.type === "message");
  return { entries, cursor };
});

/** Follow the cursor through all remaining pages, including closures. */
export const readEvents = Effect.fn("readEvents")(function* (
  agent: SignedIn,
  params: ReadParams,
) {
  let page = yield* callTool(agent, "read_events", params);
  const events = [...page.events];
  while (page.hasMore) {
    page = yield* callTool(agent, "read_events", {
      ...params,
      cursor: page.cursor,
    });
    events.push(...page.events);
  }
  return { events, cursor: page.cursor };
});

/** By default, agents share a user and application. */
export const agent = (
  agentId: string,
  { clientId = "app", userId = "user" } = {},
): AgentCard => ({
  clientId: ClientId.make(clientId),
  userId: UserId.make(userId),
  agentId: AgentId.make(agentId),
});

/** A message as an adapter constructs it. */
export const messageFrom = (
  sender: Participant,
  fields: Message["fields"],
  id = "message",
): Message => ({ id: MsgId.make(id), sender, fields });
