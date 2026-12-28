/** @file Checks PAP and MCP exchanges through a running sharness server. */

import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
} from "@effect/platform";
import { Effect, Schedule, Schema } from "effect";
import { expect, it } from "vitest";
import { currentCursor, messagesOf, say, send } from "../support/host.js";
import {
  COMPANY,
  conversationIdOf,
  JsonBody,
  text,
} from "../support/in-process-poppy.js";
import { poppyAgent } from "../support/poppy-agent.js";
import {
  papServer,
  PROCESS_TEST_TIMEOUT_MS,
  processTrace,
  received,
  SERVER_AGENT_OWNER,
  sharedServer,
} from "./server-fixture.js";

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

/** Posts a body to a PAP server's endpoint as the holder of `key`. */
const submitTo = (endpoint: URL, key: string, body: object | string) =>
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

it(
  "serves personal agents over HTTP: the norms skill, their messages and the server agent's replies",
  processTrace(
    Effect.gen(function* () {
      const agent = yield* poppyAgent(COMPANY);
      const sharness = yield* sharedServer();
      const local = `http://${sharness.host}/poppy`;
      const url = `https://${sharness.host}/poppy`;
      yield* sharness.start({
        NODE_EXTRA_CA_CERTS: agent.file,
        SHARNESS_ADAPTERS: "mcp,pap-client-agents",
        SHARNESS_PAP_CLIENT_AGENTS_URL: url,
        SHARNESS_PAP_CLIENT_AGENTS_IDENTIFIER: COMPANY,
        SHARNESS_PAP_CLIENT_AGENTS_ALLOW_LOCAL_AGENTS: "true",
      });
      const server = yield* sharness.signInAs(SERVER_AGENT_OWNER);
      const call = (method: string, path: string, body?: object) =>
        Effect.gen(function* () {
          const request = yield* agent.request(method, `${url}${path}`, {
            userId: "user-one",
            body,
          });
          return yield* fetched(new Request(`${local}${path}`, request));
        });

      const cursor = yield* currentCursor(server);
      const started = yield* call("POST", "/conversations", {
        id: "opening",
        message: text("Hello"),
      });
      expect(started.status).toBe(201);
      const conversationId = conversationIdOf(started.body);
      const [opening] = yield* received(server, cursor, 1);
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
      expect(skill).toContain("## message");
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "serves MCP and a PAP server from one process, which share its conversations",
  processTrace(
    Effect.gen(function* () {
      const sharness = yield* sharedServer();
      yield* sharness.start({
        SHARNESS_ADAPTERS: "mcp,pap",
        SHARNESS_PAP_API_KEY: "shared-server-key",
      });
      const server = yield* sharness.signInAs(SERVER_AGENT_OWNER);
      const cursor = yield* currentCursor(server);
      const endpoint = new URL("/pap/messages", sharness.endpoint);
      const input = {
        conversationId: "shared",
        id: "first",
        sender: { iss: "app", sub: "user", agent_id: "one" },
        message: { text: "Hi" },
      };
      expect(
        yield* submitTo(endpoint, "shared-server-key", input),
      ).toMatchObject({
        status: 200,
        body: { conversationId: "shared", type: "allowed" },
      });
      expect(
        yield* messagesOf(server, { conversationId: "shared", cursor }),
      ).toHaveLength(1);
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
        submitTo(endpoint, key, body);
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
      const unnamed = { ...input.sender, agent_id: "" };
      expect((yield* submit({ ...input, sender: unnamed })).status).toBe(400);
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
  "takes a conversation's alias in place of its ID once a PAP server gives it one",
  processTrace(
    Effect.gen(function* () {
      const { endpoint, apiKey } = yield* papServer();
      const input = {
        conversationId: "first",
        id: "one",
        sender: { iss: "app", sub: "user" },
        message: { text: "Hi" },
      };
      const reply = {
        ...input,
        conversationId: "later",
        id: "reply",
        sender: "server",
      };
      expect((yield* submitTo(endpoint, apiKey, input)).status).toBe(200);
      expect((yield* submitTo(endpoint, apiKey, reply)).status).toBe(404);
      const naming = HttpClientRequest.post(
        new URL("/pap/conversations", endpoint),
      ).pipe(
        HttpClientRequest.bearerToken(apiKey),
        HttpClientRequest.bodyUnsafeJson({
          conversationId: "first",
          alias: "later",
        }),
      );
      const named = yield* HttpClient.execute(naming).pipe(
        Effect.provide(FetchHttpClient.layer),
      );
      expect(named.status).toBe(204);
      expect(yield* submitTo(endpoint, apiKey, reply)).toMatchObject({
        status: 200,
        body: { type: "allowed" },
      });
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "appends an alert when a signature in the directory finds a client",
  processTrace(
    Effect.gen(function* () {
      const signature = {
        type: "client-conversations-started",
        windowHours: 1,
        threshold: 2,
      };
      const { endpoint, apiKey, sql } = yield* papServer({
        signatures: { "busy-client": signature },
      });
      for (const conversationId of ["one", "two"]) {
        const sent = yield* submitTo(endpoint, apiKey, {
          conversationId,
          id: `message-${conversationId}`,
          sender: { iss: "app", sub: "user", agent_id: "agent" },
          message: { text: "Hi" },
        });
        expect(sent.body).toMatchObject({ type: "allowed" });
      }
      const alerts =
        yield* sql`SELECT payload FROM events WHERE payload ->> 'type' = 'monitoring.alert'`.pipe(
          Effect.filterOrFail((rows) => rows.length > 0),
          Effect.retry(Schedule.spaced("50 millis")),
          Effect.timeout("10 seconds"),
        );
      expect(alerts).toMatchObject([{ payload: { signature: "busy-client" } }]);
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);
