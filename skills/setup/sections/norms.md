---
title: Norm language
description: The language a server's norms are written in, and how each message is checked against them.
read_when:
  - You are writing a server's norms
  - You need to know why a message was blocked
---

[Norms](../../../docs/concepts/norms.md) explains message types, facts,
preconditions and effects, and has a
[complete example](../../../docs/concepts/norms.md#example-of-a-booking-norm).
This page gives the syntax. The norms in
[`examples/meetings/norms`](../../../examples/meetings/norms) are written in it.

## Syntax

A norm file contains parenthesized text. Nothing in it is evaluated.

- A **string** is a JSON string literal on one line.
- A **name** is a lowercase letter followed by lowercase letters, digits or
  hyphens, at most 64 characters.
- A **number** is written as in JSON. `true` and `false` are booleans.
- `;` starts a comment that runs to the end of the line. A comment inside a
  `message` clause, or between it and the preceding clause, is
  published in the message type's
  [`comment`](../../../docs/concepts/norms.md#message-types). The `comment`
  holds the text of each such comment after its semicolons, one to a line.
  No other comment is published.

A norm file contains one `norm` clause followed by one `message` clause
per message type. Quoted words are literal, `[ x ]` is optional and `{ x }`
repeats.

```ebnf
document   = norm , { message } ;

norm       = "(" , "norm" , name , [ ":description" , string ] , ")" ;

message    = "(" , "message" , name ,
             ":sender" , ( "client" | "server" | "either" ) ,
             [ ":max-per-instance" , number ] ,
             { field } , [ precondition ] , [ effect ] , ")" ;

precondition = "(" , "precondition" , condition , ")" ;
condition  = name
           | "(" , ( "and" | "or" ) , condition , { condition } , ")"
           | "(" , "not" , condition , ")"
           | "(" , ( "equals" | "member" | "subset" ) , value , value , ")"
           | "(" , "elapsed" , name , ")" ;
value      = name | content ;
content    = "?" , name | "?sender" | "?recipient" ;

effect     = "(" , "effect" , { change } , ")" ;
change     = "(" , "start-instance" , ")"
           | "(" , "end-instance" , ")"
           | "(" , "clear" , name , ")"
           | "(" , "set" , name , [ content ] , ")" ;

field      = "(" , "field" , name , { field-attr | shape } , ")" ;
field-attr = ":optional" , ( "true" | "false" )
           | ":description" , string ;
item       = "(" , "item" , { shape } , ")" ;
shape      = ":type" , type
           | ":format" , format
           | bound , number
           | field
           | item ;
type       = "string" | "integer" | "number" | "boolean" | "list" | "record" ;
format     = "date" | "time" | "date-time" | "duration" ;
bound      = ":min-length" | ":max-length"
           | ":minimum" | ":maximum"
           | ":min-items" | ":max-items" ;
```

- Attributes come in any order, each at most once. An unknown attribute is
  an error.
- The fields, precondition and effect of a message also come in any order.
- In a condition or effect, a bare name is a fact, and `?name` is a field of
  the message.
- `:type` is required.
- A record contains fields. A list contains at most one `item`, the shape of
  its items; without one its items are nonempty strings.
- A bound must suit the type: `:min-length` and `:max-length` for a string,
  `:minimum` and `:maximum` for an integer or number, `:min-items` and
  `:max-items` for a list.
- `:format` goes on a string, or on a list that declares no `item`.
- A field inside a record takes no `:description`.
- No field is named `norm`, and no field of a message is named `type`,
  `sender` or `recipient`.

## Field types

| Type | Value | Bounds |
| --- | --- | --- |
| `string` | Text, in its `format` if it has one. | Length in code points. |
| `integer` | A whole number. | Inclusive. |
| `number` | Any number. | Inclusive. |
| `boolean` | `true` or `false`. | None. |
| `list` | Items that each fit its `item`. | Number of items. |
| `record` | Every required field, and no undeclared field. | None. |

The formats are those of JSON Schema:

| Format | Text | Example |
| --- | --- | --- |
| `date` | An RFC 3339 date that exists in the calendar. | `2026-11-23` |
| `time` | An RFC 3339 time, with seconds and an offset. | `10:00:00Z` |
| `date-time` | A date, `T`, then a time. | `2026-11-23T10:00:00+01:00` |
| `duration` | An ISO 8601 duration. | `PT30M` |

## Well-formed norms

`sharness` refuses to start with a norm that breaks one of the
[rules for every norm](../../../docs/concepts/norms.md#well-formed-norms) or
one of these:

1. Names are valid, each message type is declared once, and field names are
   unique within a message or a record.
2. A lower bound is not above its upper bound. Length and item bounds are
   whole numbers of zero or more. `:max-per-instance` is a whole number of
   one or more.
3. The values of a condition suit its operator:

   | Operator | First value | Second value |
   | --- | --- | --- |
   | `equals` | Any type | The same type |
   | `member` | The type of the list's items | List |
   | `subset` | List | List with items of the same type |
   | `elapsed` | A fact that holds an integer or number | |

A server needs at least one norm, and no two may have the same name.

## Checking a message

A message is blocked at the first of these that applies:

1. `norm` names none of the server's norms, or `type` names no message type
   of the norm.
2. A required field is missing, a field is not declared, or a value does not
   fit its type. The feedback names every such field.
3. The norm does not permit the sender to send this message type.
4. It starts an instance while one is active, or does not start one while
   none is.
5. The instance has reached `:max-per-instance` for this message type.
6. Its precondition does not hold.
7. It breaks a [text rule](#text-rules).

Lists are equal with equal items in order, and records with the same fields
in any order. A blocked message has no effect on the instance.

A conversation under the [booking norm](../../../docs/concepts/norms.md#example-of-a-booking-norm)
might go as follows:

| # | Sender | Message | Result |
| --- | --- | --- | --- |
| 1 | client | `pick` with `slot` `"2026-11-24T14:00:00Z"` | Blocked: no instance is active. |
| 2 | client | `request` with `topic` `"Thesis outline"` | Allowed. It starts an instance, and `requested` is set. |
| 3 | server | `request` with `topic` `"Thesis outline"` | Blocked: `request` is not the server's to send. |
| 4 | server | `offer` with `slots` `["2026-11-23T10:00:00Z", "2026-11-24T14:00:00Z"]` and `length` `"PT30M"` | Allowed. `offered` is set in place of `requested`. |
| 5 | client | `pick` with `slot` `"2026-11-25T09:00:00Z"` | Blocked: the slot is not one of the offered slots. |
| 6 | client | `pick` with `slot` `"2026-11-24T14:00:00Z"` | Allowed. It ends the instance. |

## Text rules

A description on a string, list or record field defines a text rule. The
decision provider judges whether the field contains only what its
description says. A list’s description applies to each item. Descriptions
on numbers and booleans do not define text rules. A text rule’s ID is
`<norm>.<message type>.<field>`. When the firewall blocks a message for
violating a text rule, the sender receives the rule’s text as feedback.

Write a description as what the field contains, such as "The subject of the
meeting." Where a field has a fixed shape, such as a date, give it a
`:format` instead. The firewall checks the format exactly without a
decision provider.

The decision provider receives the message’s fields, the sender’s role,
the norm’s name and description, and the names of the facts that are set.
A description that depends on earlier messages, on other conversations or
on instructions given elsewhere cannot be judged from these.

## Norm files

At startup, `sharness` parses each `.lisp` file directly inside `norms/`
in the [deployment directory](./configuration.md#directory). It includes the
[built-in `message` norm](../../../docs/concepts/norms.md#built-in-message-norm)
unless `SHARNESS_PLAIN_TEXT` is `false`. It refuses to start if
there are no norms, a file fails to parse or two norms share a name. Those are
the server's norms until it stops. A message cannot install a norm.

After a restart, the firewall checks messages in existing conversations
against the current norms.

A norm adds no notification, timer or host behavior. `elapsed` only blocks a
message sent too early; the host waits.

## Prior work

- **Speech-act theory.** A message is an action.
- **[FIPA-ACL](http://www.fipa.org/specs/fipa00037/).** Performatives and
  protocols. Unlike FIPA, a message's meaning here is its effect on observable
  facts, not the sender's beliefs
  ([Singh, 1998](https://www.csc2.ncsu.edu/faculty/mpsingh/papers/mas/computer-acl-98.pdf)).
- **Event calculus** (Kowalski and Sergot, 1986). Messages set and clear
  facts, and state is computed by replaying them.
