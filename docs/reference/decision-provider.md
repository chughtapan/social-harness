---
title: Decision provider
description: The decision provider answers multiple-choice questions using `state`, the data the caller supplies for assessment.
read_when:
  - You need the question types
  - You need the answer types
---

```typescript
interface ChoiceQuestion<Key extends string = string> {
  type: "choice";
  instructions: string;

  /** Maps each option’s key to its text. */
  options: Record<Key, string>;
}

declare function choice<Key extends string>(input: {
  instructions: string;
  options: Record<Key, string>;
}): ChoiceQuestion<Key>;

interface ChoiceAnswer<Key extends string = string> {
  /** The key of the chosen option. */
  value: Key;

  /** Maps each option’s key to its probability. */
  probabilities: Record<Key, number>;
}

/** The answer to a question, whose keys are those of the question’s options. */
type Answer<Q extends ChoiceQuestion> =
  Q extends ChoiceQuestion<infer Key> ? ChoiceAnswer<Key> : never;

type FieldValue =
  | string
  | number
  | boolean
  | readonly FieldValue[]
  | { readonly [name: string]: FieldValue };

/** Returns each question’s answer under the question’s name. */
declare function answer<Q extends Record<string, ChoiceQuestion>>(input: {
  state: Record<string, FieldValue>;
  questions: Q;
}): { [K in keyof Q]: Answer<Q[K]> };
```
