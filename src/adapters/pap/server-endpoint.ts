/**
 * @file `POST /pap/messages`, for a server that already speaks PAP. The server
 * verifies the client's Session and submits the messages of both agents. A
 * request sent again gets the first result.
 */
import { Clock, Data, Effect, Redacted, Schema } from "effect";
import express from "express";
import { timingSafeEqual } from "node:crypto";
import type { Conversations, StoredResult } from "../../conversations.js";
import type { Store } from "../../database.js";
import { ConversationId, type Message, MsgId } from "../../messages.js";
import { agentCard, agentClaims, content, fieldsOf } from "./message.js";
import { hash } from "./requests.js";

const submission = Schema.Struct({
  conversationId: ConversationId,
  id: MsgId,
  sender: Schema.Union(Schema.Struct(agentClaims), Schema.Literal("server")),
  message: Schema.Struct({
    author: Schema.optional(Schema.Struct({ type: Schema.Literal("agent") })),
    ...content,
  }),
});
const decode = Schema.decodeUnknown(Schema.parseJson(submission));
const responseStatus = {
  allowed: 200,
  blocked: 200,
  unknown_conversation: 404,
  closed: 400,
  unavailable: 503,
};

/** The PAP server used one `id` for two different messages. */
class MessageIdReused extends Data.TaggedError("MessageIdReused")<{
  readonly id: MsgId;
}> {}

/** What the store keeps of a request: the digest of its message, and the result it got. */
const receiptOf = Schema.decodeUnknown(
  Schema.Struct({
    digest: Schema.String,
    result: Schema.Union(
      Schema.Struct({
        type: Schema.Literal("allowed"),
        conversationId: ConversationId,
      }),
      Schema.Struct({
        type: Schema.Literal("blocked"),
        conversationId: ConversationId,
        feedback: Schema.Array(Schema.String),
      }),
    ),
  }),
);

/** Builds the endpoint, which admits the server by its API key. */
export function serverEndpoint(
  conversations: Conversations,
  store: Store,
  apiKey: Redacted.Redacted,
) {
  const expected = Buffer.from(`Bearer ${Redacted.value(apiKey)}`);
  const app = express();
  const sendOnce = onceSender(conversations, store);
  const answer = Effect.fn("answerPapServer")(function* (
    input: typeof submission.Type,
  ) {
    const { sender, conversationId, message, id } = input;
    const author = sender === "server" ? sender : agentCard(sender);
    const fields = fieldsOf(message);
    if (fields === undefined) {
      return { status: 400, body: { type: "invalid_request" } };
    }
    const result = yield* sendOnce(conversationId, {
      id,
      sender: author,
      fields,
    });
    return { status: responseStatus[result.type], body: result };
  });
  app.use((request, response, next) => {
    const actual = Buffer.from(request.headers.authorization ?? "");
    if (
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    ) {
      response.status(401).json({ type: "unauthorized" });
      return;
    }
    next();
  });
  app.post(
    "/pap/messages",
    express.text({ type: "application/json" }),
    (request, response) =>
      Effect.runPromise(
        decode(request.body).pipe(
          Effect.matchEffect({
            onFailure: () =>
              Effect.succeed({
                status: 400,
                body: { type: "invalid_request" },
              }),
            onSuccess: answer,
          }),
          Effect.tapErrorTag("MessageIdReused", ({ id }) =>
            Effect.logError("A PAP server reused a message ID", id),
          ),
          Effect.catchAll(() =>
            Effect.succeed({ status: 503, body: { type: "unavailable" } }),
          ),
          Effect.tap(({ status, body }) =>
            Effect.sync(() => response.status(status).json(body)),
          ),
        ),
      ),
  );
  return app;
}

/**
 * Sends each message once. A message is the same if its conversation, sender
 * and `id` are. Its first result is stored with it, and a repeat gets that
 * result. A message with other fields under the same `id` fails.
 */
function onceSender(conversations: Conversations, store: Store) {
  return Effect.fn("sendPapMessageOnce")(function* (
    conversationId: ConversationId,
    message: Message,
  ) {
    const { sender, id, fields } = message;
    const author =
      sender === "server"
        ? [sender]
        : [sender.clientId, sender.userId, sender.agentId];
    const key =
      "pap.server:" + hash(JSON.stringify([conversationId, author, id]));
    const digest = hash(JSON.stringify(fields));
    const replay = Effect.gen(function* () {
      const row = yield* store.lookup(key);
      if (row === undefined) {
        return undefined;
      }
      const earlier = yield* receiptOf(row.payload);
      return earlier.digest === digest
        ? earlier.result
        : yield* new MessageIdReused({ id });
    });
    const existing = yield* replay;
    if (existing) {
      return existing;
    }
    const timestamp = yield* Clock.currentTimeMillis;
    const receipt = (result: StoredResult) => [
      {
        type: "pap.message",
        conversationId,
        timestamp,
        deduplicationKey: key,
        digest,
        result,
      },
    ];
    // If a simultaneous repeat committed first, the store's unique index on
    // `deduplicationKey` refuses this message, and the caller gets that result.
    return yield* conversations
      .sendWithId(conversationId, message, receipt)
      .pipe(
        Effect.catchAll((error) =>
          Effect.flatMap(replay, (original) =>
            original ? Effect.succeed(original) : Effect.fail(error),
          ),
        ),
      );
  });
}
