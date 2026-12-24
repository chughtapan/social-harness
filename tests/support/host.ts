/**
 * @file What a test does as an agent's host: call the server's tools over an
 * MCP connection and read their results. The helpers drive a server in the
 * test's own process and a `sharnessd` process alike.
 */

import type { Client } from "@modelcontextprotocol/client";
import { Effect, Schema } from "effect";
import {
  conversationEvent,
  type ConversationMessageEvent,
} from "../../src/events.js";
import { externalConversationId } from "../../src/messages.js";

/** The connection of a signed-in agent. */
export interface SignedIn {
  readonly mcp: Client;
}

const fields = Schema.decodeUnknownSync(
  Schema.Record({ key: Schema.String, value: Schema.Unknown }),
);

/** Decode the same payload from an MCP subscription or a tool result. */
export const decodeEvent = Schema.decodeUnknown(conversationEvent);
const ref = Schema.Struct({ conversationId: externalConversationId });
const results = {
  read_skill: Schema.Struct({ text: Schema.String }),
  send_message: ref,
  read_events: Schema.Struct({
    events: Schema.Array(
      Schema.Struct({
        eventId: Schema.String,
        timestamp: Schema.String,
        data: conversationEvent,
      }),
    ),
    cursor: Schema.String,
    hasMore: Schema.Boolean,
  }),
  close_conversation: ref,
};
type ToolName = keyof typeof results;

export function callTool<Name extends ToolName>(
  agent: Pick<SignedIn, "mcp">,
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
  agent: Pick<SignedIn, "mcp">,
  name: ToolName,
  input: object = {},
): Effect.Effect<unknown, Readonly<Record<string, unknown>>> {
  const output: Schema.Schema.AnyNoContext = results[name];
  return Effect.tryPromise((signal) =>
    agent.mcp.callTool({ name, arguments: { ...input } }, { signal }),
  ).pipe(
    Effect.orDie,
    Effect.flatMap((result) =>
      result.isError === true
        ? Effect.fail({
            ...fields(result.structuredContent ?? {}),
            message: result.content
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join("\n"),
          })
        : Schema.decodeUnknown(output)(result.structuredContent).pipe(
            Effect.map((decoded): unknown => decoded),
            Effect.orDie,
          ),
    ),
  );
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

/** Read all remaining messages from a conversation or across conversations. */
export const readMessages = Effect.fn("readMessages")(function* (
  agent: SignedIn,
  params: { conversationId?: string; cursor?: string } = {},
) {
  const entries: ConversationMessageEvent[] = [];
  let { cursor } = params;
  let page;
  do {
    page = yield* callTool(agent, "read_events", {
      conversationId: params.conversationId,
      cursor,
    });
    for (const { data } of page.events) {
      if (data.type === "message") {
        entries.push(data);
      }
    }
    cursor = page.cursor;
  } while (page.hasMore);
  return { entries, cursor };
});

/** Messages in append order as received by the agent. */
export const messagesOf = (
  agent: SignedIn,
  conversationId?: string,
  cursor?: string,
) =>
  Effect.map(
    readMessages(agent, { conversationId, cursor }),
    ({ entries }) => entries,
  );
