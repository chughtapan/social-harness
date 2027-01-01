/** @file Checks configuration publication and event delivery across revisions. */

import {
  FetchHttpClient,
  FileSystem,
  HttpBody,
  HttpClient,
  HttpClientRequest,
} from "@effect/platform";
import { EVENTS_STREAM_METHOD } from "@modelcontextprotocol/client/ext/events";
import { Effect, Schedule, Schema, Stream } from "effect";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { callTool, say, send } from "../support/host.js";
import {
  conversationStream,
  POLL_INTERVAL,
  PROCESS_TEST_TIMEOUT_MS,
  processTrace,
  reservePort,
  SERVER_AGENT_OWNER,
  sharedServer,
  stopProcess,
} from "./server-fixture.js";

const decodeRevision = Schema.decodeUnknown(
  Schema.Struct({ revision: Schema.String }),
);

const decodeFailure = Schema.decodeUnknown(
  Schema.Struct({ error: Schema.NonEmptyString }),
);

const norm = (name: string) => `(norm ${name} :description "Send one ${name}.")
(message ask :sender client (effect (start-instance) (end-instance)))`;

const pingFiles = { "norms/ping.lisp": norm("ping") };

const managedServer = Effect.fn("managedServer")(function* () {
  const sharness = yield* sharedServer();
  const port = yield* reservePort;
  const key = "test-management-key";
  const url = `http://127.0.0.1:${port}`;
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl(url)),
    HttpClient.mapRequest(HttpClientRequest.bearerToken(key)),
  );
  const get = Effect.fn("readManagement")(function* (path: string) {
    const response = yield* client.get(path);
    expect(response.status).toBe(200);
    return yield* response.json;
  });
  const start = Effect.fn("startManagedServer")(function* () {
    const running = yield* sharness.start({
      SHARNESS_DIRECTORY: sharness.directory,
      SHARNESS_MANAGEMENT_PORT: String(port),
      SHARNESS_MANAGEMENT_KEY: key,
    });
    // The agent listener can be ready just before the management listener binds.
    const initial = yield* get("/revision").pipe(
      Effect.retry({
        schedule: Schedule.spaced(POLL_INTERVAL),
        times: 3,
        while: (error) => error._tag === "RequestError",
      }),
    );
    const { revision: parent } = yield* decodeRevision(initial);
    return { running, initial, parent };
  });
  const put = (update: object) =>
    client.put("/revision", { body: HttpBody.unsafeJson(update) });
  return { sharness, start, url, get, put };
});

it(
  "delivers messages under the new norms on the same open MCP push stream",
  processTrace(
    Effect.gen(function* () {
      const { sharness, start, put } = yield* managedServer();
      const { parent } = yield* start();
      const requests = vi.fn(globalThis.fetch);
      const server = yield* sharness.signInAs(SERVER_AGENT_OWNER, requests);
      const client = yield* sharness.signInAs("bob");
      const before = say("Hello");
      const { cursor, conversationId } = yield* send(client, {
        message: before,
      });
      const next = yield* Stream.toPull(
        conversationStream(server, cursor, "push"),
      );
      expect([...(yield* next)]).toMatchObject([
        { conversationId, message: { fields: before } },
      ]);

      const published = yield* put({ parent, files: pingFiles });
      expect(published.status).toBe(200);
      const skill = yield* callTool(client, "read_skill", {
        uri: "skill://norms/SKILL.md",
      });
      expect(skill.text).toContain("Send one ping.");
      const message = { norm: "ping", type: "ask" };
      yield* send(client, { conversationId, message });
      expect([...(yield* next)]).toMatchObject([
        { conversationId, message: { fields: message } },
      ]);
      // The SDK can silently reopen a stream or resume delivery with Last-Event-ID.
      const headers = requests.mock.calls.map(
        ([, init]) => new Headers(init?.headers),
      );
      const streams = headers.filter(
        (request) => request.get("Mcp-Method") === EVENTS_STREAM_METHOD,
      );
      expect(streams).toHaveLength(1);
      expect(headers.some((request) => request.has("Last-Event-ID"))).toBe(
        false,
      );
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "keeps the serving revision on invalid or stale updates and clears the error on publication",
  processTrace(
    Effect.gen(function* () {
      const { start, get, put, url } = yield* managedServer();
      const { parent, initial } = yield* start();
      expect((yield* HttpClient.get(url + "/status")).status).toBe(401);
      const unauthorized = yield* HttpClient.put(url + "/revision", {
        body: HttpBody.unsafeJson({ parent, files: pingFiles }),
      });
      expect(unauthorized.status).toBe(401);
      const invalid = yield* put({
        parent,
        files: { "norms/broken.lisp": "(" },
      });
      expect(invalid.status).toBe(422);
      const { error: reloadFailure } = yield* decodeFailure(
        yield* invalid.json,
      );
      expect(yield* get("/revision")).toEqual(initial);
      expect(yield* get("/status")).toEqual({
        published: parent,
        serving: parent,
        reloadFailure,
      });

      const updated = yield* put({ parent, files: pingFiles });
      expect(updated.status).toBe(200);
      const saved = yield* updated.json;
      const { revision } = yield* decodeRevision(saved);
      const status = {
        published: revision,
        serving: revision,
        reloadFailure: null,
      };
      expect(yield* get("/status")).toEqual(status);
      const stale = yield* put({ parent, files: {} });
      expect(stale.status).toBe(409);
      expect(yield* get("/revision")).toEqual(saved);
      expect(yield* get("/status")).toEqual(status);
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "imports the directory once and restores the last complete revision after restart",
  processTrace(
    Effect.gen(function* () {
      const { sharness, start, get, put } = yield* managedServer();
      const fs = yield* FileSystem.FileSystem;
      const norms = join(sharness.directory, "norms");
      yield* fs.makeDirectory(norms);
      yield* fs.writeFileString(join(norms, "first.lisp"), norm("first"));
      yield* fs.writeFileString(
        join(sharness.directory, "REVISION"),
        "original",
      );
      const { running, initial, parent } = yield* start();
      expect(initial).toEqual({
        revision: parent,
        parent: null,
        files: { "norms/first.lisp": norm("first") },
        note: "original",
      });
      const update = {
        parent,
        files: pingFiles,
        note: "Replace first with ping",
      };
      const response = yield* put(update);
      expect(response.status).toBe(200);
      const { revision } = yield* decodeRevision(yield* response.json);
      yield* stopProcess(running);
      const restarted = yield* start();
      expect(restarted.initial).toEqual({ revision, ...update });
      const timestamp: unknown = expect.stringMatching(/^\d+$/u);
      expect(yield* get("/revisions")).toEqual([
        {
          revision,
          parent,
          note: update.note,
          created_at_ms: timestamp,
        },
        {
          revision: parent,
          parent: null,
          note: "original",
          created_at_ms: timestamp,
        },
      ]);
      const client = yield* sharness.signInAs("bob");
      const skill = yield* callTool(client, "read_skill", {
        uri: "skill://norms/SKILL.md",
      });
      expect(skill.text).toContain("Send one ping.");
      expect(skill.text).not.toContain("Send one first.");
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);
