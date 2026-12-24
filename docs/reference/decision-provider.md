---
title: Decision provider
description: The decision provider answers yes-or-no and multiple-choice questions using `state`, the data the caller supplies for assessment.
read_when:
  - You need the question types
  - You need the answer types
---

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

## Related documents

- [Firewall](../concepts/firewall.md#norm-rule)
- [Monitoring](../concepts/monitoring.md#text-only-messages)
