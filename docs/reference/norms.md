---
title: Norms
---

## Types and transitions

```typescript
import type { JSONSchema } from "effect";

type NormName = Brand.Branded<string, "NormName">;
type MessageTypeName = Brand.Branded<string, "MessageTypeName">;
type Fact = Brand.Branded<string, "Fact">;

interface BaseMessageType {
  senders: readonly ("client" | "server")[];
  fields: JSONSchema.JsonSchema7Object;
}

interface StartingMessageType extends BaseMessageType {
  starts: true;
  ends: false;
  sets: readonly Fact[];
}

interface ContinuingMessageType extends BaseMessageType {
  starts: false;
  ends: false;
  when: readonly Fact[];
  clears: readonly Fact[];
  sets: readonly Fact[];
}

interface EndingMessageType extends BaseMessageType {
  starts: false;
  ends: true;
  when: readonly Fact[];
}

interface StandaloneMessageType extends BaseMessageType {
  starts: true;
  ends: true;
}

type MessageType =
  | StartingMessageType
  | ContinuingMessageType
  | EndingMessageType
  | StandaloneMessageType;

interface Norm {
  name: NormName;
  description: string;
  messageTypes: Record<MessageTypeName, MessageType>;
}

interface NewInstance {
  state: "new";
  norm: Norm;
}

interface ActiveInstance {
  state: "active";
  norm: Norm;
  facts: readonly Fact[];
}

interface EndedInstance {
  state: "ended";
  norm: Norm;
}

/** One execution of a norm. */
type Instance = NewInstance | ActiveInstance | EndedInstance;

interface TransitionAcceptedResult {
  type: "accepted";
  instance: Instance;
}

interface TransitionRejectedResult {
  type: "rejected";
  feedback: readonly string[];
}

type TransitionResult = TransitionAcceptedResult | TransitionRejectedResult;

/**
 * Checks a message against an instance of its norm.
 * A starting message requires a new instance.
 * Acceptance returns the updated instance.
 * Rejection returns feedback explaining what the norm requires.
 */
declare function transition(instance: Instance, message: Message): TransitionResult;
```
