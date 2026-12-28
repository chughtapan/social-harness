/** @file Tests startup, authentication and persistence across `sharness` restarts. */

import {
  FetchHttpClient,
  FileSystem,
  HttpClient,
  HttpClientRequest,
} from "@effect/platform";
import { Effect, identity, Redacted, Schedule } from "effect";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import {
  callTool,
  currentCursor,
  messagesOf,
  say,
  send,
} from "../support/host.js";
import { issuerFixture, type TokenClaims } from "../support/issuer.js";
import {
  PROCESS_TEST_TIMEOUT_MS,
  processTrace,
  SERVER_AGENT_OWNER,
  sharedServer,
  stopProcess,
} from "./server-fixture.js";

/** A norm with a described string field, which needs a decision provider. */
const describedNorm = `(norm ping)
(message ask :sender client
  (field question :type string :description "One polite question.")
  (effect (start-instance) (end-instance)))
`;

const writeFile = Effect.fn(function* (file: string, content: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(dirname(file), { recursive: true });
  yield* fs.writeFileString(file, content);
});

it(
  "refuses each environment and directory it cannot serve and an occupied port, saying which, and starts with a decision provider and a directory, whose revision it reports",
  processTrace(
    Effect.gen(function* () {
      const sharness = yield* sharedServer();
      const write = (path: string, content: string) =>
        writeFile(join(sharness.directory, path), content);
      yield* write("nested/norms/ping.lisp", describedNorm);
      yield* write("nested/norms/notes.json", "not a norm document");
      yield* write("nested/REVISION", "r1\n");
      yield* write("broken/norms/ping.lisp", "(norm ping :unheard x)");
      yield* write("repeated/norms/first.lisp", describedNorm);
      yield* write("repeated/norms/second.lisp", describedNorm);
      yield* write("unsigned/signatures/busy-client.json", "{}");
      yield* write("unordered/rules/burst.json", "{}");
      yield* write(
        "unruly/rules/10-burst.json",
        `{"type":"client-message-limit","limit":1,"windowMinutes":1,"client":"bob"}`,
      );
      yield* write(
        "unwatched/rules/10-flagged.json",
        `{"type":"client-alert","signature":"busy-client","blockHours":1}`,
      );
      yield* write(
        "missing-norm/signatures/busy-client.json",
        `{"type":"client-messages-delivered","messageType":{"norm":"ping","type":"ask"},"windowHours":1,"threshold":2}`,
      );
      const directory = (name: string) => ({
        SHARNESS_DIRECTORY: join(sharness.directory, name),
      });
      const refusals: ReadonlyArray<
        readonly [Readonly<Record<string, string>>, string]
      > = [
        [{ SHARNESS_PORT: "65536" }, "SHARNESS_PORT"],
        [{ SHARNESS_ADAPTERS: "smtp" }, "SHARNESS_ADAPTERS"],
        [
          {
            SHARNESS_DECISION_PROVIDER_MODEL: "configured-model",
            SHARNESS_DECISION_PROVIDER_MINIMUM_PROBABILITY: "2",
          },
          "SHARNESS_DECISION_PROVIDER_MINIMUM_PROBABILITY",
        ],
        [{ SHARNESS_INFER_MESSAGE_TYPES: "true" }, "infers message types"],
        [directory("broken"), "The norms are invalid"],
        [directory("repeated"), "two norms are named ping"],
        [{ SHARNESS_PLAIN_TEXT: "false" }, "there is no norm"],
        [directory("unsigned"), "The signatures are invalid"],
        [directory("missing-norm"), "busy-client names ping.ask"],
        [directory("unordered"), "burst.json is not named"],
        [directory("unruly"), "The rule 10-burst is invalid"],
        [directory("unwatched"), "10-flagged names the signature busy-client"],
      ];
      for (const [changes, said] of refusals) {
        const refused = yield* sharness.startupFailure(changes);
        expect([changes, refused.exitCode]).toEqual([changes, 1]);
        expect(refused.logs).toContain(said);
      }

      const served = {
        SHARNESS_DECISION_PROVIDER_MODEL: "configured-model",
        SHARNESS_INFER_MESSAGE_TYPES: "true",
        ...directory("nested"),
      };
      const running = yield* sharness.start(served);
      expect(running.logs()).toContain("directory revision r1");
      const server = yield* sharness.signInAs(SERVER_AGENT_OWNER);
      const shown = yield* callTool(server, "read_skill", {
        uri: "skill://norms/SKILL.md",
      });
      expect(shown.text).toContain("One polite question.");
      expect(shown.text).toContain("## message");

      const occupied = yield* sharness.startupFailure(served);
      expect(occupied.exitCode).toBe(1);
      expect(occupied.logs).toContain(`could not listen on ${sharness.host}`);
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "admits a token granted the scope as the agent of its subject, and refuses any other token",
  processTrace(
    Effect.gen(function* () {
      const sharness = yield* sharedServer();
      yield* sharness.start();
      const other = yield* issuerFixture();
      const client = yield* HttpClient.HttpClient;
      const statusOf = (bearer: string) =>
        HttpClientRequest.post(sharness.endpoint).pipe(
          bearer === "" ? identity : HttpClientRequest.bearerToken(bearer),
          client.execute,
          Effect.map((response) => response.status),
        );
      const issued = (owner: string, claims: TokenClaims) =>
        Effect.map(sharness.bearer(owner, claims), Redacted.value);

      expect(yield* statusOf("")).toBe(401);
      const good = yield* issued("bob", {});
      for (const defective of [
        yield* other.token("bob", sharness.resource),
        `${good.slice(0, -4)}AAAA`,
        yield* issued("bob", { secondsLeft: -1 }),
        yield* issued("", {}),
      ]) {
        expect(yield* statusOf(defective)).toBe(401);
      }
      expect(
        yield* statusOf(yield* issued("bob", { scope: "other:scope" })),
      ).toBe(403);

      const server = yield* sharness.signInAs(SERVER_AGENT_OWNER);
      const bob = yield* sharness.signInAs("bob");
      const cursor = yield* currentCursor(server);
      const opening = yield* send(bob, { message: say("Hello") });
      const history = yield* messagesOf(server, {
        conversationId: opening.conversationId,
        cursor,
      });
      expect(history).toMatchObject([
        {
          message: {
            sender: { clientId: "test-client", userId: "bob", agentId: "bob" },
          },
        },
      ]);
      expect(
        yield* messagesOf(yield* sharness.signInAs("bob"), opening),
      ).toEqual(history);
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "maps local bearer tokens to their owners across a restart that rotates one, and keeps their conversation",
  processTrace(
    Effect.gen(function* () {
      const shared = yield* sharedServer();
      const tokens = (client: string) => ({
        SHARNESS_MCP_LOCAL_TOKENS: `${SERVER_AGENT_OWNER}=test-server,client=${client}`,
      });
      const first = yield* shared.start(tokens("test-client"));
      const server = yield* shared.connectWith("test-server");
      const client = yield* shared.connectWith("test-client");
      const cursor = yield* currentCursor(server);
      const opening = yield* send(client, { message: say("Hello") });
      const before = yield* messagesOf(server, {
        conversationId: opening.conversationId,
        cursor,
      });
      expect(before).toMatchObject([
        { message: { sender: { userId: "client", agentId: "client" } } },
      ]);
      yield* stopProcess(first);
      yield* shared.start(tokens("rotated-client"));
      const rotated = yield* shared.connectWith("rotated-client");
      expect(yield* messagesOf(rotated, opening)).toEqual(before);
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);

it(
  "blocks a Client Agent after a signature raises an alert that a rule file names, and still blocks it after a restart",
  processTrace(
    Effect.gen(function* () {
      const sharness = yield* sharedServer();
      const directory = join(sharness.directory, "guarded");
      yield* writeFile(
        join(directory, "signatures/busy-client.json"),
        `{"type":"client-conversations-started","windowHours":1,"threshold":2}`,
      );
      yield* writeFile(
        join(directory, "rules/10-flagged.json"),
        `{"type":"client-alert","signature":"busy-client","blockHours":1}`,
      );
      const guarded = { SHARNESS_DIRECTORY: directory };
      const first = yield* sharness.start(guarded);
      /** Starts a conversation and returns what its Client Agent then reads in it. */
      const greet = (owner: string) =>
        Effect.gen(function* () {
          const client = yield* sharness.signInAs(owner);
          const opening = yield* send(client, {
            message: say("Hello"),
          });
          return yield* messagesOf(client, opening);
        });
      const blocked = [
        { message: { fields: say("Hello") } },
        { message: { sender: "server", fields: { type: "say" } } },
      ];

      yield* Effect.repeat(greet("bob"), {
        until: (read) => read.length === blocked.length,
        schedule: Schedule.spaced("100 millis"),
      }).pipe(Effect.timeout("30 seconds"));
      expect(yield* greet("bob")).toMatchObject(blocked);

      yield* stopProcess(first);
      yield* sharness.start(guarded);
      expect(yield* greet("bob")).toMatchObject(blocked);
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);
