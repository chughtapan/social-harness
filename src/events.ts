/**
 * @file The fields every event shares, and the event registry, where
 * components register their event schemas and look up each other's.
 */
import { Effect, Schema } from "effect";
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
 * @category Conversation events
 */
export type BaseEvent = typeof BaseEvent.Type;

/** The events others may read, by type. Each component adds its own, by declaration merging. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Components fill it.
export interface EventTypes {}

/** Where components register their event schemas and look up each other's. */
export interface EventRegistry {
  /** Adds the schema of one event type. Fails if the type is already registered. */
  readonly register: <T extends keyof EventTypes, I>(
    type: T,
    schema: Schema.Schema<EventTypes[T], I>,
  ) => Effect.Effect<void, string>;
  /** Returns the schema registered for that type. Fails if nobody registered it. */
  readonly lookup: <T extends keyof EventTypes>(
    type: T,
  ) => Effect.Effect<Schema.Schema<EventTypes[T]>, string>;
}

/** `register` checks each schema against its type, so `lookup` can return it as that type. */
type EventSchemas = Partial<
  Record<keyof EventTypes, Schema.Schema.AnyNoContext>
>;

/** Creates an empty event registry. */
export function createEventRegistry(): EventRegistry {
  const schemas: EventSchemas = {};
  return {
    register: (type, schema) =>
      Effect.suspend(() => {
        if (schemas[type] !== undefined) {
          return Effect.fail(`The event type ${type} is registered twice.`);
        }
        schemas[type] = Schema.typeSchema(schema);
        return Effect.void;
      }),
    lookup: (type) =>
      Effect.suspend(() => {
        const schema = schemas[type];
        return schema === undefined
          ? Effect.fail(`No component registered the event type ${type}.`)
          : Effect.succeed(schema);
      }),
  };
}
