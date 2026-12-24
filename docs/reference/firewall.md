---
title: Firewall
---

## Types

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
