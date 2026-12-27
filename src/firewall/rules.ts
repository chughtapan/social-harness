/** @file Reads deployment rules and tracks the state each rule needs to check messages. */

import {
  Array as Arr,
  Duration,
  Effect,
  Order,
  Schedule,
  Schema,
  type Scope,
  Stream,
} from "effect";
import type { EventTypes } from "../events.js";
import { type AgentCard, clientKey } from "../identity.js";
import type { Instance, ParsedMessage } from "../norms/index.js";
import {
  type Cursor,
  type EventFilter,
  EventStore,
  type StoredEvent,
} from "../storage.js";

/** A rule file's name without `.json`, or `norm` or `text` for a built-in rule. */
export const RuleName = Schema.NonEmptyTrimmedString.pipe(
  Schema.brand("RuleName"),
);
export type RuleName = typeof RuleName.Type;

/**
 * The firewall runs its rules in order until one blocks.
 *
 * @category Firewall rules
 */
export interface FirewallRule {
  /** Fail the effect if the check cannot finish. The sender can retry. */
  check(
    message: ParsedMessage,
    ctx: FirewallCtx,
  ): Effect.Effect<FirewallResult, unknown>;
}

/**
 * Rules see the conversation’s active instances before this message takes effect.
 *
 * @category Firewall rules
 */
export interface FirewallCtx {
  readonly client: AgentCard;
  /** The active instance of the message’s norm, if there is one. */
  readonly instance?: Instance;
  /** Lists all active instances in the conversation, including `instance` when present. */
  readonly activeInstances: readonly Instance[];
}

/**
 * A completed check either permits delivery or explains what the sender can correct.
 *
 * @category Firewall rules
 */
export type FirewallResult = FirewallAllowedResult | FirewallBlockedResult;

/** @category Firewall rules */
interface FirewallAllowedResult {
  readonly type: "allowed";
}

/** @category Firewall rules */
interface FirewallBlockedResult {
  readonly type: "blocked";
  readonly feedback: readonly string[];
}

/** The next rule can still block the message. */
export const ALLOWED: FirewallResult = { type: "allowed" };

const TOO_MANY_MESSAGES: FirewallResult = {
  type: "blocked",
  feedback: ["You have sent too many messages. Wait before you send another."],
};

const NOT_ACCEPTED_NOW: FirewallResult = {
  type: "blocked",
  feedback: [
    "The server does not accept this message from you now. Try again later.",
  ],
};

const RULE_FILE_NAME = /^\d+-[a-z0-9-]+$/u;

const PAUSE = "1 second";

/** A rule file’s `type` names a rule type, and its other fields configure the rule. */
interface FirewallRuleType {
  /** The rule may read the event store until the scope closes. */
  createRule(): Effect.Effect<FirewallRule, unknown, EventStore | Scope.Scope>;
}

/** The deployment's rules in priority order. */
export interface RuleFiles {
  readonly rules: ReadonlyMap<RuleName, FirewallRuleType>;
  /** Several rules can share one signature's activity events. */
  readonly alertSignatures: ReadonlySet<string>;
}

/**
 * Allows up to `limit` messages per Client Agent in any `windowMinutes`
 * across all conversations. A message counts even if a later rule blocks it.
 *
 * @category Rule types
 */
class ClientMessageLimit
  extends Schema.Class<ClientMessageLimit>("ClientMessageLimit")({
    type: Schema.Literal("client-message-limit"),
    limit: Schema.Int.pipe(Schema.positive()),
    windowMinutes: Schema.Positive,
  })
  implements FirewallRuleType
{
  createRule() {
    const window = Duration.toMillis(Duration.minutes(this.windowMinutes));
    const allowedAt = new Map<string, readonly number[]>();
    const rule: FirewallRule = {
      check: (message, context) =>
        Effect.sync(() => {
          if (message.header.sender === "server") {
            return ALLOWED;
          }
          const now = message.timestamp;
          const client = clientKey(context.client);
          const times = allowedAt.get(client) ?? [];
          const recent = times.filter((time) => now - time < window);
          if (recent.length >= this.limit) {
            return TOO_MANY_MESSAGES;
          }
          allowedAt.set(client, [...recent, now]);
          return ALLOWED;
        }),
    };
    return Effect.succeed(rule);
  }
}

const ALERT_EVENTS = {
  "monitoring.alert": {},
  "monitoring.signature-activity": {},
};

/**
 * An alert rule blocks matching messages from Client Agents for `blockHours`.
 * Further activity in the same group renews the block.
 *
 * @category Rule types
 */
class AlertRule extends Schema.Class<AlertRule>("AlertRule")({
  /** The signature file's name without `.json`. */
  signature: Schema.NonEmptyTrimmedString,
  blockHours: Schema.Positive,
}) {
  /** A message at the end of the interval can pass. */
  blocks(message: ParsedMessage, blockStart?: number) {
    const blockFor = Duration.toMillis(Duration.hours(this.blockHours));
    return (
      message.header.sender === "client" &&
      blockStart !== undefined &&
      message.timestamp - blockStart < blockFor
    );
  }
}

/**
 * Blocks a Client Agent after an alert that names it.
 *
 * @category Rule types
 */
