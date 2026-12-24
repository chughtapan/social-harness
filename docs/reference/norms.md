---
title: Norms
---

## Types and transitions

```typescript
import type { JSONSchema } from "effect";

type NormName = Brand.Branded<string, "NormName">;
type MessageTypeName = Brand.Branded<string, "MessageTypeName">;
type Fact = Brand.Branded<string, "Fact">;

/** A field of the message. */
interface FieldValue {
  field: string;
}

/** A fact of the instance. As a condition, it holds when the fact is set. */
interface FactValue {
  fact: Fact;
}

/** The agent that sends or receives the message, as "client" or "server". */
interface ParticipantValue {
  participant: "sender" | "recipient";
}

type Value = FieldValue | FactValue | ParticipantValue;

/** Holds when every condition holds. */
interface AndCondition {
  and: readonly Condition[];
}

/** Holds when at least one condition holds. */
interface OrCondition {
  or: readonly Condition[];
}

/** Holds when the condition does not. */
interface NotCondition {
  not: Condition;
}

/** Holds when both values are the same. */
interface EqualsCondition {
  equals: readonly [Value, Value];
}

/** Holds when the first value is an item of the second. */
interface MemberCondition {
  member: readonly [Value, FieldValue | FactValue];
}

/** Holds when every item of the first value is an item of the second. */
interface SubsetCondition {
  subset: readonly [FieldValue | FactValue, FieldValue | FactValue];
}

/** Holds when the number of seconds the fact holds has passed since it was set. */
interface ElapsedCondition {
  elapsed: FactValue;
}

type Condition =
  | FactValue
  | AndCondition
  | OrCondition
  | NotCondition
  | EqualsCondition
  | MemberCondition
  | SubsetCondition
  | ElapsedCondition;

/** The value of each fact to set. A flag is set to true. */
type SetFacts = Record<Fact, true | FieldValue | ParticipantValue>;

interface StartingEffect {
  startInstance: true;
  endInstance?: never;
  clearFacts?: never;
  setFacts?: SetFacts;
}

interface ContinuingEffect {
  startInstance?: never;
  endInstance?: never;
  clearFacts?: readonly Fact[];
  setFacts?: SetFacts;
}

interface EndingEffect {
  startInstance?: never;
  endInstance: true;
  clearFacts?: never;
  setFacts?: never;
}

interface StandaloneEffect {
  startInstance: true;
  endInstance: true;
  clearFacts?: never;
  setFacts?: never;
}

interface BaseMessageType {
  sender: "client" | "server" | "either";
  fieldsSchema: JSONSchema.JsonSchema7Object;
}

/** A message type that needs no active instance. */
interface OpeningMessageType extends BaseMessageType {
  maxPerInstance?: never;
  precondition?: never;
  effect: StartingEffect | StandaloneEffect;
}

/** A message type that needs an active instance. */
interface FollowingMessageType extends BaseMessageType {
  maxPerInstance?: number;
  precondition?: Condition;
  effect?: ContinuingEffect | EndingEffect;
}

type MessageType = OpeningMessageType | FollowingMessageType;

interface Norm {
  name: NormName;
  description: string;
  messageTypes: Record<MessageTypeName, MessageType>;
}

/** A fact that is set. */
interface FactState {
  /** A flag has the value true. */
  value: unknown;

  /** Unix milliseconds when the fact was last set. */
  timestamp: number;
}

interface NewInstance {
  state: "new";
  norm: Norm;
}

interface ActiveInstance {
  state: "active";
  norm: Norm;
  facts: ReadonlyMap<Fact, FactState>;

  /** How many messages of each type the instance has accepted. */
  messageCounts: ReadonlyMap<MessageTypeName, number>;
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
 * The timestamp is when the message is checked, in Unix milliseconds.
 * A starting message requires a new instance.
 * Acceptance returns the updated instance.
 * Rejection returns feedback explaining what the norm requires.
 */
declare function transition(
  instance: Instance,
  message: Message,
  timestamp: number,
): TransitionResult;
```
