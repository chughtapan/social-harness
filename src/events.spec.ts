/** @file The registry rejects duplicate registrations and unknown event types. */
import { it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import { expect } from "vitest";
import { agent } from "../tests/support/host.js";
import { createEventRegistry } from "./events.js";
import { registerFirewallEvents } from "./firewall.js";
import { ConversationId, MsgId } from "./messages.js";

it.effect(
  "returns the schema registered for a type, and fails for a type registered twice or not at all",
  () =>
    Effect.gen(function* () {
      const registry = createEventRegistry();
      const missing = yield* Effect.exit(registry.lookup("firewall.allowed"));
      expect(Exit.isFailure(missing)).toBe(true);

      yield* registerFirewallEvents(registry);
      const isAllowed = Schema.is(yield* registry.lookup("firewall.allowed"));
      const allowed = {
        type: "firewall.allowed",
        conversationId: ConversationId.make("conversation"),
        timestamp: 0,
        msgId: MsgId.make("message"),
        client: agent("one"),
      };
      expect(isAllowed(allowed)).toBe(true);
      expect(isAllowed({ ...allowed, type: "firewall.blocked" })).toBe(false);

      const again = yield* Effect.exit(registerFirewallEvents(registry));
      expect(Exit.isFailure(again)).toBe(true);
    }),
);
