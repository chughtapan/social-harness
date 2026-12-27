---
name: code-style
description: Write and review TypeScript and Effect code in this repository so that it reads from top to bottom as plain statements. Use when writing, simplifying or reviewing code.
---

# Code style

A function body reads from top to bottom as plain statements, the way good
Python reads, and keeps every compile-time check.
[`src/conversations.ts`](../../../src/conversations.ts) is the reference.

## One step per line

Give each intermediate value a local whose name says what it is.

```ts
const urlHost = host === "::1" ? "[::1]" : host;
const resource = new URL(`http://${urlHost}:${port}/mcp`);
const loadedAt = yield* Clock.currentTimeMillis;
const expiresAt = Math.floor(loadedAt / 1000) + LOCAL_TOKEN_LIFETIME_SECONDS;
```

## Sequence with `yield*`

Steps that run one after another are `yield*` statements in `Effect.gen` or
`Effect.fn`. A combinator states a policy on one effect: `retry`, `timeout`,
`catchTag`, `orDie`, `withSpan`. `Effect.map` changes a value.

```ts
const closedAt = yield* Clock.currentTimeMillis;
const closedEvent = ConversationClosedEvent.make({
  type: "conversation.closed",
  conversationId,
  timestamp: closedAt,
  client,
});
yield* context.store.append([closedEvent]);
```

## Leave early

Handle the case that ends the work first, with `return` or `continue`, and
write the main path at the function's own indentation.

```ts
for (const event of page.entries) {
  if (event.type !== "conversation.message-delivered") {
    continue;
  }
  const parsed = Either.getOrUndefined(parseMessage(norms, event));
  if (parsed === undefined) {
    continue;
  }
  const { name } = parsed.header.norm;
  const updated = updateInstance(parsed, activeInstances.get(name));
}
```

## Name each type once

Declare a type where its values are made, give it a name, and use the name
everywhere else: in parameters, returns and other types.

## Functions take what they need

A function lives at module level and receives what it uses as arguments. A
traced function is an `Effect.fn("name")` constant. State that several
functions share travels in one named context value, passed first.

A service is not an argument. A function reads it from the Effect context,
except inside another service, whose operations require no service.

```ts
const store = yield* EventStore;
const historyEnd = BigInt(yield* retried(store.lastCursor));
```

## Telemetry

A span times an operation: make its function an `Effect.fn("name")` constant.
Add a metric only for what no span measures.

```ts
const monitoringDelay = Metric.histogram(
  "sharness.monitoring.delay",
  MetricBoundaries.exponential({ start: 0.001, factor: 2, count: 16 }),
  "Time from an event's timestamp until monitoring has observed it",
).pipe(Metric.tagged("unit", "s"));
```

- Declare a metric beside the code that records it.
- Name it `sharness.<component>.<what>`, and follow
  [OpenTelemetry's naming](https://opentelemetry.io/docs/specs/semconv/general/naming/)
  for the rest: the name holds no unit.
- Record base units, seconds and bytes, and state the unit in the `unit` tag.
- Give a tag only a few fixed values, never an identifier.

## Events

The component that appends an event names it.

```ts
const FirewallBlockedEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("firewall.blocked"),
  msgId: MsgId,
  client: AgentCard,
  feedback: Schema.Array(Schema.String),
});
```

- Name the stored type `<component>.<what>`, in lower case with hyphens.
- Name the schema `<Component><What>Event`, and build an event with its `make`.
- Add its type to `EventTypes` and its `Schema.typeSchema` to
  `<component>EventSchemas`, so that others read the event but cannot build it.
- Give the schema's type `@category <Component> events`, so that the Events
  reference page lists it.

## Names stand alone

A name says what the thing is to a reader who has not seen the rest of the
file: `messageEvent`, `subjectByToken`, `loadConversation`.

## What stays as strong as it is

Schemas, branded types, closed unions, exhaustive checks, typed errors and
span names. Longer code is fine when it reads better.

## Checks

`pnpm lint` enforces the parts a tool can check: sequencing combinators,
nesting depth, callback depth, function length and complexity. A weekly
routine brings merged code to this style, so a contribution lands first and is
tidied afterwards.
