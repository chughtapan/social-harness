/** @file How the `sharnessd` binary starts and refuses to start and what it keeps across a restart. */

import {
  Command,
  FetchHttpClient,
  FileSystem,
  HttpClient,
  HttpClientRequest,
} from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import { Effect, identity, Redacted, Stream } from "effect";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

const BINARY = fileURLToPath(new URL("../../dist/main.js", import.meta.url));
const DATABASE_VARIABLE = "SHARNESS_DATABASE_URL";
const SECRET = "secret-path-value";

/** Runs a command to its end and gives both of its output streams and its exit code. */
const runProcess = Effect.fn("runProcess")(function* (
  command: string,
  args: readonly string[],
) {
  const child = yield* Command.start(Command.make(command, ...args));
  const text = <E>(stream: Stream.Stream<Uint8Array, E>) =>
    stream.pipe(Stream.decodeText(), Stream.mkString);
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [text(child.stdout), text(child.stderr), child.exitCode],
    { concurrency: 3 },
  );
  return { stdout, stderr, exitCode };
}, Effect.scoped);

/** Each trace starts one server, and some of them start it more than once. */
const PROCESS_TEST_TIMEOUT_MS = 180_000;

/**
 * A run of the binary, whether it succeeds, and what it prints on standard
 * output when it does and on standard error when it does not. Each runs in an
 * environment holding nothing else, so a missing variable is missing whatever
 * the test runner exports.
 */
const runs: ReadonlyArray<{
  readonly behavior: string;
  readonly processArguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly succeeds: boolean;
  readonly says: readonly string[];
}> = [
  {
    behavior: "names the variables it reads when asked for help, and succeeds",
    processArguments: ["--help"],
    environment: { [DATABASE_VARIABLE]: SECRET },
    succeeds: true,
    says: [DATABASE_VARIABLE, "SHARNESS_CONFIG_FILE"],
  },
  {
    behavior: "names a missing variable and fails",
    processArguments: [],
    environment: {},
    succeeds: false,
    says: [DATABASE_VARIABLE],
  },
  {
    behavior: "fails on invalid configuration",
    processArguments: [],
    environment: { [DATABASE_VARIABLE]: SECRET },
    succeeds: false,
    says: [],
  },
];

it.for(runs)(
  "sharnessd $behavior, without echoing a supplied value",
  { timeout: 15_000 },
  ({ processArguments, environment, succeeds, says }, context) =>
    processTrace(
      Effect.gen(function* () {
        const result = yield* runProcess("env", [
          "-i",
          `PATH=${dirname(process.execPath)}:/usr/bin:/bin`,
          ...Object.entries(environment).map(
            ([name, value]) => `${name}=${value}`,
          ),
          process.execPath,
          BINARY,
          ...processArguments,
        ]).pipe(Effect.provide(NodeContext.layer));
        const [spoken, silent] = succeeds
          ? [result.stdout, result.stderr]
          : [result.stderr, result.stdout];

        expect(result.exitCode === 0).toBe(succeeds);
        expect(says.filter((text) => !spoken.includes(text))).toEqual([]);
        expect(silent).toBe("");
        expect(result.stdout + result.stderr).not.toContain(SECRET);
      }),
    )(context),
);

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
  "maps local bearer tokens to their owners across rotation and refuses unknown credentials",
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

it(
  "preserves agent identities, event order and cursors across a restart",
  processTrace(
    Effect.gen(function* () {
      const sharnessd = yield* sharedServer();
      const original = yield* sharnessd.start();
      const sent = yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* sharnessd.signInAs(SERVER_AGENT_OWNER);
          const client = yield* sharnessd.signInAs("bob");
          const { conversationId } = yield* send(client, {
            message: say("opening"),
          });
          const first = yield* callTool(client, "read_events");
          expect(first.events).toMatchObject([
            {
              data: {
                message: { sender: { agentId: "bob" }, fields: say("opening") },
              },
            },
          ]);
          yield* send(server, {
            conversationId,
            message: say("read before the restart"),
          });
          const second = yield* callTool(client, "read_events", {
            cursor: first.cursor,
          });
          expect(second.events).toMatchObject([
            {
              data: {
                message: {
                  sender: "server",
                  fields: say("read before the restart"),
                },
              },
            },
          ]);
          yield* send(server, {
            conversationId,
            message: say("unread across the restart"),
          });
          return {
            conversationId,
            opening: first.cursor,
            afterFirst: second.cursor,
            history: yield* messagesOf(server, conversationId),
          };
        }),
      );
      yield* stopProcess(original);
      yield* sharnessd.start();

      const client = yield* sharnessd.signInAs("bob");
      const server = yield* sharnessd.signInAs(SERVER_AGENT_OWNER);
      expect(yield* messagesOf(client, undefined, sent.afterFirst)).toEqual(
        sent.history.slice(2),
      );
      expect(yield* messagesOf(client, undefined, sent.opening)).toEqual(
        sent.history.slice(1),
      );
      expect(yield* messagesOf(client, sent.conversationId)).toEqual(
        sent.history,
      );
      expect(yield* messagesOf(server, sent.conversationId)).toEqual(
        sent.history,
      );
    }),
  ),
  PROCESS_TEST_TIMEOUT_MS,
);
