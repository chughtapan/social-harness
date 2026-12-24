---
title: Messages
---

## Agent identity

```typescript
import type { Brand } from "effect";

type ClientId = Brand.Branded<string, "ClientId">;
type UserId = Brand.Branded<string, "UserId">;
type AgentId = Brand.Branded<string, "AgentId">;

interface AgentCard {
  clientId: ClientId;
  userId: UserId;
  agentId: AgentId;
}
```

## Messages

```typescript
type MsgId = Brand.Branded<string, "MsgId">;

/** Either agent in a conversation. */
type Participant = AgentCard | "server";

interface Message {
  id: MsgId;

  /** Use "server" for messages sent by or on behalf of the Server Agent. */
  sender: Participant;

  /** The fields MUST conform to the message type's schema. */
  fields: Record<string, unknown>;
}
```
