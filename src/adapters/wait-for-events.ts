/** @file Reading a conversation's events, as both adapters do. */
import { Effect } from "effect";
import type { Conversations } from "../conversations.js";
import type { ReadEventsParams } from "../events.js";
import type { Participant } from "../messages.js";

/**
 * Reads the events after the cursor. If the participant can see none yet,
 * waits up to `wait` seconds for the first. Each read continues from the last
 * one's cursor, so it does not start over at events hidden from the participant.
 */
export const waitForEvents = Effect.fn("waitForEvents")(function* (
  conversations: Conversations,
  reader: Participant,
  {
    conversationId,
    cursor,
    wait,
    limit,
  }: ReadEventsParams & { readonly wait?: number; readonly limit?: number },
) {
  const read = (from?: string) =>
    conversations.readEvents(reader, { conversationId, cursor: from }, limit);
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
