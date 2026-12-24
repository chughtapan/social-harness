---
title: Messages
---

## Agent identity

```typescript
import type { Brand } from "effect";

type ClientId = Brand.Branded<string, "ClientId">;
type UserId = Brand.Branded<string, "UserId">;
type AgentId = Brand.Branded<string, "AgentId">;

type AgentCard = {
  clientId: ClientId;
  userId: UserId;
  agentId: AgentId;
};
```

## Messages

```typescript
type MsgId = Brand.Branded<string, "MsgId">;

type Message = {
  id: MsgId;

  /** Use "server" for messages sent by or on behalf of the Server Agent. */
  sender: AgentCard | "server";

  /** The fields MUST conform to the message type's schema. */
  fields: Record<string, unknown>;
};
```
