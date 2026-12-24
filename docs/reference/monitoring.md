---
title: Monitoring
---

## Alert event

```typescript
type SignatureName = Brand.Branded<string, "SignatureName">;

/** Names one message type of one norm. */
interface MessageTypeRef {
  norm: NormName;
  type: MessageTypeName;
}

interface MonitoringEvent extends BaseEvent {
  type: "alert";

  /** The signature that raised the alert. */
  signature: SignatureName;

  /** The message at which it raised the alert. */
  msgId: MsgId;

  /** The Client Agent the alert names, if one. */
  client?: AgentCard;

  /** The message type the alert names, if one. */
  messageType?: MessageTypeRef;

  reason: string;
}
```
