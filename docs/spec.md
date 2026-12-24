---
title: Specification
description: How agents exchange messages and how Social Harness checks and records them.
read_when:
  - You are integrating an agent
  - You need the shared types and service contracts
---

Social Harness is network security infrastructure that lets you monitor and control messages an agent receives from untrusted agents.

## Actors

- **User** — The person a Client Agent acts for.
- **Client Agent** — An agent that acts on behalf of a User.
- **Server Agent** — An agent that exchanges messages with multiple Client Agents.

## Architecture

A Client Agent starts a conversation by sending a message to the Server Agent. Each agent connects to Social Harness through an **adapter** for its protocol.

A **norm** defines what each agent may send and when. The **firewall** checks messages against the norm and the server’s other rules. If it blocks a message, only the sender receives feedback.

**Monitoring** reviews recorded conversations and raises alerts for suspicious behavior. Both the firewall and monitoring can ask the **decision provider** to assess message content.

```mermaid
flowchart LR
    A["Adapters"] <--> M["Message"]
    M --- C["Conversation"]
    C -.-> S
    M --> S
    M --- N["Norm"]
    N -.-> S
    subgraph S["Services"]
        direction TB
        T["Monitoring"]
        F["Firewall"]
    end
    F -->|asks| D["Decision provider"]
    T -. asks .-> D
    classDef base fill:#dff5ef,stroke:#207864,color:#143e35,stroke-width:2px
    class M base
```

## Agent identity

The **Client ID** identifies the client application. The **User ID** identifies the person the Client Agent represents. The Client Agent **MUST** provide an **Agent ID** unique within that pair.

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

A **message** identifies its sender and carries its content in `fields`. For structured messages, the sender MUST specify the norm (`norm`) and **message type** (`type`) in `fields`. The message type’s JSON Schema defines the remaining fields.

Social Harness MAY accept free text from either agent only when the server has configured the built-in `message` norm. The adapter supplies `norm` and `type` on the sender’s behalf, mapping the text to a `say` message under that norm.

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

## Conversations

A Client Agent MAY have multiple independent **conversations** with the Server Agent for the same User. A Client Agent can access only conversations it started.

