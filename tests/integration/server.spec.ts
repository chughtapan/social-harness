/** @file How the `sharnessd` binary starts and refuses to start, whom it admits and what it keeps across a restart. */

import {
  FetchHttpClient,
  FileSystem,
  HttpClient,
  HttpClientRequest,
} from "@effect/platform";
import { Effect, identity, Redacted, Stream } from "effect";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { callTool, messagesOf, say, send } from "../support/host.js";
import { issuerFixture } from "../support/issuer.js";
import {
  conversationStream,
  processTrace,
  SERVER_AGENT_OWNER,
  sharedServer,
  stopProcess,
} from "./server-fixture.js";

/** Each trace starts one server, and some of them start it more than once. */
const PROCESS_TEST_TIMEOUT_MS = 180_000;

/** A norm document with a described string field, which needs a decision provider. */
const describedNorm = `(norm ping)
(message ask :sender client
  (field question :type string :description "One polite question.")
  (effect (start-instance) (end-instance)))
`;

it(
  "refuses each settings file it cannot serve and an occupied port, saying which, and starts with a decision provider and norms named relative to the settings file",
  processTrace(
    Effect.gen(function* () {
      const sharnessd = yield* sharedServer();
      const fs = yield* FileSystem.FileSystem;
      const write = (path: string, content: string) =>
        fs
          .makeDirectory(dirname(join(sharnessd.directory, path)), {
            recursive: true,
          })
          .pipe(
            Effect.zipRight(
              fs.writeFileString(join(sharnessd.directory, path), content),
            ),
            Effect.as(path),
          );
      yield* write("nested/norms/ping.lisp", describedNorm);
      yield* write("nested/norms/notes.json", "not a norm document");
      yield* write("broken/ping.lisp", "(norm ping :unheard x)");
      yield* write("empty/notes.json", "not a norm document");
      const refusals: ReadonlyArray<
        readonly [Readonly<Record<string, unknown>>, string]
      > = [
        [{ port: 65_536 }, "settings file"],
        [{ port: 0.5 }, "settings file"],
        [{ unknownSetting: 1 }, "settings file"],
        [
          { serverAgent: { name: "Front Desk", subject: SERVER_AGENT_OWNER } },
          "settings file",
        ],
        [{ decisionProvider: {} }, "settings file"],
        [{ normsDirectory: "nested/norms" }, "norms describe"],
        [{ normsDirectory: "broken" }, "norms directory"],
        [{ normsDirectory: "empty" }, "no norm document"],
      ];
      const settings = yield* fs.readFileString(
        join(sharnessd.directory, "settings.json"),
      );
      for (const [changes, said] of refusals) {
        yield* fs.writeFileString(
          join(sharnessd.directory, "settings.json"),
          JSON.stringify({ ...JSON.parse(settings), ...changes }),
        );
        const refused = yield* sharnessd.startupFailure();
        expect([changes, refused.exitCode]).toEqual([changes, 1]);
        expect(refused.logs).toContain(said);
      }

      yield* fs.writeFileString(
        join(sharnessd.directory, "settings.json"),
        settings,
      );
      yield* sharnessd.configure({
        decisionProvider: { model: "configured-model" },
        normsDirectory: "nested/norms",
      });
      yield* sharnessd.start();
      const server = yield* sharnessd.signInAs(SERVER_AGENT_OWNER);
      const shown = yield* callTool(server, "read_skill", {
        uri: "skill://norms/SKILL.md",
      });
      expect(shown.text).toContain(describedNorm.trim());

      const occupied = yield* sharnessd.startupFailure();
      expect(occupied.exitCode).toBe(1);
      expect(occupied.logs).toContain(`could not listen on ${sharnessd.host}`);
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "admits a token granted the scope as the agent of its subject, refuses every other request with the SDK's answer, and stops promptly with a stream open",
  processTrace(
    Effect.gen(function* () {
      const sharnessd = yield* sharedServer();
      const running = yield* sharnessd.start();
      const other = yield* issuerFixture();
      const client = yield* HttpClient.HttpClient;
      const statusOf = (path: string, bearer: string) =>
        HttpClientRequest.post(new URL(path, sharnessd.endpoint)).pipe(
          bearer === "" ? identity : HttpClientRequest.bearerToken(bearer),
          client.execute,
          Effect.map((response) => response.status),
        );
      const issued = (
        owner: string,
        claims: Parameters<typeof sharnessd.bearer>[1],
      ) => Effect.map(sharnessd.bearer(owner, claims), Redacted.value);

      expect(yield* statusOf("/mcp", "")).toBe(401);
      expect(yield* statusOf("/other", yield* issued("bob", {}))).toBe(404);
      const good = yield* issued("bob", {});
      for (const defective of [
        yield* other.token("bob", sharnessd.resource),
        `${good.slice(0, -4)}AAAA`,
        yield* issued("bob", { secondsLeft: -1 }),
        yield* issued("", {}),
      ]) {
        expect(yield* statusOf("/mcp", defective)).toBe(401);
      }
      expect(
        yield* statusOf("/mcp", yield* issued("bob", { scope: "other:scope" })),
      ).toBe(403);

      const server = yield* sharnessd.signInAs(SERVER_AGENT_OWNER);
      const bob = yield* sharnessd.signInAs("bob");
      const { conversationId } = yield* send(bob, { message: say("Hello") });
      const history = yield* messagesOf(server, conversationId);
      expect(history).toMatchObject([
        {
          message: {
            sender: { clientId: "test-client", userId: "bob", agentId: "bob" },
          },
        },
      ]);
      expect(
        yield* messagesOf(yield* sharnessd.signInAs("bob"), conversationId),
      ).toEqual(history);
      yield* Effect.forkScoped(
        Stream.runDrain(conversationStream(bob, "0", "push")),
      );
      yield* callTool(bob, "read_events");
      yield* stopProcess(running);
      expect(running.child.signalCode).toBeNull();
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "maps local bearer tokens to their owners across a restart that rotates one, keeps their conversation, and refuses unknown credentials",
  processTrace(
    Effect.gen(function* () {
      const daemon = yield* sharedServer();
      const settings = (client: string) => ({
        mode: "local",
        tokenEnvBySubject: {
          [SERVER_AGENT_OWNER]: "SHARNESS_TEST_SERVER_TOKEN",
          client,
        },
      });
      yield* daemon.configure({
        authentication: settings("SHARNESS_TEST_CLIENT_TOKEN"),
      });
      const first = yield* daemon.start();
      const server = yield* daemon.connectWith("test-server");
      const client = yield* daemon.connectWith("test-client");
      const { conversationId } = yield* send(client, { message: say("Hello") });
      const before = yield* messagesOf(server, conversationId);
      expect(before).toMatchObject([
        { message: { sender: { userId: "client", agentId: "client" } } },
      ]);
      yield* stopProcess(first);
      yield* daemon.configure({
        authentication: settings("SHARNESS_TEST_ROTATED_TOKEN"),
      });
      yield* daemon.start();
      const rotated = yield* daemon.connectWith("rotated-client");
      expect(yield* messagesOf(rotated, conversationId)).toEqual(before);
      const http = yield* HttpClient.HttpClient;
      for (const token of ["", "unknown", "test-client"]) {
        const request = HttpClientRequest.post(daemon.endpoint);
        const response = yield* http.execute(
          token === ""
            ? request
            : HttpClientRequest.bearerToken(request, token),
        );
        expect(response.status).toBe(401);
      }
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);
