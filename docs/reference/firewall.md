---
title: Firewall
---

## Firewall rules

```typescript
interface FirewallAllowedResult {
  readonly type: "allowed";
}

interface FirewallBlockedResult {
  readonly type: "blocked";
  readonly feedback: readonly string[];
}

/** A completed check either permits delivery or explains what the sender can correct. */
type FirewallResult = FirewallAllowedResult | FirewallBlockedResult;

/** What Social Harness knows about the message’s conversation. */
interface FirewallCtx {
  readonly conversationId: ConversationId;
  readonly client: AgentCard;
  /** The message’s own norm instance, new or active. */
  readonly instance: Instance;
  /** All active instances in the conversation. */
  readonly activeInstances: readonly Instance[];
}

/** The firewall is itself a rule. It runs its rules in order until one blocks. */
interface FirewallRule {
  /** Allows or blocks a message before it reaches its recipient. */
  check(
    message: Message,
    ctx: FirewallCtx,
  ): Effect.Effect<FirewallResult, unknown>;
}
```

## Firewall events

```typescript
interface FirewallAllowedEvent {
  readonly type: "allowed";
  readonly conversationId: ConversationId;
  /** Unix milliseconds when the event occurred. */
  readonly timestamp: number;
  readonly msgId: MsgId;
}

interface FirewallBlockedEvent {
  readonly type: "blocked";
  readonly conversationId: ConversationId;
  /** Unix milliseconds when the event occurred. */
  readonly timestamp: number;
  readonly msgId: MsgId;
  readonly feedback: readonly string[];
}

/** The result of checking the message identified by `msgId`. */
type FirewallEvent = FirewallAllowedEvent | FirewallBlockedEvent;
```
