/** @file PAP message identity at either endpoint. */
import type { Schema } from "effect";
import {
  type AgentCard,
  AgentId,
  ClientId,
  clientName,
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

/** Keep the agent’s full identity separate from an issuer and subject pair. */
export function clientAgentName({ clientId, userId, agentId }: AgentCard) {
  return clientName(JSON.stringify([clientId, userId]), agentId);
}