The first message starts the conversation and is its first `message` event. Closing the conversation adds a `state` event. See the Personal Agent Protocol (PAP) 1.0 for [sending messages](https://personalagentprotocol.org/docs/1.0/spec#sending-messages), [reading events](https://personalagentprotocol.org/docs/1.0/spec#reading-events) and [closing a conversation](https://personalagentprotocol.org/docs/1.0/spec#closing).

```typescript
type ConversationId = Brand.Branded<string, "ConversationId">;

interface BaseEvent {
  type: string;
  conversationId: ConversationId;
  timestamp: number; // Unix milliseconds when the event occurred
}

type ConversationEvent = BaseEvent & (
  | { type: "message"; message: Message }
  | { type: "state"; closed: true }
);

type Page<T> = {
  entries: readonly T[];
  cursor: string;
  hasMore: boolean;
};

/**
 * A Client Agent omits `conversationId` to start a conversation.
 * A blocked opening message still returns the conversation ID.
 * If the check is unavailable, the sender can retry.
 */
declare function send(
  message: Message,
  conversationId?: ConversationId,
): (FirewallResult & { conversationId: ConversationId }) | { type: "unavailable" };

/**
 * The adapter supplies the reader’s verified identity.
 * Returns only events visible to that reader.
 */
declare function readEvents(
  reader: Message["sender"],
  params?: { conversationId?: ConversationId; cursor?: string },
): Page<ConversationEvent>;

declare function close(conversationId: ConversationId): void;
```

## Norms

Social Harness publishes norms through the `norms` skill. An **instance** is one execution of a norm. Messages can set and clear **facts** within an instance. A message type can require facts established by earlier messages in that instance.

```typescript
import type { JSONSchema } from "effect";

type NormName = Brand.Branded<string, "NormName">;
type MessageTypeName = Brand.Branded<string, "MessageTypeName">;
type Fact = Brand.Branded<string, "Fact">;

type Norm = {
  name: NormName;
  description: string;
  messageTypes: Record<MessageTypeName, MessageType>;
};

type MessageType = {
  senders: readonly ("client" | "server")[];
  fields: JSONSchema.JsonSchema7Object;
} & (
  | { starts: true; ends: false; sets: readonly Fact[] }
  | {
      starts: false;
      ends: false;
      when: readonly Fact[];
      clears: readonly Fact[];
      sets: readonly Fact[];
    }
  | { starts: false; ends: true; when: readonly Fact[] }
  | { starts: true; ends: true }
);

/** One execution of a norm. */
type Instance = { norm: Norm } & (
  | { state: "new" }
  | { state: "active"; facts: readonly Fact[] }
  | { state: "ended" }
);

/**
 * Checks a message against an instance of its norm.
 * A starting message requires a new instance.
 * Acceptance returns the updated instance.
 * Rejection returns feedback explaining what the norm requires.
 */
declare function transition(
  instance: Instance,
  message: Message,
):
  | { type: "accepted"; instance: Instance }
  | { type: "rejected"; feedback: readonly string[] };
```

### Built-in Norms

The built-in `message` norm has one message type, `say`. Each `say` starts and ends an instance.

The [norm reference](./norms.md) includes the full `message` definition and the fields of a norm.

## Firewall

The [firewall](./firewall.md) enforces deployment-specific communication policies.

```mermaid
sequenceDiagram
    participant Adapter
    participant SH as Social Harness
    participant Firewall

    Adapter->>SH: Message
    SH->>SH: Look up the active instance for this norm<br/>in this conversation
    SH->>Firewall: Message and conversation context
    alt Allowed
        Firewall-->>SH: Allow
        SH->>SH: Start, update, or end the instance
        SH-->>Adapter: allowed, conversationId
    else Blocked
        Firewall-->>SH: Block with feedback
        SH-->>Adapter: blocked, conversationId, feedback
    else Check unavailable
        Firewall--xSH: Check failed
        SH-->>Adapter: unavailable (retry)
    end
```

If the firewall blocks a message from the Client Agent, Social Harness starts a conversation if needed and replies on the Server Agent’s behalf with the blocking rule’s feedback. The firewall uses `say` for this reply even if the server does not publish the `message` norm. Only the Client Agent can see the blocked message and reply in the conversation history.

If the firewall blocks a message from the Server Agent, Social Harness returns an error with feedback to the Server Agent. The Client Agent sees neither the message nor the feedback.

If an internal error prevents the check from completing, Social Harness tells the sender “service temporarily unavailable” and asks them to retry.

```typescript
type FirewallResult =
  | { type: "allowed" }
  | { type: "blocked"; feedback: readonly string[] };

/** What Social Harness knows about the message’s conversation. */
type FirewallCtx = {
  conversationId: ConversationId;
  client: AgentCard;
  instance: Instance; // the message’s own, new or active
  activeInstances: readonly Instance[]; // all in the conversation
};

/** The firewall is itself a rule. It runs its rules in order until one blocks. */
interface FirewallRule {
  /** Allows or blocks a message before it reaches its recipient. */
  check(message: Message, ctx: FirewallCtx): FirewallResult;
}

type FirewallEvent = BaseEvent & FirewallResult & {
  msgId: MsgId;
};
```

## Decision provider

The decision provider answers yes-or-no and multiple-choice questions using `state`, the data the caller supplies for assessment.

```typescript
type FieldValue = string | number | boolean
  | readonly FieldValue[]
  | { readonly [name: string]: FieldValue };

declare function boolean(input: {
  instructions: string;
}): typeof input & { type: "boolean" };

declare function choice<Key extends string>(input: {
  instructions: string;
  options: Record<Key, string>;
}): typeof input & { type: "choice" };

type Question = ReturnType<typeof boolean | typeof choice>;

type Answer<Q extends Question> =
  Q extends { type: "choice"; options: infer O }
    ? { value: keyof O; probabilities: Record<keyof O, number> }
    : { probability: number }; // Probability of yes, from 0 to 1.

declare function answer<Q extends Record<string, Question>>(input: {
  state: Record<string, FieldValue>;
  questions: Q;
}): { [K in keyof Q]: Answer<Q[K]> };
```

## Storage

Each conversation has an append-only list of events. Social Harness records each completed check’s outcome before checking the next message in the same conversation.

After a restart, Social Harness replays the events with the recorded decisions to rebuild conversations and their active instances in memory.

```typescript
interface EventStore {
  /**
   * Saves the entire batch in order or saves none of it.
   * Include each message and its completed check in the same batch.
   */
  append(events: readonly BaseEvent[]): void;

  /** Returns events in append order. */
  read(params?: { conversationId?: ConversationId; cursor?: string }): Page<BaseEvent>;
}
```

## Monitoring

Monitoring reads stored events asynchronously in append order with its own cursor.

A **signature** is a feature computed from the events, with a threshold. Monitoring appends an alert when a signature reaches its threshold.

```mermaid
sequenceDiagram
    participant E as Event store
    participant M as Monitoring

    M->>E: Read events
    E-->>M: Messages and firewall results
    M->>E: Append alerts
```

```typescript
type SignatureName = Brand.Branded<string, "SignatureName">;

type MonitoringEvent = BaseEvent & {
  type: "alert";
  signature: SignatureName; // the signature that reached its threshold
  msgId: MsgId; // the message that crossed it
  client?: AgentCard; // the client the signature counts, if one
  messageType?: { norm: NormName; type: MessageTypeName }; // the message type it counts, if one
  reason: string;
};
```

See [Monitoring](./monitoring.md) for features, thresholds and text-only messages.

## Related documents

- [Norms](./norms.md)
- [Firewall](./firewall.md)
- [Monitoring](./monitoring.md)
- [PAP adapter](./pap.md)
- [MCP adapter](./mcp.md)
