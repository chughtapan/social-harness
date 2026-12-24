/** @file A `sharnessd` process serves the Poppy endpoint on its listener, next to MCP, and signs personal agents' users in. */

import {
  FetchHttpClient,
  FileSystem,
  HttpClient,
  HttpClientRequest,
} from "@effect/platform";
import { Effect, Schedule, Schema } from "effect";
import { join } from "node:path";
import { expect, it } from "vitest";
import { say, send } from "../support/host.js";
import { conversationIdOf } from "../support/in-process-poppy.js";
import { issuerFixture } from "../support/issuer.js";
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

/** The company's identifier, which Session JWTs name as their audience. */
const COMPANY = "https://company.test";

const JsonBody = Schema.parseJson(
  Schema.Record({ key: Schema.String, value: Schema.Unknown }),
);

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
  "delivers a personal agent's message to the server agent and the server agent's reply back over HTTP, and refuses a body that is not JSON",
  processTrace(
    Effect.gen(function* () {
      const sharnessd = yield* sharedServer();
      const url = `http://${sharnessd.host}/poppy`;
      yield* sharnessd.configure({
        poppy: { url, identifier: COMPANY, allowLoopbackAgents: true },
      });
      yield* sharnessd.start();
      const server = yield* sharnessd.signInAs(SERVER_AGENT_OWNER);
      const agent = yield* poppyAgent({ audience: COMPANY });
      const call = (method: string, path: string, body?: object) =>
        Effect.flatMap(
          agent.request(method, `${url}${path}`, { userId: "user-one", body }),
          fetched,
        );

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

      const unreadable = yield* fetched(
        new Request(`${url}/conversations`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{not json",
        }),
      );
      expect(unreadable).toEqual({
        status: 400,
        body: {
          error: "invalid_request",
          error_description: "The body is not JSON.",
        },
      });
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "serves the tasks response and the norms skill over HTTP on a server with norms",
  processTrace(
    Effect.gen(function* () {
      const sharnessd = yield* sharedServer();
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(join(sharnessd.directory, "norms"));
      yield* fs.writeFileString(
        join(sharnessd.directory, "norms", "exchange.lisp"),
        "(norm exchange)\n(message open :sender client (effect (start-instance) (end-instance)))\n",
      );
      const url = `http://${sharnessd.host}/poppy`;
      yield* sharnessd.configure({
        normsDirectory: "norms",
        poppy: { url, identifier: COMPANY, allowLoopbackAgents: true },
      });
      yield* sharnessd.start();
      const tasks = yield* fetched(new Request(`${url}/tasks`));
      expect(tasks.status).toBe(200);
      expect(JSON.stringify(tasks.body)).toContain(
        `${url}/skills/norms/SKILL.md`,
      );
      const skill = yield* HttpClient.get(`${url}/skills/norms/SKILL.md`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );
      expect(skill).toContain("(norm exchange)");
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "signs a personal agent's user in: publishes the endpoint's resource metadata, shows the server agent the account and challenges a signed-out read",
  processTrace(
    Effect.gen(function* () {
      const sharnessd = yield* sharedServer();
      const issuer = yield* issuerFixture();
      const url = `http://${sharnessd.host}/poppy`;
      yield* sharnessd.configure({
        poppy: {
          url,
          identifier: issuer.issuer,
          signIn: { scopes: ["appointments:write"] },
          allowLoopbackAgents: true,
        },
      });
      yield* sharnessd.start();
      const metadataUrl = `http://${sharnessd.host}/.well-known/oauth-protected-resource/poppy/conversations`;
      const metadata = yield* fetched(new Request(metadataUrl));
      expect(metadata).toEqual({
        status: 200,
        body: {
          resource: `${url}/conversations`,
          authorization_servers: [issuer.issuer],
          scopes_supported: ["appointments:write"],
          bearer_methods_supported: ["header"],
        },
      });

      const agent = yield* poppyAgent({ audience: issuer.issuer });
      const accessToken = yield* issuer.accessToken({
        clientId: agent.clientId,
        subject: "account-one",
        audience: `${url}/conversations`,
        scope: "appointments:write",
      });
      const started = yield* Effect.flatMap(
        agent.request("POST", `${url}/conversations`, {
          userId: "user-one",
          body: {
            id: "opening",
            message: { author: { type: "agent" }, text: "Hello" },
          },
          signing: { accessToken },
        }),
        fetched,
      );
      expect(started.status).toBe(201);
      const conversationId = conversationIdOf(started.body);
      expect(
        yield* sharnessd.store.latestOf(conversationId, "pap.account"),
      ).toMatchObject({
        conversationId,
        payload: {
          account: { subject: "account-one", scopes: ["appointments:write"] },
        },
      });

      const signedOut = yield* Effect.flatMap(
        agent.request("GET", `${url}/conversations/${conversationId}/events`, {
          userId: "user-one",
        }),
        (request) =>
          HttpClient.execute(
            HttpClientRequest.get(request.url).pipe(
              HttpClientRequest.setHeaders(Object.fromEntries(request.headers)),
            ),
          ),
      ).pipe(Effect.provide(FetchHttpClient.layer));
      expect(signedOut.status).toBe(401);
      expect(signedOut.headers["www-authenticate"]).toBe(
        `Bearer resource_metadata="${metadataUrl}", scope="appointments:write"`,
      );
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
      expect(alerts).toEqual([
        {
          conversation_id: "two",
          payload: {
            type: "alert",
            signature: "busy-client",
            msgId: "message-two",
            client: { clientId: "app", userId: "user", agentId: "agent" },
            reason: "2 reached the threshold of 2.",
          },
        },
      ]);
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);
