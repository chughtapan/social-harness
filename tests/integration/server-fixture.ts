/**
 * @file One `sharness` process that hosts every agent of a test.
 *
 * `sharedServer()` prepares a server's environment, database and OAuth issuer
 * and returns it without starting it:
 *
 * - `directory`: a directory of its own.
 * - `start(changes)`: runs the process with `changes` to its environment until
 *   its scope closes or `stopProcess` stops it. Starting again serves the same
 *   database.
 * - `startupFailure(changes)`: runs a process with `changes` to its environment
 *   that must exit before it listens, and returns its exit code and output.
 * - `signInAs(owner)`: an MCP connection as the owner's agent. The owner `SERVER_AGENT_OWNER` is the server
 *   agent's, and any other is a client's.
 *
 * A suite drives the signed-in agents as their hosts do, through the official
 * MCP client and the tool helpers of `tests/support/host.ts`. `received`
 * reads what the conversation event delivers to an agent. `processTrace` makes a
 * trace a vitest test whose children stop with it.
 */

import type { TestContext } from "vitest";
import { FileSystem } from "@effect/platform";
import { NodeContext } from "@effect/platform-node";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import {
  Console,
  Data,
  Duration,
  Effect,
  Exit,
  Fiber,
  Redacted,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SignedIn } from "../support/host.js";
import { ConversationEvent } from "../../src/conversations.js";
import { openTestDatabase } from "../support/database.js";
import {
  issuerFixture,
  requiredScope,
  type TokenClaims,
} from "../support/issuer.js";

/** The owner whose token signs the server agent in, as `SHARNESS_MCP_SERVER_AGENT_SUBJECT` names it. */
export const SERVER_AGENT_OWNER = "server-agent-owner";

/** Disposable children listen only on loopback. */
const LOOPBACK_HOST = "127.0.0.1";

/** Teardown waits for every scoped child after a test is interrupted. */
const TEARDOWN_TIMEOUT_MS = 60_000;

/** The longest a test that runs server processes may take. */
export const PROCESS_TEST_TIMEOUT_MS = 180_000;

/** Decode the payload of an MCP subscription. */
const decodeEvent = Schema.decodeUnknown(ConversationEvent);

/** The event shared by both participants. */
const CONVERSATION_EVENT = "org.social-harness/conversation";

const WORKSPACE_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const SERVER_MAIN = join(WORKSPACE_ROOT, "dist/main.js");

/** Children use the current Node installation and system executables. */
const CHILD_PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;

const SHUTDOWN_TIMEOUT = Duration.seconds(5);

const POLL_INTERVAL = Duration.millis(25);

/** A child must become ready within thirty seconds, with its output on failure. */
const READINESS_TIMEOUT = Duration.seconds(30);

/**
 * Prepares one server whose server agent's owner and clients' owners sign in
 * with tokens from its own test issuer. The scope removes its directory and
 * stops its issuer and every process and connection it started.
 */
export const sharedServer = Effect.fn("sharedServer")(function* () {
  const filesystem = yield* FileSystem.FileSystem;
  const directory = yield* filesystem
    .makeTempDirectoryScoped({ prefix: "sharness-server-" })
    .pipe(Effect.mapError(failed("could not create the server directory")));
  const issuer = yield* issuerFixture().pipe(
    Effect.mapError(failed("could not start the test issuer")),
  );
  const port = yield* reservePort;
  const endpoint = new URL(`http://${LOOPBACK_HOST}:${port}/mcp`);
  const resource = `https://${LOOPBACK_HOST}:${port}/mcp`;
  const database = yield* openTestDatabase();
  const environment: Environment = {
    SHARNESS_HOST: LOOPBACK_HOST,
    SHARNESS_PORT: String(port),
    SHARNESS_ADAPTERS: "mcp",
    SHARNESS_DATABASE_URL: Redacted.value(database.url),
    SHARNESS_MCP_OAUTH_ISSUER: issuer.issuer,
    SHARNESS_MCP_OAUTH_RESOURCE: resource,
    SHARNESS_MCP_OAUTH_SCOPE: requiredScope,
    SHARNESS_MCP_SERVER_AGENT_SUBJECT: SERVER_AGENT_OWNER,
    SHARNESS_DECISION_PROVIDER_KEY: "private-decision-provider-key",
  };
  const bearer = (owner: string, claims: TokenClaims = {}) =>
    issuer
      .token(owner, resource, claims)
      .pipe(
        Effect.map(Redacted.make),
        Effect.mapError(failed(`could not issue a token for ${owner}`)),
      );
  const start = Effect.fn("start")(function* (changes: Environment = {}) {
    const running = yield* managedProcess({ ...environment, ...changes });
    yield* awaitListening(running, endpoint);
    return running;
  });
  const signInAs = (owner: string) =>
    Effect.gen(function* () {
      const presented = yield* bearer(owner);
      return yield* signIn(endpoint, presented);
    });
  return {
    directory,
    endpoint,
    resource,
    host: `${LOOPBACK_HOST}:${port}`,
    bearer,
    start,
    startupFailure: (changes: Environment = {}) =>
      startupFailure({ ...environment, ...changes }),
    connectWith: (token: string) => signIn(endpoint, Redacted.make(token)),
    signInAs,
  };
});

