/**
 * @file What a test does as an agent's host: call the server's tools over an
 * MCP connection and read their results. The helpers drive a server in the
 * test's own process and a `sharnessd` process alike.
 */

import type { Client } from "@modelcontextprotocol/client";
import { Duration, Effect, Schema } from "effect";
import { ConversationEvent } from "../../src/events.js";
import {
  type AgentCard,
  AgentId,
  ClientId,
  ConversationId,
  type Message,
  MsgId,
  type Participant,
  UserId,
} from "../../src/messages.js";

/** The Client Agent `agentId` of one user of one application, unless told otherwise. */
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

/** One submitted message and the firewall's result, as the store holds them. */
export function checkedEvents(
  id: string,
  day: number,
  message: Message,
  allowed = true,
) {
  const conversationId = ConversationId.make(id);
  const timestamp = Duration.toMillis(Duration.days(day));
  return [
    { type: "message", conversationId, timestamp, message },
    {
      type: allowed ? "allowed" : "blocked",
      conversationId,
      timestamp,
      msgId: message.id,
      ...(allowed ? {} : { feedback: [] }),
    },
  ];
}

/** The connection of a signed-in agent. */
export interface SignedIn {
  readonly mcp: Client;
}

const fields = Schema.decodeUnknownSync(
  Schema.Record({ key: Schema.String, value: Schema.Unknown }),
);

/** Decode the same payload from an MCP subscription or a tool result. */
export const decodeEvent = Schema.decodeUnknown(ConversationEvent);
const ref = Schema.Struct({ conversationId: ConversationId });
const results = {
  read_skill: Schema.Struct({ text: Schema.String }),
  send_message: ref,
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

export function callTool<Name extends ToolName>(
  agent: SignedIn,
  name: Name,
  input?: object,
): Effect.Effect<
  (typeof results)[Name]["Type"],
  Readonly<Record<string, unknown>>
>;
/**
 * Calls a tool as `agent` and decodes its result. A call the server answers
 * as failed fails with the result's structured fields and, as `message`, the
 * text a model reads. Interrupting the call aborts its request.
 */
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
export const say = (text: string) => ({ norm: "message", type: "say", text });

/** Where a read starts: one conversation or all, after a cursor or from the start. */
export interface ReadParams {
  readonly conversationId?: string;
  readonly cursor?: string;
}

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

/** Messages in append order as received by the agent. */
export const messagesOf = (agent: SignedIn, conversationId?: string) =>
  Effect.map(readMessages(agent, { conversationId }), ({ entries }) => entries);
