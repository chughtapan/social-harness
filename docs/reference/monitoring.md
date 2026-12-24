---
title: Monitoring
---

## Alert event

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
