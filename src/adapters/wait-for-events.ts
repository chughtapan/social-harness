/** @file Reading a conversation's events, as both adapters do. */
import { Effect } from "effect";
import type { Conversations } from "../conversations.js";
import type { ReadEventsParams } from "../events.js";
import type { Participant } from "../messages.js";

interface WaitForEventsParams extends ReadEventsParams {
  /** The longest to wait, in seconds. Omit to read once. */
  readonly wait?: number;
  readonly limit?: number;
}

/**
 * Reads the events after the cursor. If the participant can see none yet,
 * waits up to `wait` seconds for the first. Each read continues from the last
 * one's cursor, so it does not start over at events hidden from the participant.
 */
export const waitForEvents = Effect.fn("waitForEvents")(function* (
  conversations: Conversations,
  reader: Participant,
  { conversationId, cursor, wait, limit }: WaitForEventsParams,
) {
  const readAfter = (position?: string) =>
    conversations.readEvents(
      reader,
      { conversationId, cursor: position },
      limit,
    );
  const firstPage = yield* readAfter(cursor);
  if (firstPage.entries.length > 0 || !wait) {
    return firstPage;
  }

  let lastEmptyPage = firstPage;
  const pollUntilEvents = Effect.gen(function* () {
    let page = firstPage;
    while (page.entries.length === 0) {
      lastEmptyPage = page;
      yield* Effect.sleep("250 millis");
      page = yield* readAfter(page.cursor);
    }
    return page;
  });
  return yield* Effect.timeoutTo(pollUntilEvents, {
    duration: wait * 1000,
    onTimeout: () => lastEmptyPage,
    onSuccess: (page) => page,
  });
});
