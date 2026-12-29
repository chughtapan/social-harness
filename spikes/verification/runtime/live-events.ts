/** @file Records live PAP exchanges for the operator’s conversation timeline. */
import { Clock, Effect, Layer, ManagedRuntime, Schema } from "effect";
import {
  Conversations,
  conversationEventSchemas,
  conversationsLayer,
} from "../../../dist/conversations/index.js";
import { BaseEvent } from "../../../dist/events.js";
import {
  firewallConfig,
  firewallEventSchemas,
  firewallLayer,
} from "../../../dist/firewall/index.js";
import { AgentCard, ClientId, UserId } from "../../../dist/identity.js";
import { ConversationId, Message, newMsgId } from "../../../dist/messages.js";
import { monitoringEventSchemas } from "../../../dist/monitoring/index.js";
import { say, serverNorms } from "../../../dist/norms/index.js";
import {
  databaseLayer,
  EventStore,
  eventStoreLayer,
} from "../../../dist/storage.js";

// A Direct Conversation may start with the service and has no client-agent author.
const PapDirectMessageEvent = Schema.Struct({
  ...BaseEvent.fields,
  type: Schema.Literal("pap.direct-message"),
  directConversationId: ConversationId,
  message: Schema.Struct({
    sender: Schema.Literal("human", "service"),
    fields: Schema.Struct({ text: Schema.String }),
  }),
});

declare module "../../../dist/events.js" {
  interface EventTypes {
    "pap.direct-message": typeof PapDirectMessageEvent.Type;
  }
}

const liveLayer = Effect.gen(function* () {
  const norms = yield* serverNorms(new Map());
  const config = yield* firewallConfig(new Map(), new Set());
  const store = eventStoreLayer({
    ...conversationEventSchemas,
    ...firewallEventSchemas,
    ...monitoringEventSchemas,
    "pap.direct-message": Schema.typeSchema(PapDirectMessageEvent),
  });
  return conversationsLayer(norms).pipe(
    Layer.provide(firewallLayer(norms, config)),
    Layer.provideMerge(store),
    Layer.provide(databaseLayer),
  );
});

function visibleText(text: string) {
  return text
    .replace(/https?:\/\/\S+/gi, "[link]")
    .replace(
      /\b(?:sk-(?:ant-)?[\w-]{16,}|Bearer\s+\S+|eyJ[\w-]+\.[\w-]+\.[\w-]+)/gi,
      "[credential]",
    );
}

export async function openLiveEvents(clientId: string) {
  const client = ClientId.make(clientId);
  const runtime = ManagedRuntime.make(await Effect.runPromise(liveLayer));
  // Initialize the dashboard's event table before the first customer message.
  await runtime.runPromise(EventStore);

  const record = Effect.fn("recordLiveTurn")(function* (
    conversationId: string,
    userId: string,
    speaker: "agent" | "human" | "service",
    text: string,
    parentId?: string,
  ) {
    const id = ConversationId.make(conversationId);
    const body = visibleText(text);
    if (parentId !== undefined) {
      if (speaker === "agent")
        return yield* Effect.fail("Unexpected agent in direct conversation.");
      const store = yield* EventStore;
      const timestamp = yield* Clock.currentTimeMillis;
      const event = PapDirectMessageEvent.make({
        type: "pap.direct-message",
        conversationId: ConversationId.make(parentId),
        directConversationId: id,
        timestamp,
        message: { sender: speaker, fields: { text: body } },
      });
      yield* store.append([event]);
      return;
    }
    if (speaker === "human")
      return yield* Effect.fail("Missing direct conversation parent.");
    const sender =
      speaker === "service"
        ? "server"
        : AgentCard.make({
            clientId: client,
            userId: UserId.make(userId),
          });
    const conversations = yield* Conversations;
    const message = Message.make({
      id: yield* newMsgId,
      sender,
      fields: say(body),
    });
    const result = yield* conversations.send(id, message);
    if (result.type === "blocked")
      return yield* Effect.fail("Harness could not record the live turn.");
  });

  return {
    record: (...args: Parameters<typeof record>) =>
      runtime.runPromise(record(...args)),
    close: () => runtime.dispose(),
  };
}
