/** @file How the `sharnessd` binary starts and refuses to start, whom it admits and what it keeps across a restart. */

import {
  FetchHttpClient,
  FileSystem,
  HttpClient,
  HttpClientRequest,
} from "@effect/platform";
import { Effect, identity, Redacted } from "effect";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { MESSAGE_NORM_DOCUMENT } from "../../src/norms/index.js";
import { callTool, messagesOf, say, send } from "../support/host.js";
import { issuerFixture, type TokenClaims } from "../support/issuer.js";
import {
  PROCESS_TEST_TIMEOUT_MS,
  processTrace,
  SERVER_AGENT_OWNER,
  sharedServer,
  stopProcess,
} from "./server-fixture.js";

/** Each trace starts one server, and some of them start it more than once. */

/** A norm document with a described string field, which needs a decision provider. */
const describedNorm = `(norm ping)
(message ask :sender client
  (field question :type string :description "One polite question.")
  (effect (start-instance) (end-instance)))
`;

it(
  "refuses each environment and directory it cannot serve and an occupied port, saying which, and starts with a decision provider and a directory, whose revision it reports",
  processTrace(
    Effect.gen(function* () {
      const sharnessd = yield* sharedServer();
      const fs = yield* FileSystem.FileSystem;
      const write = (path: string, content: string) =>
        Effect.gen(function* () {
          const file = join(sharnessd.directory, path);
          yield* fs.makeDirectory(dirname(file), { recursive: true });
          yield* fs.writeFileString(file, content);
        });
      yield* write("nested/norms/ping.lisp", describedNorm);
      yield* write("nested/norms/notes.json", "not a norm document");
      yield* write("nested/REVISION", "r1\n");
      yield* write("broken/norms/ping.lisp", "(norm ping :unheard x)");
      yield* write("taken/norms/message.lisp", MESSAGE_NORM_DOCUMENT);
      yield* write("unsigned/signatures/busy-client.json", "{}");
      yield* write(
        "unpublished/signatures/busy-client.json",
        `{"type":"threshold","feature":"client-message-type-load","messageType":{"norm":"ping","type":"ask"},"windowHours":1,"threshold":2}`,
      );
      const directory = (name: string) => ({
        SHARNESS_DIRECTORY: join(sharnessd.directory, name),
      });
      const refusals: ReadonlyArray<
        readonly [Readonly<Record<string, string>>, string]
      > = [
        [{ SHARNESS_PORT: "65536" }, "SHARNESS_PORT"],
        [{ SHARNESS_PORT: "0.5" }, "SHARNESS_PORT"],
        [{ SHARNESS_ADAPTERS: "smtp" }, "SHARNESS_ADAPTERS"],
        [
          {
            SHARNESS_DECISION_PROVIDER_MODEL: "configured-model",
            SHARNESS_DECISION_PROVIDER_MINIMUM_PROBABILITY: "2",
          },
          "SHARNESS_DECISION_PROVIDER_MINIMUM_PROBABILITY",
        ],
        [{ SHARNESS_INFER_MESSAGE_TYPES: "true" }, "infers message types"],
        [directory("nested"), "norms describe"],
        [directory("broken"), "The norms are invalid"],
        [{ SHARNESS_PLAIN_TEXT: "false" }, "no norm document"],
        [directory("taken"), "two documents name the norm message"],
        [directory("unsigned"), "signatures directory"],
        [directory("unpublished"), "busy-client names ping.ask"],
      ];
      for (const [changes, said] of refusals) {
        const refused = yield* sharnessd.startupFailure(changes);
        expect([changes, refused.exitCode]).toEqual([changes, 1]);
        expect(refused.logs).toContain(said);
      }

      const served = {
        SHARNESS_DECISION_PROVIDER_MODEL: "configured-model",
        SHARNESS_INFER_MESSAGE_TYPES: "true",
        ...directory("nested"),
      };
      const running = yield* sharnessd.start(served);
      expect(running.logs()).toContain("directory revision r1");
      const server = yield* sharnessd.signInAs(SERVER_AGENT_OWNER);
      const shown = yield* callTool(server, "read_skill", {
        uri: "skill://norms/SKILL.md",
      });
      expect(shown.text).toContain(describedNorm.trim());
      expect(shown.text).toContain(MESSAGE_NORM_DOCUMENT);

      const occupied = yield* sharnessd.startupFailure(served);
      expect(occupied.exitCode).toBe(1);
      expect(occupied.logs).toContain(`could not listen on ${sharnessd.host}`);
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "admits a token granted the scope as the agent of its subject, and refuses any other token",
  processTrace(
    Effect.gen(function* () {
      const sharnessd = yield* sharedServer();
      yield* sharnessd.start();
      const other = yield* issuerFixture();
      const client = yield* HttpClient.HttpClient;
      const statusOf = (bearer: string) =>
        HttpClientRequest.post(sharnessd.endpoint).pipe(
          bearer === "" ? identity : HttpClientRequest.bearerToken(bearer),
          client.execute,
          Effect.map((response) => response.status),
        );
      const issued = (owner: string, claims: TokenClaims) =>
        Effect.map(sharnessd.bearer(owner, claims), Redacted.value);

      expect(yield* statusOf("")).toBe(401);
      const good = yield* issued("bob", {});
      for (const defective of [
        yield* other.token("bob", sharnessd.resource),
        `${good.slice(0, -4)}AAAA`,
        yield* issued("bob", { secondsLeft: -1 }),
        yield* issued("", {}),
      ]) {
        expect(yield* statusOf(defective)).toBe(401);
      }
      expect(
        yield* statusOf(yield* issued("bob", { scope: "other:scope" })),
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
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "maps local bearer tokens to their owners across a restart that rotates one, keeps their conversation, and refuses the old token",
  processTrace(
    Effect.gen(function* () {
      const daemon = yield* sharedServer();
      const tokens = (client: string) => ({
        SHARNESS_MCP_LOCAL_TOKENS: `${SERVER_AGENT_OWNER}=test-server,client=${client}`,
      });
      const first = yield* daemon.start(tokens("test-client"));
      const server = yield* daemon.connectWith("test-server");
      const client = yield* daemon.connectWith("test-client");
      const { conversationId } = yield* send(client, { message: say("Hello") });
      const before = yield* messagesOf(server, conversationId);
      expect(before).toMatchObject([
        { message: { sender: { userId: "client", agentId: "client" } } },
      ]);
      yield* stopProcess(first);
      yield* daemon.start(tokens("rotated-client"));
      const rotated = yield* daemon.connectWith("rotated-client");
      expect(yield* messagesOf(rotated, conversationId)).toEqual(before);
      const retired = yield* HttpClientRequest.post(daemon.endpoint).pipe(
        HttpClientRequest.bearerToken("test-client"),
        HttpClient.execute,
      );
      expect(retired.status).toBe(401);
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);
