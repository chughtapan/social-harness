/** @file Runs the firewall rules and identifies the first rule that blocks a message. */

import { Clock, Context, Effect, Either, Layer, Schema } from "effect";
import type { DecisionConfig } from "../decision-provider.js";
import type { ConversationMessageReceivedEvent } from "../storage.js";
import { BaseEvent } from "../events.js";
import { AgentCard } from "../identity.js";
import { MsgId } from "../messages.js";
import {
  fieldViolations,
  type Instance,
  type Norm,
  type ParsedMessage,
  parseMessage,
  sequenceViolations,
} from "../norms/index.js";
import {
  ALLOWED,
  type FirewallContext,
  type FirewallRule,
  readRuleFiles,
  type RuleFiles,
  RuleName,
} from "./rules.js";
import { createTextFirewallRule, noProviderRule } from "./text.js";

/** Each rule checks one message against the conversation before the send. */
export type { FirewallRule } from "./rules.js";

const NORM_RULE = RuleName.make("norm");
const TEXT_RULE = RuleName.make("text");

const FirewallAllowedEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("firewall.allowed"),
  msgId: MsgId,
  /** The Client Agent of the conversation. */
  client: AgentCard,
});
/** @category Firewall events */
type FirewallAllowedEvent = typeof FirewallAllowedEvent.Type;

const FirewallBlockedEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("firewall.blocked"),
  msgId: MsgId,
  /** The Client Agent of the conversation. */
  client: AgentCard,
  feedback: Schema.Array(Schema.String),
  /**
   * The first blocking rule’s filename without `.json`, or `norm` or `text`
   * for a built-in rule.
   */
  rule: RuleName,
});
/** @category Firewall events */
type FirewallBlockedEvent = typeof FirewallBlockedEvent.Type;

declare module "../events.js" {
  interface EventTypes {
    readonly "firewall.allowed": FirewallAllowedEvent;
    readonly "firewall.blocked": FirewallBlockedEvent;
  }
}

/** The schemas of both outcomes of a completed check. */
export const firewallEventSchemas = {
  "firewall.allowed": Schema.typeSchema(FirewallAllowedEvent),
  "firewall.blocked": Schema.typeSchema(FirewallBlockedEvent),
};

/** @category Firewall rules */
type FirewallEvent = FirewallAllowedEvent | FirewallBlockedEvent;

/**
 * Checks each message that arrives.
 *
 * @category Firewall rules
 */
export interface Firewall {
  /** Returns the firewall event for the caller to save. Fails if the check cannot be completed. */
  readonly check: (
    messageEvent: ConversationMessageReceivedEvent,
    activeInstances: ReadonlyMap<string, Instance>,
  ) => Effect.Effect<FirewallEvent, unknown>;
}
/** The server's firewall. */
export const Firewall = Context.GenericTag<Firewall>("Firewall");

const normRule: FirewallRule = {
  check: (message, { instance }) => {
    const fields = fieldViolations(message);
    const feedback =
      fields.length > 0 ? fields : sequenceViolations(message, instance);
    return Effect.succeed(
      feedback.length === 0 ? ALLOWED : { type: "blocked", feedback },
    );
  },
};

interface FirewallConfig {
  readonly rules: RuleFiles;
  readonly textFirewallRule: Effect.Effect<FirewallRule>;
}

/** Validates rule files without opening subscriptions or contacting the provider. */
export const firewallConfig = Effect.fn("firewallConfig")(function* (
  ruleTexts: ReadonlyMap<string, string>,
  signatureNames: ReadonlySet<string>,
  decisions?: DecisionConfig,
): Effect.fn.Return<FirewallConfig, string> {
  const rules = yield* readRuleFiles(ruleTexts, signatureNames);
  if (decisions === undefined) {
    return { rules, textFirewallRule: Effect.succeed(noProviderRule) };
  }
  return { rules, textFirewallRule: createTextFirewallRule(decisions) };
});

/**
 * The firewall runs the deployment’s rules, then the norm rule and the text
 * rule. Creating the layer reads the stored events its rules need. The rules
 * read new events until the layer’s scope closes.
 */
export function firewallLayer(norms: readonly Norm[], config: FirewallConfig) {
  const creating = createFirewall(norms, config);
  return Layer.scoped(Firewall, Effect.orDie(creating));
}

const createFirewall = Effect.fn("createFirewall")(function* (
  norms: readonly Norm[],
  config: FirewallConfig,
) {
  const rules = new Map<RuleName, FirewallRule>();
  for (const [name, ruleType] of config.rules) {
    rules.set(name, yield* ruleType.createRule());
  }
  rules.set(NORM_RULE, normRule);
  rules.set(TEXT_RULE, yield* config.textFirewallRule);

  const check = Effect.fn("check")(function* (
    messageEvent: ConversationMessageReceivedEvent,
    activeInstances: ReadonlyMap<string, Instance>,
  ): Effect.fn.Return<FirewallEvent, unknown> {
    const { conversationId, client, message } = messageEvent;
    const block = yield* Either.match(parseMessage(norms, messageEvent), {
      onLeft: (feedback) =>
        Effect.succeed({ rule: NORM_RULE, feedback: [feedback] }),
      onRight: (parsed) =>
        firstBlock(rules, parsed, {
          client,
          instance: activeInstances.get(parsed.header.norm.name),
          activeInstances: [...activeInstances.values()],
        }),
    });
    const timestamp = yield* Clock.currentTimeMillis;
    const checked = { conversationId, msgId: message.id, client, timestamp };
    return block === undefined
      ? FirewallAllowedEvent.make({ ...checked, type: "firewall.allowed" })
      : FirewallBlockedEvent.make({
          ...checked,
          type: "firewall.blocked",
          ...block,
        });
  });
  return Firewall.of({ check });
});

function firstBlock(
  rules: ReadonlyMap<RuleName, FirewallRule>,
  message: ParsedMessage,
  context: FirewallContext,
) {
  return Effect.gen(function* () {
    for (const [name, rule] of rules) {
      const result = yield* rule.check(message, context);
      if (result.type === "blocked") {
        return { rule: name, feedback: result.feedback };
      }
    }
    return undefined;
  });
}
