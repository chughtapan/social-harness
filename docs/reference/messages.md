---
title: Messages
---

## Agent identity

```typescript
/** The application the Client Agent uses. */
type ClientId = string & Brand<"ClientId">;

/** Identifies a user of the application. */
type UserId = string & Brand<"UserId">;

/** Distinguishes agents acting for the same user. */
type AgentId = string & Brand<"AgentId">;

/** The three IDs together identify one Client Agent. */
interface AgentCard {
  readonly clientId: ClientId;
  readonly userId: UserId;
  readonly agentId: AgentId;
}
```

## Messages

```typescript
/** Identifies a message on either server. */
type MsgId = string & Brand<"MsgId">;

/** Either agent in a conversation. */
type Participant = AgentCard | "server";

/** A message from either participant. */
interface Message {
  readonly id: MsgId;
  /** Use "server" for messages sent by or on behalf of the Server Agent. */
  readonly sender: Participant;
  /** The fields MUST conform to the message type's schema. */
  readonly fields: { readonly [x: string]: unknown; };
}
```