/** The environment variables of a child process. */
type Environment = Readonly<Record<string, string>>;

/**
 * Starts the PAP integration against an empty database on its own loopback
 * port, with each of `signatures` and the text of each of `norms` in its
 * directory under its name.
 */
export const papServer = Effect.fn("papServer")(function* ({
  signatures = {},
  norms = {},
}: PapDirectory = {}) {
  const filesystem = yield* FileSystem.FileSystem;
  const directory = yield* filesystem.makeTempDirectoryScoped();
  const port = yield* reservePort;
  const endpoint = new URL(`http://${LOOPBACK_HOST}:${port}/pap/messages`);
  const database = yield* openTestDatabase();
  const apiKey = "pap-integration-test";
  yield* filesystem.makeDirectory(join(directory, "signatures"));
  for (const [name, signature] of Object.entries(signatures)) {
    const path = join(directory, "signatures", `${name}.json`);
    yield* filesystem.writeFileString(path, JSON.stringify(signature));
  }
  yield* filesystem.makeDirectory(join(directory, "norms"));
  for (const [name, norm] of Object.entries(norms)) {
    const path = join(directory, "norms", `${name}.lisp`);
    yield* filesystem.writeFileString(path, norm);
  }
  const running = yield* managedProcess({
    SHARNESS_HOST: LOOPBACK_HOST,
    SHARNESS_PORT: String(port),
    SHARNESS_ADAPTERS: "pap",
    SHARNESS_DIRECTORY: directory,
    SHARNESS_DATABASE_URL: Redacted.value(database.url),
    SHARNESS_PAP_API_KEY: apiKey,
  });
  yield* awaitListening(running, endpoint);
  return { endpoint, apiKey, sql: database.sql };
});

/** What a test puts in the directory of a PAP integration, each file by its name. */
interface PapDirectory {
  readonly signatures?: Readonly<Record<string, object>>;
  /** The text of each norm file. */
  readonly norms?: Readonly<Record<string, string>>;
}

/**
 * The vitest test function of a real-process trace. A test that times out is
 * failed without waiting for its body, and the worker can exit before an
 * interrupted trace's scope has stopped its children, which then outlive the
 * run. The trace therefore runs as a fiber that an `onTestFinished` hook
 * interrupts, waiting until its scope has stopped every child.
 * @param trace A trace whose scope owns every process it starts.
 * @returns The test function, whose promise settles with the trace.
 */
export function processTrace<E>(
  trace: Effect.Effect<void, E, NodeContext.NodeContext | Scope.Scope>,
) {
  return (context: TestContext) => {
    const fiber = Effect.runFork(
      Effect.scoped(trace).pipe(Effect.provide(NodeContext.layer)),
    );
    context.onTestFinished(
      () => Effect.runPromise(Effect.asVoid(Fiber.interrupt(fiber))),
      TEARDOWN_TIMEOUT_MS,
    );
    return Effect.runPromise(Fiber.join(fiber));
  };
}

/** The first `count` messages visible to an agent. */
export const received = (agent: Pick<Subscriber, "events">, count: number) =>
  conversationStream(agent, "0").pipe(
    Stream.filter((event) => event.type === "message"),
    Stream.take(count),
    Stream.runCollect,
    Effect.map((entries) => [...entries]),
  );

/** A signed-in owner, with the Events extension of its connection. */
interface Subscriber extends SignedIn {
  readonly events: EventsClientExtension;
}

/** Subscribe after a cursor with the selected delivery method. */
export function conversationStream(
  { events }: Pick<Subscriber, "events">,
  cursor: string,
  delivery?: "poll" | "push",
) {
  const subscribing = Effect.tryPromise(() =>
    events.subscribe({ name: CONVERSATION_EVENT, cursor, delivery }),
  );
  const delivered = Effect.map(subscribing, (subscription) =>
    Stream.fromAsyncIterable(subscription, (cause) => cause),
  );
  return Stream.unwrap(delivered).pipe(
    Stream.orDie,
    Stream.mapEffect((event) => decodeEvent(event.data).pipe(Effect.orDie)),
  );
}

const failed =
  (message: string) =>
  (cause: unknown): ProcessTestError =>
    new ProcessTestError({ message, cause });

