---
title: Norms
---

## Norm definition

```typescript
type NormName = Brand.Branded<string, "NormName">;

/** Names one message type of one norm. */
interface MessageTypeRef {
  readonly norm: NormName;
  readonly type: MessageTypeName;
}

/** A norm describes how agents exchange messages. */
interface Norm {
  readonly name: NormName;
  readonly description: string;
  readonly messageTypes: Readonly<Record<MessageTypeName, MessageType>>;
}

/** Which agent may send a message. */
type Sender = "client" | "server" | "either";

interface BaseMessageType {
  readonly sender: Sender;
  readonly fieldsSchema: JSONSchema.JsonSchema7Object;
}

/** A message type that needs no active instance. */
interface OpeningMessageType extends BaseMessageType {
  readonly maxPerInstance?: never;
  readonly precondition?: never;
  readonly effect: StartingEffect | StandaloneEffect;
}

/** A message type that needs an active instance. */
interface FollowingMessageType extends BaseMessageType {
  readonly maxPerInstance?: number;
  readonly precondition?: Condition;
  readonly effect?: ContinuingEffect | EndingEffect;
}

/** The sender, field and sequence constraints for one type of message. */
type MessageType = OpeningMessageType | FollowingMessageType;

/** The message type within its norm. */
type MessageTypeName = Brand.Branded<string, "MessageTypeName">;
```

## Preconditions

```typescript
/** Facts are named within a norm. */
type Fact = Brand.Branded<string, "Fact">;

/** A field of the message. */
interface FieldValue {
  readonly field: string;
}

/** A fact of the instance. As a condition, it holds when the fact is set. */
interface FactValue {
  readonly fact: Fact;
}

/** The agent that sends or receives the message, as "client" or "server". */
interface ParticipantValue {
  readonly participant: "sender" | "recipient";
}

/** A value that can be a list. */
type ListValue = FieldValue | FactValue;

/** What a condition compares. */
type Value = ListValue | ParticipantValue;

/** Holds when both values are the same. */
interface EqualsCondition {
  readonly equals: readonly [Value, Value];
}

/** Holds when the first value is an item of the second. */
interface MemberCondition {
  readonly member: readonly [Value, ListValue];
}

/** Holds when every item of the first value is an item of the second. */
interface SubsetCondition {
  readonly subset: readonly [ListValue, ListValue];
}

/** Holds when the number of seconds the fact holds has passed since it was set. */
interface ElapsedCondition {
  readonly elapsed: FactValue;
}

/** A condition that contains no other condition. */
type Test =
  | FactValue
  | EqualsCondition
  | MemberCondition
  | SubsetCondition
  | ElapsedCondition;

/** Holds when every condition holds. */
interface AndCondition {
  readonly and: readonly Condition[];
}

/** Holds when at least one condition holds. */
interface OrCondition {
  readonly or: readonly Condition[];
}

/** Holds when the condition does not. */
interface NotCondition {
  readonly not: Condition;
}

/** What must hold for a message to be allowed. */
type Condition = Test | AndCondition | OrCondition | NotCondition;
```

## Effects

```typescript
/** The value of each fact to set. A flag is set to true. */
type SetFacts = Readonly<Record<Fact, FactContent>>;

interface StartingEffect {
  readonly startInstance: true;
  readonly endInstance?: never;
  readonly clearFacts?: never;
  readonly setFacts?: SetFacts;
}

interface ContinuingEffect {
  readonly startInstance?: never;
  readonly endInstance?: never;
  readonly clearFacts?: readonly Fact[];
  readonly setFacts?: SetFacts;
}

interface EndingEffect {
  readonly startInstance?: never;
  readonly endInstance: true;
  readonly clearFacts?: never;
  readonly setFacts?: never;
}

interface StandaloneEffect {
  readonly startInstance: true;
  readonly endInstance: true;
  readonly clearFacts?: never;
  readonly setFacts?: never;
}

/** What a fact is set to. A flag is set to true. */
type FactContent = true | FieldValue | ParticipantValue;
```

## Instances

```typescript
interface NewInstance {
  readonly state: "new";
  readonly norm: Norm;
}

interface ActiveInstance {
  readonly state: "active";
  readonly norm: Norm;
  readonly facts: Facts;
  /** How many messages of each type the instance has accepted. */
  readonly messageCounts: ReadonlyMap<MessageTypeName, number>;
}

interface EndedInstance {
  readonly state: "ended";
  readonly norm: Norm;
}

/** One execution of a norm. */
type Instance = NewInstance | ActiveInstance | EndedInstance;

interface TransitionAcceptedResult {
  readonly type: "accepted";
  readonly instance: Instance;
}

interface TransitionRejectedResult {
  readonly type: "rejected";
  readonly feedback: readonly string[];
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

/** A fact that is set. */
interface FactState {
  /** A flag has the value true. */
  readonly value: unknown;
  /** Unix milliseconds when the fact was last set. */
  readonly timestamp: number;
}

/** The facts of an instance that are set. */
type Facts = ReadonlyMap<Fact, FactState>;
```
