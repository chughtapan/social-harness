---
title: Decision provider
---

## Questions and answers

```typescript
interface ChoiceQuestion<Key extends string = string> {
  readonly type: "choice";
  readonly instructions: string;

  /** Maps each option’s key to its text. */
  readonly options: Record<Key, string>;
}

interface ChoiceAnswer<Key extends string = string> {
  /** The key of the chosen option. */
  readonly value: Key;

  /** Maps each option’s key to its probability. */
  readonly probabilities: Record<Key, number>;
}

/** The answer to a question, whose keys are those of the question’s options. */
type Answer<Q extends ChoiceQuestion> =
  Q extends ChoiceQuestion<infer Key> ? ChoiceAnswer<Key> : never;

/** A provider assesses JSON data supplied by its caller. */
type FieldValue =
  | string
  | number
  | boolean
  | readonly FieldValue[]
  | { readonly [name: string]: FieldValue };

/** Preserve the option names in both the selected value and the probability map. */
declare function choice<Key extends string>(input: {
  instructions: string;
  options: Record<Key, string>;
}): ChoiceQuestion<Key>;

/** The provider gave no usable answer. `transient` is true when sending the request again might succeed. */
class DecisionProviderError extends Data.TaggedError(
  "DecisionProviderError",
)<{ readonly transient: boolean }> {}

/** The decision provider answers multiple-choice questions using `state`, the data the caller supplies for assessment. */
interface DecisionProvider {
  /** Returns each question’s answer under the question’s name. */
  answer<Q extends Record<string, ChoiceQuestion>>(input: {
    state: Record<string, FieldValue>;
    questions: Q;
  }): Effect.Effect<{ [K in keyof Q]: Answer<Q[K]> }, DecisionProviderError>;
}
```
