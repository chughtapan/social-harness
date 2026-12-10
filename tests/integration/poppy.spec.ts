/** @file A `sharnessd` process serves the Poppy endpoint on its listener, next to MCP. */

import {
  FetchHttpClient,
  FileSystem,
  HttpClient,
  HttpClientRequest,
} from "@effect/platform";
import { Effect, Schema } from "effect";
import { join } from "node:path";
import { expect, it } from "vitest";
import { send } from "../support/host.js";
import { poppyAgent } from "../support/poppy-agent.js";
import {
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
      const conversationId = String(started.body.conversation_id);
      const [opening] = yield* received(server, 1);
      expect(opening).toMatchObject({ conversationId, text: "Hello" });

      const reply = yield* send(server, {
        conversationId,
        text: "Hi",
        replyToMsgId: opening?.msgId,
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
      expect(JSON.stringify(read.body.events)).toContain(reply.msgId);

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
        "(norm exchange)\n(act open :by client :starts true :ends true)\n",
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
