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
> `send_message` returns a conversation ID and a cursor. The sender can pass both to [`read_events`](#read_events) to see whether Social Harness delivered or blocked the message and to read any replies.

## Shared types

The tools use the [shared message](../reference/messages.mdx#message) and [conversation types](../reference/conversations.mdx). A [cursor](../reference/storage.mdx#cursor) is an opaque string on the wire. The host supplies the message fields. The authenticated connection identifies the sender. A deployment MAY use a trusted gateway to handle [MCP authorization](https://modelcontextprotocol.io/specification/latest/basic/authorization) and pass the sender’s verified identity to Social Harness.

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

  /** The fields of the message. */
  message: Record<string, unknown>;
}): {
  /** The conversation in which Social Harness accepted the message. */
  conversationId: ConversationId;

  /** Identifies the place before delivery or firewall feedback. */
  cursor: Cursor<ConversationEvent>;
};
```

### read_events

```typescript
import type { EventResult } from "@modelcontextprotocol/server/ext/events";

/** Returns a page of conversation events visible to the agent. */
declare function read_events(input: {
  /** Omission includes all conversations visible to the agent. */
  conversationId?: ConversationId;

  /** Events follow this cursor. Omission starts the read from now. */
  cursor?: Cursor<ConversationEvent>;

  /**
   * Maximum time in seconds to wait for an event.
   * Omission returns immediately.
   */
  wait?: number;
}): EventResult<ConversationEvent>;
```

When both `cursor` and `wait` are omitted, the read returns an empty page and a [cursor](../architecture.md#conversations) marking the present.

The returned `cursor` identifies where the next read resumes. It can advance past events hidden from the reader, even on an empty page. Each `eventId` also serves as a cursor immediately after that event. `hasMore` indicates whether another matching event is available after this page.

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
- [Blocked messages](../concepts/firewall.md#blocked-messages)
- [Norms](../concepts/norms.md)
