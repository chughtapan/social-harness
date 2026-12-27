/**
 * @file The verified identity of a Client Agent and the three IDs it is made of.
 */
import { Schema } from "effect";

/** The application the Client Agent uses. */
export const ClientId = Schema.NonEmptyString.pipe(Schema.brand("ClientId"));
/**
 * The application the Client Agent uses.
 *
 * @category Agent identity
 */
export type ClientId = typeof ClientId.Type;

/** Identifies a user of the application. */
export const UserId = Schema.NonEmptyString.pipe(Schema.brand("UserId"));
/**
 * Identifies a user of the application.
 *
 * @category Agent identity
 */
export type UserId = typeof UserId.Type;

/** Distinguishes agents acting for the same user. */
export const AgentId = Schema.NonEmptyString.pipe(Schema.brand("AgentId"));
/**
 * Distinguishes agents acting for the same user.
 *
 * @category Agent identity
 */
export type AgentId = typeof AgentId.Type;

/** The verified identity of one Client Agent. */
// eslint-disable-next-line agent-code-guard/no-exported-brand-constructor -- This schema is shared by message and adapter boundaries.
export const AgentCard = Schema.Struct({
  clientId: ClientId,
  userId: UserId,
  agentId: Schema.optional(AgentId),
});
/**
 * The IDs together identify one Client Agent.
 *
 * @category Agent identity
 */
export type AgentCard = typeof AgentCard.Type;

/** Identifies the same Client Agent across conversations. */
export function agentCardKey({ clientId, userId, agentId }: AgentCard): string {
  return JSON.stringify([clientId, userId, agentId]);
}
