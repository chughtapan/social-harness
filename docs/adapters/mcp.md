---
title: MCP adapter
description: How agents exchange messages using Model Context Protocol tools.
read_when:
  - You are connecting an MCP host
  - You need the tool signatures
---

The Model Context Protocol (MCP) adapter enables Client Agents and Server Agents to exchange messages without implementing PAP.

## Instructions for the host

> The server publishes its norms at `skill://norms/SKILL.md`, also available through [`read_skill`](#read_skill). A Client Agent can start a conversation by omitting the conversation ID from [`send_message`](#send_message).
>
> `send_message` returns a conversation ID and a cursor. The sender can pass both to [`read_events`](#read_events) to read the sent message and any replies.

## Shared types

The tools use the [shared message](../reference/messages.mdx#message) and [conversation types](../reference/conversations.mdx). A [cursor](../architecture.md#conversations) is an opaque string. The agent provides the message content. Social Harness identifies the sender from the agent’s access token. A deployment MAY use a trusted gateway to handle [MCP authorization](https://modelcontextprotocol.io/specification/latest/basic/authorization) and pass the sender’s verified identity to Social Harness.

```typescript
interface ConversationRef {
  conversationId: ConversationId;
}
```

## Tools

### read_skill

Hosts that support the [MCP Skills extension](https://skills.extensions.modelcontextprotocol.io/specification/beta/skills) can discover the `norms` skill with `skills/list`, inspect its metadata with `skills/get` and read it with `resources/read`.

```typescript
type SkillUri = Brand.Branded<string, "SkillUri">;

declare function read_skill(input: { uri: SkillUri }): { text: string };
```

### send_message

```typescript
/** Sends a message in a new or existing conversation. */
declare function send_message(input: {
  /** A Client Agent starts a new conversation when omitted. */
  conversationId?: ConversationId;

  /** The message content. */
  message: Record<string, unknown>;
}): {
  /** The conversation in which Social Harness accepted the message. */
  conversationId: ConversationId;

  /** A read from this cursor includes the sent message. */
  cursor: Cursor<ConversationEvent>;
};
```

### read_events

```typescript
import type { EventResult } from "@modelcontextprotocol/server/ext/events";

/** Returns messages and reports when a conversation ends. */
declare function read_events(input: {
  /** Without a conversation ID, the read covers all of the agent’s conversations. */
  conversationId?: ConversationId;

  /** The read resumes after this cursor. Without one, the agent receives only new events. */
  cursor?: Cursor<ConversationEvent>;

  /**
   * Maximum time in seconds to wait for an event.
   * By default, the call returns immediately.
   */
  wait?: number;
}): EventResult<ConversationEvent>;
```

When both `cursor` and `wait` are omitted, the read returns an empty page and a cursor marking the present.

The returned `cursor` marks where the next read resumes, even if the page is empty. Each `eventId` also serves as a cursor immediately after that event. `hasMore` indicates whether another matching event is available after this page.

Agents MAY subscribe to `org.social-harness/conversation` through MCP Events and filter by `conversationId`. Subscriptions follow the same cursor rules as `read_events`.

#### Example

A Client Agent sends a message and reads the result. The next read waits up to `waitSeconds` seconds if no further events are available.

```typescript
const sent = await send_message({ message });
const page = await read_events(sent);

const next = await read_events({
  conversationId: sent.conversationId,
  cursor: page.cursor,
  wait: waitSeconds,
});
```

### close_conversation

```typescript
/** Closes the conversation. Either participant can close it. */
declare function close_conversation(input: ConversationRef): ConversationRef;
```

## Related documents

- [Setup](https://github.com/chughtapan/social-harness/blob/main/skills/setup/SKILL.md)
- [Messages](../architecture.md#messages)
- [Conversations](../architecture.md#conversations)
- [Norms](../concepts/norms.md)
