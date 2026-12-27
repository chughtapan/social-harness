/** @file Registers event schemas by type for decoding stored events. */
import { Effect, Schema } from "effect";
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

/** Each component adds its event types through declaration merging. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Components fill it.
export interface EventTypes {}

/** Readers use these schemas to decode stored events. */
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

/** Each server registers its event types once before readers start. */
export function createEventRegistry(): EventRegistry {
  const schemas: Partial<Record<keyof EventTypes, Schema.Schema.AnyNoContext>> =
    {};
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
