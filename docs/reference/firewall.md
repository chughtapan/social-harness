---
title: Firewall
---

## Types

```typescript
interface FirewallAllowedResult {
  type: "allowed";
}

interface FirewallBlockedResult {
  type: "blocked";
  feedback: readonly string[];
}

type FirewallResult = FirewallAllowedResult | FirewallBlockedResult;

/** What Social Harness knows about the message’s conversation. */
interface FirewallCtx {
  conversationId: ConversationId;
  client: AgentCard;

  /** The message’s own norm instance, new or active. */
  instance: Instance;

  /** All active instances in the conversation. */
  activeInstances: readonly Instance[];
}

/** The firewall is itself a rule. It runs its rules in order until one blocks. */
interface FirewallRule {
  /** Allows or blocks a message before it reaches its recipient. */
  check(message: Message, ctx: FirewallCtx): FirewallResult;
}

interface FirewallAllowedEvent extends BaseEvent {
  type: "allowed";
  msgId: MsgId;
}

interface FirewallBlockedEvent extends BaseEvent {
  type: "blocked";
  msgId: MsgId;
  feedback: readonly string[];
}

type FirewallEvent = FirewallAllowedEvent | FirewallBlockedEvent;
```
