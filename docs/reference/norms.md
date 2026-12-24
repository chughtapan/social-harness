---
title: Norms
---

## Types and transitions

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
