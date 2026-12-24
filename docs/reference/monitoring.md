---
title: Monitoring
---

## Alert event

```typescript
/** An alert in the event store. */
interface MonitoringEvent extends BaseEvent, MonitoringFinding {
  readonly type: "alert";
  /** The signature that raised the alert. */
  readonly signature: SignatureName;
  /** The message at which it raised the alert. */
  readonly msgId: MsgId;
}

/** The part of an alert a signature decides. */
interface MonitoringFinding {
  /** The Client Agent the alert names, if one. */
  readonly client?: AgentCard;
  /** The message type the alert names, if one. */
  readonly messageType?: MessageTypeRef;
  /** Why the signature raised the alert. */
  readonly reason: string;
}

/** The name a deployment assigns to a signature. */
type SignatureName = Brand.Branded<string, "SignatureName">;
```

## Observations

```typescript
/** A submitted message of a conversation with a Client Agent. */
interface ObservedMessage extends ConversationMessageEvent {
  /** The conversation's Client Agent, which sent its first message. */
  readonly client: AgentCard;
  /** Whether this is the conversation's first message. */
  readonly startsConversation: boolean;
}

/** A stored message the firewall allowed. */
interface MonitoringAllowedObservation extends ObservedMessage {
  readonly result: "allowed";
  readonly messageTypes: readonly MessageTypeRef[];
}

/** A stored message the firewall blocked. */
interface MonitoringBlockedObservation extends ObservedMessage {
  readonly result: "blocked";
}

/** A stored message with its firewall result. */
type MonitoringObservation =
  | MonitoringAllowedObservation
  | MonitoringBlockedObservation;
```

## Features and signatures

```typescript
/** Features measure a Client Agent’s activity across conversations or for a single message type. */
interface MonitoringKey {
  readonly client: AgentCard;
  readonly messageType?: MessageTypeRef;
}

/** One value of a feature. */
interface MonitoringValue {
  /** What the value is about. */
  readonly key: MonitoringKey;
  /** The value just before this observation, after older entries expired. */
  readonly previous: number;
  readonly value: number;
}

/** A measurement kept up to date from observations. */
interface MonitoringFeature {
  /**
   * Adds an observation. Returns the values it changed. Monitoring MUST pass
   * each observation once, in append order, to each feature a signature reads.
   */
  readonly observe: (
    observation: MonitoringObservation,
  ) => readonly MonitoringValue[];
}

/** Reads features and decides when to raise an alert. */
interface MonitoringSignature {
  /** The features it reads. */
  readonly features: readonly MonitoringFeature[];
  /**
   * Returns a finding for each alert it raises, given what each of its features
   * returned for one observation. After the features observe an observation,
   * monitoring MUST evaluate each signature once, with the observation’s
   * timestamp and the values that signature’s features returned for the
   * observation.
   */
  readonly evaluate: (
    values: ReadonlyMap<MonitoringFeature, readonly MonitoringValue[]>,
    timestamp: number,
  ) => readonly MonitoringFinding[];
}
```