/** A fixture failure, with the child's output when it has any. */
class ProcessTestError extends Data.TaggedError("ProcessTestError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** A free loopback port, released before a child binds it. */
const reservePort = Effect.async<number, ProcessTestError>((resume) => {
  const server = createServer();
  server.once("error", (cause) => {
    resume(Effect.fail(failed("could not reserve a port")(cause)));
  });
  server.listen(0, LOOPBACK_HOST, () => {
    const address = server.address();
    server.close(() => {
      resume(
        address === null || typeof address === "string"
          ? Effect.fail(failed("reserved listener exposed no port")(address))
          : Effect.succeed(address.port),
      );
    });
  });
});

/**
 * Starts a server that the enclosing scope stops. The child sees only
 * `environment` and a `PATH`. A scope closed by a failure or an interruption,
 * as a timed-out test's is, first prints the child's output.
 */
const managedProcess = Effect.fn("managedProcess")(function* (
  environment: Environment,
) {
  const child = spawn(process.execPath, [SERVER_MAIN], {
    cwd: WORKSPACE_ROOT,
    env: { PATH: CHILD_PATH, ...environment },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const collect = (chunk: string): void => {
    output += chunk;
  };
  child.stdout.setEncoding("utf8").on("data", collect);
  child.stderr.setEncoding("utf8").on("data", collect);
  const running: RunningProcess = { child, logs: () => output };
  yield* Effect.addFinalizer((exit) =>
    Effect.gen(function* () {
      if (Exit.isFailure(exit)) {
        yield* Console.error(
          `${basename(process.execPath)} (pid ${child.pid}) output when the trace failed:\n${output}`,
        );
      }
      yield* stopProcess(running);
    }),
  );
  return running;
}, Effect.uninterruptible);

/** A child process and everything it has printed. */
interface RunningProcess {
  readonly child: ChildProcess;
  readonly logs: () => string;
}

/**
 * Stops a child, killing it after its shutdown grace. A scope runs this
 * release uninterruptibly, and a race does not finish until its loser stops,
 * so both sides are interruptible: otherwise every teardown waits out the
 * full grace for a child that has already exited.
 */
export const stopProcess = Effect.fn("stopProcess")(function* (
  running: RunningProcess,
) {
  if (hasExited(running.child)) {
    return;
  }
  running.child.kill("SIGTERM");
  const exited = Effect.gen(function* () {
    yield* waitForExit(running);
    return true;
  });
  const graceEnded = Effect.gen(function* () {
    yield* Effect.sleep(SHUTDOWN_TIMEOUT);
    return false;
  });
  const stopped = yield* Effect.raceFirst(
    Effect.interruptible(exited),
    Effect.interruptible(graceEnded),
  );
  if (!stopped) {
    running.child.kill("SIGKILL");
    yield* waitForExit(running);
  }
});

/** Whether `child` has exited on its own or by a signal. */
const hasExited = (child: ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null;

/** Waits for the child and its output streams to close. */
const waitForExit = ({ child }: RunningProcess): Effect.Effect<void> => {
  const isOutputClosed =
    child.stdout?.closed === true && child.stderr?.closed === true;
  if (hasExited(child) && isOutputClosed) {
    return Effect.void;
  }
  return Effect.async<undefined>((resume) => {
    const onClose = (): void => {
      resume(Effect.succeed(undefined));
    };
    child.once("close", onClose);
    return Effect.sync(() => {
      child.removeListener("close", onClose);
    });
  });
};

/** Waits until the server has printed its listening line, and fails with its output when it exits first or thirty seconds pass. */
const awaitListening = Effect.fn("awaitListening")(
  (running: RunningProcess, endpoint: URL) =>
    Effect.gen(function* () {
      while (!hasExited(running.child)) {
        if (isListening(running, endpoint)) {
          return;
        }
        yield* Effect.sleep(POLL_INTERVAL);
      }
      return yield* new ProcessTestError({
        message: `process exited before listening\n${running.logs()}`,
      });
    }).pipe(withinReadiness(running, "process timed out before listening")),
);

/**
 * Whether the server printed its listening line for `endpoint`. It prints the
 * line only after binding, so another process holding a released port cannot
 * satisfy readiness the way it could answer a connection.
 */
const isListening = (running: RunningProcess, endpoint: URL): boolean =>
  running.logs().includes(`sharness listening on ${endpoint.href} (`);

/** Fails with `problem` and the child's output when thirty seconds pass. */
const withinReadiness = (running: RunningProcess, problem: string) =>
  Effect.timeoutFail({
    duration: READINESS_TIMEOUT,
    onTimeout: () =>
      new ProcessTestError({ message: `${problem}\n${running.logs()}` }),
  });

/** Connects to the server at `endpoint` as the holder of `bearer`. */
const signIn = Effect.fn("signIn")(
  function* (endpoint: URL, bearer: Redacted.Redacted) {
    const events = new EventsClientExtension();
    const mcp = new Client(
      { name: "integration-test", version: "test" },
      { versionNegotiation: { mode: "auto" }, extensions: [events] },
    );
    const headers = { Authorization: `Bearer ${Redacted.value(bearer)}` };
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers },
    });
    yield* Effect.acquireRelease(
      Effect.tryPromise(() => mcp.connect(transport)),
      () => Effect.tryPromise(() => mcp.close()).pipe(Effect.ignore),
    );
    const subscriber: Subscriber = { mcp, events };
    return subscriber;
  },
  Effect.mapError(failed("could not sign in to the server")),
);

/** Runs a server that must exit instead of serving, and gives its exit code and output. */
const startupFailure = Effect.fn("startupFailure")(function* (
  environment: Environment,
) {
  const running = yield* managedProcess(environment);
  yield* waitForExit(running).pipe(
    withinReadiness(running, "server did not exit"),
  );
  return { exitCode: running.child.exitCode, logs: running.logs() };
});
