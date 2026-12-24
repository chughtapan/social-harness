/** @file A PAP server submits both directions after verifying the client's Session. */
import { Effect, Redacted, Schema } from "effect";
import express from "express";
import { timingSafeEqual } from "node:crypto";
import type { Conversations } from "../../server.js";
import {
  AgentId,
  ClientId,
  externalConversationId,
  externalMsgId,
  UserId,
} from "../../messages.js";

const session = Schema.Struct({
  iss: ClientId,
  sub: UserId,
  agent_id: AgentId,
});
const submission = Schema.Struct({
  conversationId: externalConversationId,
  id: externalMsgId,
  sender: Schema.Union(session, Schema.Literal("server")),
  message: Schema.Struct({
    author: Schema.optional(Schema.Struct({ type: Schema.Literal("agent") })),
    text: Schema.optional(Schema.String),
    data: Schema.optional(
      Schema.Record({ key: Schema.String, value: Schema.Unknown }),
    ),
  }).pipe(
    Schema.filter(
      ({ text, data }) => (text === undefined) !== (data === undefined),
    ),
  ),
});
const decode = Schema.decodeUnknown(Schema.parseJson(submission));
const responseStatus = {
  allowed: 200,
  blocked: 200,
  unknown_conversation: 404,
  closed: 400,
  unavailable: 503,
};

/** Builds the authenticated HTTP endpoint for an existing PAP server. */
export function papIntegration(
  send: Conversations["submit"],
  apiKey: Redacted.Redacted,
) {
  const expected = Buffer.from(`Bearer ${Redacted.value(apiKey)}`);
  const app = express();
  const submit = Effect.fn("submit")(function* (input: typeof submission.Type) {
    const { sender, conversationId, message, id } = input;
    const author =
      sender === "server"
        ? sender
        : {
            clientId: sender.iss,
            userId: sender.sub,
            agentId: sender.agent_id,
          };
    const fields = message.data ?? {
      norm: "message",
      type: "say",
      text: message.text,
    };
    const result = yield* send(conversationId, { id, sender: author, fields });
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
            onSuccess: submit,
          }),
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
