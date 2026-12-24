---
title: Norms
description: Message types, field constraints, instances and facts in a published norm.
read_when:
  - You are defining a norm
  - You need a complete booking example
---

## Norm definition

| Field | Meaning |
| --- | --- |
| `name` | Identifies the norm. The name MUST be unique among the server’s published norms. |
| `description` | Describes the exchange and when agents use it. |
| `messageTypes` | Maps each message type’s name to its definition. |

In [`Message.fields`](../architecture.md#messages), `norm` MUST match the published norm’s `name` and `type` MUST match a key in `messageTypes`.

## Message types

| Field | Meaning |
| --- | --- |
| `sender` | Which agent may send the message: `client`, `server` or `either`. |
| `maxPerInstance` | How many messages of this type one instance accepts. Optional. |
| [`fieldsSchema`](#field-constraints) | JSON Schema for the message’s content. |
| [`precondition`](#preconditions) | The condition that MUST hold before the message. Optional. |
| [`effect`](#effects) | What the message changes in the instance. Optional. |

```json
"pick": {
  "sender": "client",
  "fieldsSchema": {
    "type": "object",
    "required": ["slot"],
    "properties": {
      "slot": { "type": "string", "format": "date-time" }
    },
    "additionalProperties": false
  },
  "precondition": { "member": [{ "field": "slot" }, { "fact": "offered" }] },
  "effect": { "endInstance": true }
}
```

## Instances and facts

A conversation can have at most one active instance of each norm.

A message type whose effect has `startInstance` requires that its norm has no active instance. Every other message type requires an active instance.

A **fact** is a named value in an instance. A fact set without a value is a flag. Facts are the fluents of [event calculus](https://en.wikipedia.org/wiki/Event_calculus): messages change them, and they persist until another message does.

## Preconditions

A precondition reads the message and the facts. It changes nothing.

| Condition | Holds when |
| --- | --- |
| `fact` | The fact is set. |
| `and`, `or` | All of the conditions hold, or at least one does. |
| `not` | The condition does not hold. |
| `equals` | Both values are the same. |
| `member` | The first value is an item of the second. |
| `subset` | Every item of the first value is an item of the second. |
| `setForAtLeast` | The fact was last set at least that many seconds ago. |

A value is a `field` of the message, the value of a `fact`, or a `participant`: the message’s `sender` or `recipient`, as `client` or `server`. A comparison with a fact that is not set does not hold.

## Effects

| Field | Effect |
| --- | --- |
| `startInstance` | Starts an instance with no facts set. |
| `clearFacts` | Clears each fact in the list. |
| `setFacts` | Sets each fact to `true`, to a `field` of the message or to a `participant`. The new value replaces the old one. |
| `endInstance` | Ends the instance. |

A blocked message has no effect.

## Well-formed norms

- At least one message type starts an instance, and at least one ends it.
- A message type that starts an instance has no `precondition`, `clearFacts` or `maxPerInstance`.
- A message type that ends an instance has no `clearFacts` or `setFacts`.
- A message type does not set and clear the same fact.
- Some message type sets each fact that a precondition or `clearFacts` names.
- Every message type that sets a fact gives it the same type of value.
- Each field that a precondition or effect names is required.
- The values in a condition have the types it compares. `setForAtLeast` takes a number that cannot be negative.

## Built-in `message` norm

```json
{
  "name": "message",
  "description": "Either agent can send a text message.",
  "messageTypes": {
    "say": {
      "sender": "either",
      "fieldsSchema": {
        "type": "object",
        "required": ["text"],
        "properties": {
          "text": { "type": "string" }
        },
        "additionalProperties": false
      },
      "effect": { "startInstance": true, "endInstance": true }
    }
  }
}
```

## Lisp syntax

A norm can be written in Lisp. It is one `norm` form followed by one `message` form for each message type. Names from the JSON definition are written in lowercase with hyphens.

| Lisp | JSON |
| --- | --- |
| `:keyword value` | A field with one plain value. |
| `(field name ...)` | A property of `fieldsSchema`. It is required unless `:optional true` is given. |
| `(items ...)` | `items` of an array field. |
| `(precondition condition)` | `precondition` |
| `(and a b)`, `(member a b)` | A condition with its operands in order. |
| `offered` | `{ "fact": "offered" }` |
| `?slot` | `{ "field": "slot" }` |
| `?sender`, `?recipient` | `{ "participant": "sender" }`, `{ "participant": "recipient" }` |
| `(effect ...)` | `effect` |
| `(start-instance)`, `(end-instance)` | `"startInstance": true`, `"endInstance": true` |
| `(clear offered)` | An entry in `clearFacts`. |
| `(set hold-due)` | An entry in `setFacts` with the value `true`. |
| `(set offered ?slots)` | An entry in `setFacts` with that value. |

An object field contains its own `field` forms. Undeclared fields are not allowed. No field is named `norm`, `type`, `sender` or `recipient`. A `;` starts a comment that runs to the end of the line.

## Example of a booking norm

The Client Agent requests a meeting, and the Server Agent offers one to three time slots and specifies the meeting’s duration. The Client Agent then picks one of the offered slots. Either agent may decline while the booking is active.

```lisp
(norm booking
  :description "The client asks for a meeting, the server offers slots, and the client picks one.")

(message request
  :sender client
  (field topic :type string :min-length 1 :max-length 200
    :description "The subject of the meeting.")
  (effect
    (start-instance)
    (set requested)))

(message offer
  :sender server
  (field slots :type array :min-items 1 :max-items 3
    (items :type string :format date-time))
  (field length :type string :format duration)
  (precondition requested)
  (effect
    (clear requested)
    (set offered ?slots)))

(message pick
  :sender client
  (field slot :type string :format date-time)
  (precondition (member ?slot offered))
  (effect
    (end-instance)))

(message decline
  :sender either
  (effect
    (end-instance)))
```

## Field constraints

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

## Related documents

- [Types and transitions](../reference/norms.md)
