---
title: Norms
description: Message types, field constraints, instances and facts in a norm.
read_when:
  - You are defining a norm
  - You need a complete booking example
---

## Norm definition

| Field | Meaning |
| --- | --- |
| `name` | Identifies the norm. The name MUST be unique among the server’s norms. |
| `description` | Describes the exchange and when agents use it. |
| `messageTypes` | The norm’s message types. |

In [`Message.fields`](../reference/messages.mdx#property-fields), `norm` MUST match the `name` of one of the server’s norms and `type` MUST match the `name` of one of its `messageTypes`.

## Message types

| Field | Meaning |
| --- | --- |
| `name` | Identifies the message type. The name MUST be unique within the norm. |
| `comment` | Comments above and inside the message declaration. |
| `sender` | Identifies the agent allowed to send the message (`client`, `server` or `either`). |
| [`fieldsSchema`](#field-constraints) | JSON Schema for the message’s content. |
| `maxPerInstance` | The most messages of this type an instance accepts. Unlimited if omitted. |
| [`precondition`](#preconditions) | Condition that MUST already hold in the instance. |
| `effect` | Whether the message starts or ends an instance of the norm (`startInstance`, `endInstance`), and the facts it removes or establishes (`clearFacts`, `setFacts`). |

## Instances and facts

An **instance** is one execution of a norm. Messages can set and clear **facts** within an instance. A message type can require facts established by earlier messages in that instance.

A conversation can have at most one active instance of each norm. Different norms can be active at the same time.

A message with `startInstance` set to `true` requires a new instance. Otherwise, the message requires an active instance of its norm, even if it has no `precondition`.

| What the message does | `startInstance` | `endInstance` | What it MAY include |
| --- | --- | --- | --- |
| Starts an instance | `true` | Omitted | `setFacts` |
| Continues an instance | Omitted | Omitted | `maxPerInstance`, `precondition`, `clearFacts`, `setFacts` |
| Ends an instance | Omitted | `true` | `maxPerInstance`, `precondition` |
| Completes the exchange in one message | `true` | `true` | None |

Each message type MUST omit any of these fields not shown for its `startInstance` and `endInstance` combination.

A message MAY set a fact to `true`, to one of its fields, or to its `sender` or `recipient`. Setting a fact again MUST replace its value. A message MUST NOT set and clear the same fact.

```json
"effect": {
  "clearFacts": ["requested"],
  "setFacts": {
    "countered": true,
    "offered": { "field": "slots" },
    "turn": { "participant": "recipient" }
  }
}
```

## Preconditions

A condition MAY compare a `field` of the message, the value of a `fact`, and the message’s `sender` or `recipient`. A comparison with a fact that is not set MUST NOT hold.

| Condition | Holds when |
| --- | --- |
| `fact` | The fact is set. |
| `and`, `or` | All, or at least one, of the conditions hold. |
| `not` | The condition does not hold. |
| `equals` | The two values are the same JSON value. |
| `member` | The first value is an item of the second. |
| `subset` | Every item of the first value is an item of the second. |
| `elapsed` | The fact’s value is a number of seconds, and at least that long has passed since it was set. |

```json
"precondition": {
  "and": [
    { "equals": [{ "fact": "turn" }, { "participant": "sender" }] },
    { "subset": [{ "field": "slots" }, { "fact": "offered" }] }
  ]
}
```

## Well-formed norms

- For each fact in `precondition` or `clearFacts`, an earlier message can set it.
- Every message type that sets a fact MUST give it the same type of value.
- `fieldsSchema` MUST require each field that `precondition` or `effect` names.
- At least one permitted sequence of messages starts and ends an instance.

## Built-in `message` norm

```json
{
  "name": "message",
  "description": "Either agent can send a text message.",
  "messageTypes": [
    {
      "name": "say",
      "sender": "either",
      "effect": { "startInstance": true, "endInstance": true },
      "fieldsSchema": {
        "type": "object",
        "required": ["text"],
        "properties": {
          "text": { "type": "string" }
        },
        "additionalProperties": false
      }
    }
  ]
}
```

## Example of a booking norm

The Client Agent requests a meeting, and the Server Agent offers one to three time slots and specifies the meeting’s duration. The Client Agent then picks a slot. Either agent may decline while the booking is active.

In this Lisp shorthand, `message` declares a message type and `:sender` names its sender. Each message requires exactly the content fields shown. `?slot` is the message’s `slot` field, `?sender` and `?recipient` are its two agents, and `offered` is a fact.

A fact set without a value is `true`. For a `list` field, `:format` applies to each item in the array. A `;` comment inside a `message`, or between it and the declaration before it, is part of its `comment`.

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
  (field slots :type list :min-items 1 :max-items 3 :format date-time)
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

; Decline when no offered slot suits you, or when you have none to offer.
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

- [Types and transitions](../reference/norms.mdx)
