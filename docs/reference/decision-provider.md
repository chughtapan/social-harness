---
title: Decision provider
description: The decision provider answers yes-or-no and multiple-choice questions using `state`, the data the caller supplies for assessment.
read_when:
  - You need the question types
  - You need the answer types
---

```typescript
interface BooleanQuestion {
  type: "boolean";
  instructions: string;
}

interface ChoiceQuestion<Key extends string = string> {
  type: "choice";
  instructions: string;

  /** Maps each option’s key to its text. */
  options: Record<Key, string>;
}

type Question = BooleanQuestion | ChoiceQuestion;

declare function boolean(input: { instructions: string }): BooleanQuestion;

declare function choice<Key extends string>(input: {
  instructions: string;
  options: Record<Key, string>;
}): ChoiceQuestion<Key>;

interface BooleanAnswer {
  /** Probability of yes, from 0 to 1. */
  probability: number;
}

interface ChoiceAnswer<Key extends string = string> {
  /** The key of the chosen option. */
  value: Key;

  /** Maps each option’s key to its probability. */
  probabilities: Record<Key, number>;
}

/** The kind of answer a question gets. */
type Answer<Q extends Question> =
  Q extends ChoiceQuestion<infer Key> ? ChoiceAnswer<Key> : BooleanAnswer;

type FieldValue =
  | string
  | number
  | boolean
  | readonly FieldValue[]
  | { readonly [name: string]: FieldValue };

/** Returns each question’s answer under the question’s name. */
declare function answer<Q extends Record<string, Question>>(input: {
  state: Record<string, FieldValue>;
  questions: Q;
}): { [K in keyof Q]: Answer<Q[K]> };
```

## Related documents

- [Firewall](../concepts/firewall.md#norm-rule)
- [Monitoring](../concepts/monitoring.md#text-only-messages)
