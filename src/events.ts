/** @file The fields every event shares, and the event registry. */
import { Schema } from "effect";
import { ConversationId } from "./messages.js";

/** Shared by every event in the append-only store. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- Each component's events extend these fields.
export const BaseEvent = Schema.Struct({
  type: Schema.String,
  conversationId: ConversationId,
  /** Unix milliseconds when the event occurred. */
  timestamp: Schema.NonNegativeInt,
});
/**
 * Shared by every event in the append-only store.
 *
 * @category Events
 */
export type BaseEvent = typeof BaseEvent.Type;

/** The events others may read, by type. Each component adds its own, by declaration merging. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Components fill it.
export interface EventTypes {}

/**
 * The schema of each event type. A component exports the schemas of its
 * events, and the event store decodes each event it returns with them.
 */
export type EventRegistry = {
  readonly [T in keyof EventTypes]: Schema.Schema<EventTypes[T]>;
};
