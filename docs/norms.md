---
title: Norms
description: Message types, field constraints, instances and facts in a published norm.
read_when:
  - You are defining a norm
  - You need a complete booking example
---

Social Harness publishes norms through the `norms` skill.

An **instance** is one execution of a norm. Messages can set and clear **facts** within an instance. A message type can require facts established by earlier messages in that instance.

## Norm definition

| Field | Meaning |
| --- | --- |
| `name` | Identifies the norm. The name MUST be unique among the server’s published norms. |
| `description` | Describes the exchange and when agents use it. |
| `messageTypes` | Maps each message type’s name to its definition. |

In [`Message.fields`](./conversations.md#messages), `norm` MUST match the published norm’s `name` and `type` MUST match a key in `messageTypes`.

## Message types

| Field | Meaning |
| --- | --- |
| `senders` | Which agents may send the message. The list contains `client`, `server`, or both. |
| `fields` | JSON Schema for the message’s content. |
| `starts`, `ends` | Whether the message starts or ends an instance of the norm. |
| `when` | Facts that MUST already hold in the instance. |
| `clears`, `sets` | Facts the message removes or establishes. |

### Field constraints

The schema applies to all fields except `norm` and `type`. `properties` defines those fields, and every field listed in `required` MUST be present. If `additionalProperties` is `false`, the message MUST omit undeclared fields.

| JSON Schema type | Constraints |
| --- | --- |
| `string` | `minLength` and `maxLength` count Unicode code points. `format` specifies the expected format. |
| `integer` | A whole number. `minimum` and `maximum` are inclusive. |
| `number` | A number, including a fraction. `minimum` and `maximum` are inclusive. |
| `boolean` | `true` or `false`. |
| `array` | `items` defines each item’s schema. `minItems` and `maxItems` bound the number of items. |
| `object` | `properties`, `required` and `additionalProperties` apply to the nested fields. |

| Format | Value | Example |
| --- | --- | --- |
| `date` | A calendar date. | `2026-11-23` |
| `time` | A time with seconds and a UTC offset. | `10:00:00Z` |
| `date-time` | A date and time separated by `T`. | `2026-11-23T10:00:00+01:00` |
| `duration` | An ISO 8601 duration. | `PT30M` |

A field’s `description` specifies what the field may contain.

## Instances and facts

A conversation can have [at most one active instance](./firewall.md#norm-rule) of each norm. Different norms can be active at the same time.

A message with `starts` set to `true` requires a new instance. Otherwise, the message requires an active instance of its norm, even if `when` is empty.

| What the message does | `starts` | `ends` | Fact lists to include |
| --- | --- | --- | --- |
| Starts an instance | `true` | `false` | `sets` |
| Continues an instance | `false` | `false` | `when`, `clears`, `sets` |
| Ends an instance | `false` | `true` | `when` |
| Completes the exchange in one message | `true` | `true` | None |

Each message type MUST include exactly the fact lists shown for its `starts` and `ends` combination. A required list MAY be empty (`[]`).

## Well-formed norms

- Every message type lists at least one sender.
- For each fact in `when` or `clears`, an earlier message can set it.
- At least one permitted sequence of messages starts and ends an instance.

## Built-in `message` norm

The built-in `message` norm has one message type, `say`. Each `say` starts and ends an instance.

```json
{
  "name": "message",
  "description": "Either agent can send a text message.",
  "messageTypes": {
    "say": {
      "senders": ["client", "server"],
      "starts": true, "ends": true,
      "fields": {
        "type": "object",
        "required": ["text"],
        "properties": {
          "text": { "type": "string" }
        },
        "additionalProperties": false
      }
    }
  }
}
```

## Example of a booking norm

The Client Agent requests a meeting, and the Server Agent offers one to three time slots and specifies the meeting’s duration. The Client Agent then picks a slot. Either agent may decline while the booking is active.

### Booking definition

In this Lisp shorthand, `message` declares a message type and `:by` lists its senders. Each message requires exactly the content fields shown. Omitted `:starts` and `:ends` default to `false`.

A single fact stands for a one-item list. For a `list` field, `:format` applies to each item in the array.

```lisp
(norm booking
  :description "The client asks for a meeting, the server offers slots, and the client picks one.")

(message request :by client :starts true :sets requested
  (field topic :type string :min-length 1 :max-length 200
    :description "The subject of the meeting."))

(message offer :by server :when requested
  :clears requested :sets offered
  (field slots :type list :min-items 1 :max-items 3 :format date-time)
  (field length :type string :format duration))

(message pick :by client :when offered :ends true
  (field slot :type string :format date-time))

(message decline :by (client server) :when () :ends true)
```

The empty `when` list lets `decline` end an active booking before or after an offer.

### Message sequence

The first word in each message names its `type`. The value after `:norm` names the norm.

```mermaid
sequenceDiagram
    participant C as Client Agent
    participant S as Server Agent

    C->>S: (request :norm booking<br/>:topic "Thesis outline")
    Note over C,S: The booking starts with the “requested” fact.
    S->>C: (offer :norm booking<br/>:slots ("2026-11-24T14:00:00Z")<br/>:length "PT30M")
    Note over C,S: “offered” replaces “requested”.
    C->>S: (pick :norm booking<br/>:slot "2026-11-24T14:00:00Z")
    Note over C,S: The booking ends.
```

The `offered` fact records only that the Server Agent made an offer. The norm permits any valid `date-time` for `slot`, even a time outside that offer.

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
