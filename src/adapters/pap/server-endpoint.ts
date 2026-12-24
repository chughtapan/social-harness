/**
 * @file `POST /pap/messages`, for a server that already speaks PAP. The server
 * verifies the client's Session and submits the messages of both agents. A
 * request sent twice is checked and stored twice.
 */
import { Effect, Redacted, Schema } from "effect";
import express from "express";
import { timingSafeEqual } from "node:crypto";
import type { Conversations } from "../../conversations.js";
import {
  type AgentCard,
  AgentId,
  ClientId,
  ConversationId,
  MsgId,
  UserId,
} from "../../messages.js";
import { content, fieldsOf } from "./message.js";

const agentClaims = {
  iss: ClientId,
  sub: UserId,
  agent_id: AgentId,
} as const;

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

/** Builds the endpoint, which admits the server by its API key. */
export function serverEndpoint(
  sendWithId: Conversations["sendWithId"],
  apiKey: Redacted.Redacted,
) {
  const expected = Buffer.from(`Bearer ${Redacted.value(apiKey)}`);
  const app = express();
  const answer = Effect.fn("answerPapServer")(function* (
    input: typeof submission.Type,
  ) {
    const { sender, conversationId, message, id } = input;
    const author = sender === "server" ? sender : agentCard(sender);
    const fields = fieldsOf(message);
    if (fields === undefined) {
      return { status: 400, body: { type: "invalid_request" } };
    }
    const result = yield* sendWithId(conversationId, {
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

/** The Client Agent’s identity from its verified Session: `iss` is its Client ID, `sub` its User ID and `agent_id` its Agent ID. */
function agentCard(claims: Schema.Struct.Type<typeof agentClaims>): AgentCard {
  return { clientId: claims.iss, userId: claims.sub, agentId: claims.agent_id };
}
