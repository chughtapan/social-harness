/** @file Runs verification in an isolated Social Harness with its own event store. */
import { BaseEvent } from "../../../dist/events.js";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import { readFileSync } from "node:fs";
import {
  Conversations,
  conversationEventSchemas,
  conversationsLayer,
} from "../../../dist/conversations/index.js";
import { decisionConfig } from "../../../dist/decision-provider.js";
import {
  firewallConfig,
  firewallEventSchemas,
  firewallLayer,
} from "../../../dist/firewall/index.js";
import {
  AgentCard,
  AgentId,
  ClientId,
  UserId,
} from "../../../dist/identity.js";
import { ConversationId, Message, newMsgId } from "../../../dist/messages.js";
import { monitoringEventSchemas } from "../../../dist/monitoring/index.js";
import { say, serverNorms } from "../../../dist/norms/index.js";
import {
  databaseLayer,
  EventStore,
  eventStoreLayer,
} from "../../../dist/storage.js";
const norm = "declare-intent";
const source = readFileSync(
  new URL("./declare-intent.lisp", import.meta.url),
  "utf8",
);

const fields = {
  ...BaseEvent.fields,
  client: AgentCard,
  challengeId: Schema.String,
  kind: Schema.Literal("agent", "human"),
  outcome: Schema.String,
  reason: Schema.String,
};
const issued = Schema.Struct({
  ...fields,
  type: Schema.Literal("challenge.issued"),
});
const succeeded = Schema.Struct({
  ...fields,
  type: Schema.Literal("challenge.succeeded"),
});
const failed = Schema.Struct({
  ...fields,
  type: Schema.Literal("challenge.failed"),
});
declare module "../../../dist/events.js" {
  interface EventTypes {
    "challenge.issued": typeof issued.Type;
    "challenge.succeeded": typeof succeeded.Type;
    "challenge.failed": typeof failed.Type;
  }
}
type ChallengeEvent =
  | typeof issued.Type
  | typeof succeeded.Type
  | typeof failed.Type;

const build = Effect.gen(function* () {
  const norms = yield* serverNorms(new Map([[norm, source]]));
  const decisions = yield* decisionConfig;
  if (!decisions) return yield* Effect.fail("Configure Jev for verification.");
  const config = yield* firewallConfig(new Map(), new Set(), decisions);
  const store = eventStoreLayer({
    ...conversationEventSchemas,
    ...firewallEventSchemas,
    ...monitoringEventSchemas,
    "challenge.issued": Schema.typeSchema(issued),
    "challenge.succeeded": Schema.typeSchema(succeeded),
    "challenge.failed": Schema.typeSchema(failed),
  });
  const layer = conversationsLayer(norms).pipe(
    Layer.provide(firewallLayer(norms, config)),
    Layer.provideMerge(store),
    Layer.provide(databaseLayer),
  );
  return { decisions, layer };
});

export type Harness = Awaited<ReturnType<typeof openHarness>>;
export type RecordVisit = ReturnType<Harness["conversation"]>;
export async function openHarness() {
  const { decisions, layer } = await Effect.runPromise(build);
  const runtime = ManagedRuntime.make(layer);
  const conversations = await runtime.runPromise(Conversations);
  const store = await runtime.runPromise(EventStore);
  return {
    decisions,
    conversation(
      id: string,
      person: { clientId: string; userId: string },
      agentId: string,
      requestId: string,
    ) {
      // A visitor can abandon the norm and retry in the same PAP chat.
      // Give each request a separate verification conversation in the store.
      const conversationId = ConversationId.make(id + "/" + requestId);
      const client = AgentCard.make({
        clientId: ClientId.make(person.clientId),
        userId: UserId.make(person.userId),
        agentId: AgentId.make(agentId),
      });
      return {
        async turn(side: "assistant" | "service", type: string, text: string) {
          const sender = side === "assistant" ? client : "server";
          const fields = type === "say" ? say(text) : { norm, type, text };
          const id = await Effect.runPromise(newMsgId);
          const result = await Effect.runPromise(
            conversations.send(
              conversationId,
              Message.make({ id, sender, fields }),
            ),
          );
          if (result.type === "blocked")
            throw new Error(
              "Verification conversation blocked. " + result.feedback.join(" "),
            );
        },
        async record(
          challengeId: string,
          kind: "agent" | "human",
          outcome: string,
          reason: string,
        ) {
          const type =
            outcome === "pending"
              ? "challenge.issued"
              : outcome === "passed" || outcome === "denied"
                ? "challenge.succeeded"
                : "challenge.failed";
          const event: ChallengeEvent = {
            type,
            conversationId,
            client,
            challengeId,
            kind,
            outcome,
            reason,
            timestamp: Date.now(),
          };
          await Effect.runPromise(store.append([event]));
          if (outcome === "abandoned" || outcome === "expired")
            await Effect.runPromise(
              conversations.close(conversationId, "server"),
            );
        },
      };
    },
    dispose: () => runtime.dispose(),
  };
}
