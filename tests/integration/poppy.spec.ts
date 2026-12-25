/** @file A `sharnessd` process serves the Poppy endpoint on its listener, next to MCP. */

import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
} from "@effect/platform";
import { Effect, Schedule, Schema } from "effect";
import { expect, it } from "vitest";
import { say, send } from "../support/host.js";
import {
  COMPANY,
  conversationIdOf,
  JsonBody,
} from "../support/in-process-poppy.js";
import { poppyAgent } from "../support/poppy-agent.js";
import {
  papServer,
  processTrace,
  received,
  SERVER_AGENT_OWNER,
  sharedServer,
} from "./server-fixture.js";

/** Each trace starts one server. */
const PROCESS_TEST_TIMEOUT_MS = 120_000;

/** Sends a request as a personal agent built it over HTTP, and reads the status and JSON body of the response. */
const fetched = (request: Request) =>
  Effect.gen(function* () {
    const body = yield* Effect.tryPromise(() => request.text());
    const sent = (
      request.method === "GET"
        ? HttpClientRequest.get(request.url)
        : HttpClientRequest.post(request.url).pipe(
            HttpClientRequest.bodyText(body, "application/json"),
          )
    ).pipe(HttpClientRequest.setHeaders(Object.fromEntries(request.headers)));
    const response = yield* HttpClient.execute(sent);
    return {
      status: response.status,
      body: yield* Schema.decodeUnknown(JsonBody)(yield* response.text),
    };
  }).pipe(Effect.provide(FetchHttpClient.layer));

it(
  "serves personal agents over HTTP: the norms skill, their messages and the server agent's replies",
  processTrace(
    Effect.gen(function* () {
      const agent = yield* poppyAgent({ audience: COMPANY });
      const sharnessd = yield* sharedServer(agent.file);
      const local = `http://${sharnessd.host}/poppy`;
      const url = `https://${sharnessd.host}/poppy`;
      yield* sharnessd.configure({
        poppy: { url, identifier: COMPANY, allowLoopbackAgents: true },
      });
      yield* sharnessd.start();
      const server = yield* sharnessd.signInAs(SERVER_AGENT_OWNER);
      const call = (method: string, path: string, body?: object) =>
        Effect.gen(function* () {
          const request = yield* agent.request(method, `${url}${path}`, {
            userId: "user-one",
            body,
          });
          return yield* fetched(new Request(`${local}${path}`, request));
        });

      const started = yield* call("POST", "/conversations", {
        id: "opening",
        message: { author: { type: "agent" }, text: "Hello" },
      });
      expect(started.status).toBe(201);
      const conversationId = conversationIdOf(started.body);
      const [opening] = yield* received(server, 1);
      expect(opening).toMatchObject({
        conversationId,
        message: { fields: say("Hello") },
      });

      yield* send(server, {
        conversationId,
        message: say("Hi"),
      });
      const read = yield* call(
        "GET",
        `/conversations/${conversationId}/events`,
      );
      expect(read.body).toMatchObject({
        conversation_id: conversationId,
        working: false,
        closed: false,
      });
      expect(read.body.events).toMatchObject([
        { message: { role: "user", id: "opening" } },
        { message: { role: "company", text: "Hi" } },
      ]);

      const { body: tasks } = yield* fetched(new Request(`${local}/tasks`));
      const skillUrl = `${url}/skills/norms/SKILL.md`;
      expect(JSON.stringify(tasks)).toContain(skillUrl);
      const readSkill = Effect.gen(function* () {
        const response = yield* HttpClient.get(
          `${local}/skills/norms/SKILL.md`,
        );
        return yield* response.text;
      });
      const skill = yield* Effect.provide(readSkill, FetchHttpClient.layer);
      expect(skill).toContain("(norm message");
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "accepts both directions from a PAP server and rejects invalid messages before opening a conversation",
  processTrace(
    Effect.gen(function* () {
      const { endpoint, apiKey } = yield* papServer();
      const submit = (body: object | string, key = apiKey) =>
        fetched(
          new Request(endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${key}`,
            },
            body: typeof body === "string" ? body : JSON.stringify(body),
          }),
        );
      const input = {
        conversationId: "c",
        id: "first",
        sender: { iss: "app", sub: "user", agent_id: "one" },
        message: { text: "Hi" },
      };
      const reply = { ...input, id: "reply", sender: "server" };
      expect((yield* submit(input, "wrong")).status).toBe(401);
      expect(yield* submit("{")).toMatchObject({
        status: 400,
        body: { type: "invalid_request" },
      });
      for (const agentId of [undefined, ""]) {
        const sender = { ...input.sender, agent_id: agentId };
        expect((yield* submit({ ...input, sender })).status).toBe(400);
      }
      for (const message of [
        { text: "Hi", data: {} },
        { author: { type: "human" }, text: "Hi" },
      ]) {
        expect((yield* submit({ ...input, message })).status).toBe(400);
      }
      expect((yield* submit(reply)).status).toBe(404);
      expect(yield* submit(input)).toMatchObject({
        status: 200,
        body: { conversationId: "c", type: "allowed" },
      });
      expect(
        (yield* submit({
          ...input,
          id: "other",
          sender: { ...input.sender, agent_id: "two" },
        })).status,
      ).toBe(404);
      expect(
        yield* submit({
          ...reply,
          message: { data: { norm: "unknown", type: "say" } },
        }),
      ).toMatchObject({
        status: 200,
        body: {
          conversationId: "c",
          type: "blocked",
          feedback: [expect.any(String)],
        },
      });
      expect(yield* submit(reply)).toMatchObject({
        status: 200,
        body: { conversationId: "c", type: "allowed" },
      });
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "appends an alert when a signature in the settings finds a client",
  processTrace(
    Effect.gen(function* () {
      const { endpoint, apiKey, sql } = yield* papServer({
        monitoring: {
          signatures: {
            "busy-client": {
              type: "threshold",
              feature: "client-conversation-load",
              threshold: 2,
            },
          },
        },
      });
      for (const conversationId of ["one", "two"]) {
        const sent = yield* fetched(
          new Request(endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              conversationId,
              id: `message-${conversationId}`,
              sender: { iss: "app", sub: "user", agent_id: "agent" },
              message: { text: "Hi" },
            }),
          }),
        );
        expect(sent.body).toMatchObject({ type: "allowed" });
      }
      const alerts =
        yield* sql`SELECT conversation_id, payload FROM events WHERE payload ->> 'type' = 'alert'`.pipe(
          Effect.filterOrFail((rows) => rows.length > 0),
          Effect.retry(Schedule.spaced("50 millis")),
          Effect.timeout("10 seconds"),
        );
      const reason: unknown = expect.any(String);
      expect(alerts).toEqual([
        {
          conversation_id: "two",
          payload: {
            type: "alert",
            signature: "busy-client",
            msgId: "message-two",
            client: { clientId: "app", userId: "user", agentId: "agent" },
            reason,
          },
        },
      ]);
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);