class ClientAlert
  extends AlertRule.extend<ClientAlert>("ClientAlert")({
    type: Schema.Literal("client-alert"),
  })
  implements FirewallRuleType
{
  createRule() {
    const blockStarts = new Map<string, number>();
    const rule: FirewallRule = {
      check: (message, { client }) =>
        Effect.sync(() => {
          const blockStart = blockStarts.get(clientKey(client));
          return this.blocks(message, blockStart) ? NOT_ACCEPTED_NOW : ALLOWED;
        }),
    };
    const record = (event: StoredEvent<keyof typeof ALERT_EVENTS>) => {
      if (event.signature === this.signature && event.client !== undefined) {
        blockStarts.set(clientKey(event.client), event.timestamp);
      }
    };
    return Effect.gen(function* () {
      yield* subscribe(ALERT_EVENTS, record);
      return rule;
    });
  }
}

/**
 * An alert for a message type alone blocks that type for Client Agents
 * who started their first conversation less than `newClientHours` ago.
 *
 * @category Rule types
 */
class MessageTypeAlert
  extends AlertRule.extend<MessageTypeAlert>("MessageTypeAlert")({
    type: Schema.Literal("message-type-alert"),
    newClientHours: Schema.Positive,
  })
  implements FirewallRuleType
{
  createRule() {
    const newFor = Duration.toMillis(Duration.hours(this.newClientHours));
    const blockStarts = new Map<string, number>();
    const startedAt = new Map<string, number>();
    const rule: FirewallRule = {
      check: (message, { client }) =>
        Effect.sync(() => {
          const { norm, messageType } = message.header;
          const blockStart = blockStarts.get(
            `${norm.name}.${messageType.name}`,
          );
          const now = message.timestamp;
          const firstAt = startedAt.get(clientKey(client)) ?? now;
          const isNew = now - firstAt < newFor;
          return isNew && this.blocks(message, blockStart)
            ? NOT_ACCEPTED_NOW
            : ALLOWED;
        }),
    };
    const events = { ...ALERT_EVENTS, "conversation.started": {} };
    const record = (event: StoredEvent<keyof typeof events>) => {
      if (event.type === "conversation.started") {
        const client = clientKey(event.client);
        startedAt.set(client, startedAt.get(client) ?? event.timestamp);
        return;
      }
      const { signature, client, messageType } = event;
      const isAbout = client === undefined && messageType !== undefined;
      if (signature === this.signature && isAbout) {
        const type = `${messageType.norm}.${messageType.type}`;
        blockStarts.set(type, event.timestamp);
      }
    };
    return Effect.gen(function* () {
      yield* subscribe(events, record);
      return rule;
    });
  }
}

const RULE_TYPES = [ClientMessageLimit, ClientAlert, MessageTypeAlert] as const;

const decodeRule = Schema.decodeUnknown(
  Schema.parseJson(Schema.Union(...RULE_TYPES)),
  { onExcessProperty: "error" },
);

const byPriority = Order.mapInput(
  Order.number,
  ([name]: readonly [RuleName, unknown]) =>
    Number(name.slice(0, name.indexOf("-"))),
);

/**
 * Reads rule files by rule name. Rejects a file name without a priority, an
 * invalid rule and an alert rule whose signature the deployment lacks.
 */
export const readRuleFiles = Effect.fnUntraced(function* (
  ruleTexts: ReadonlyMap<string, string>,
  signatureNames: ReadonlySet<string>,
) {
  const rules: [RuleName, FirewallRuleType][] = [];
  const alertSignatures = new Set<string>();
  for (const [name, text] of ruleTexts) {
    if (!RULE_FILE_NAME.test(name)) {
      return yield* Effect.fail(
        `The rule file ${name}.json is not named <priority>-<name>.json, such as 10-burst.json. Rename it.`,
      );
    }
    const type = yield* Effect.mapError(
      decodeRule(text),
      ({ message }) => `The rule ${name} is invalid: ${message}`,
    );
    rules.push([RuleName.make(name), type]);
    if (!(type instanceof AlertRule)) {
      continue;
    }
    if (!signatureNames.has(type.signature)) {
      return yield* Effect.fail(
        `The rule ${name} names the signature ${type.signature}, which the server does not have. Add the signature or correct the rule.`,
      );
    }
    alertSignatures.add(type.signature);
  }
  const files: RuleFiles = {
    rules: new Map(Arr.sort(rules, byPriority)),
    alertSignatures,
  };
  return files;
});

/**
 * Passes every stored match to `record` before returning, then each new one
 * until the scope closes.
 */
const subscribe = Effect.fn("subscribe")(function* <T extends keyof EventTypes>(
  filter: EventFilter<T>,
  record: (event: StoredEvent<T>) => void,
) {
  const store = yield* EventStore;
  let cursor: Cursor | undefined;
  for (let hasMore = true; hasMore; ) {
    const page = yield* store.readPage({ filter, cursor });
    page.entries.forEach(record);
    ({ cursor, hasMore } = page);
  }
  // A subscription that failed starts again after the last event recorded.
  const later = Stream.suspend(() => store.subscribe({ filter, cursor }));
  const recording = Stream.runForEach(later, (event) =>
    Effect.sync(() => {
      cursor = event.cursor;
      record(event);
    }),
  );
  const logged = Effect.tapError(recording, (error) =>
    Effect.logWarning("A firewall rule could not read the event store", error),
  );
  yield* Effect.forkScoped(Effect.retry(logged, Schedule.spaced(PAUSE)));
});
