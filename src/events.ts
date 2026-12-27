/** @file Declares the fields every event shares and maps event types to the schemas that decode them. */
import { Schema } from "effect";
import { ConversationId } from "./messages.js";

/** Extend these fields when defining a stored event. */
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

/**
 * Maps each stored event’s `type` to its payload.
 *
 * @category Events
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Components fill it.
export interface EventTypes {}

/** Readers use these schemas to decode stored events. Each component supplies those of its events. */
export type EventRegistry = {
  readonly [T in keyof EventTypes]: Schema.Schema<EventTypes[T]>;
};
