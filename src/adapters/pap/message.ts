/** @file PAP message identity at either endpoint. */
import { Effect, Schema } from "effect";
import type { Conversations } from "../../server.js";
import { messageFields, type ReadEventsParams } from "../../events.js";
import {
  type AgentCard,
  AgentId,
  ClientId,
  type Message,
  messageText,
  type Participant,
  UserId,
} from "../../messages.js";

/** The same verified claims identify the sender in either PAP deployment. */
export const agentClaims = {
  iss: ClientId,
  sub: UserId,
  agent_id: AgentId,
} as const;

/** Construct the Client Agent’s identity from its verified Session. */
export function agentCard(
  claims: Schema.Struct.Type<typeof agentClaims>,
): AgentCard {
  return { clientId: claims.iss, userId: claims.sub, agentId: claims.agent_id };
}

/** A PAP message contains text or structured data. */
export const content = {
  text: Schema.optional(messageText),
  data: Schema.optional(messageFields.fields),
} as const;

/** Map PAP text to the built-in norm and pass structured fields through. */
export function fieldsOf({
  text,
  data,
}: Schema.Struct.Type<typeof content>): Message["fields"] | undefined {
  if (text === undefined) {
    return data;
  }
  return data === undefined
    ? { norm: "message", type: "say", text }
    : undefined;
}

/**
 * The PAP and MCP adapters use the same ordered, participant-visible stream.
 * Wait from the most recent cursor so a read never scans the same hidden events twice.
 */
export const readEvents = Effect.fn("waitForEvents")(function* (
  server: Conversations,
  reader: Participant,
  {
    conversationId,
    cursor,
    wait,
    limit,
  }: ReadEventsParams & { readonly wait?: number; readonly limit?: number },
) {
  const read = (from?: string) =>
    server.readEvents(reader, { conversationId, cursor: from }, limit);
  const first = yield* read(cursor);
  if (first.entries.length > 0 || !wait) {
    return first;
  }
  let lastEmpty = first;
  const poll = Effect.gen(function* () {
    let page = first;
    while (page.entries.length === 0) {
      lastEmpty = page;
      yield* Effect.sleep("250 millis");
      page = yield* read(page.cursor);
    }
    return page;
  });
  return yield* poll.pipe(
    Effect.timeoutTo({
      duration: wait * 1000,
      onTimeout: () => lastEmpty,
      onSuccess: (page) => page,
    }),
  );
});
