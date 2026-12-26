#!/usr/bin/env node
/**
 * @file The `sharnessd` executable. It reads its environment and directory, opens the
 * conversations with their firewall, serves the configured
 * adapters over HTTP, and runs monitoring.
 *
 * With no arguments it serves until stopped. `--help` prints the usage. Any
 * other arguments print the usage to standard error and exit with status 1.
 * An expected startup failure prints one line and exits with status 1.
 */
import type { SqlError } from "@effect/sql/SqlError";
import * as NodeSdk from "@effect/opentelemetry/NodeSdk";
import { FileSystem } from "@effect/platform";
import { NodeFileSystem, NodeRuntime } from "@effect/platform-node";
import { diag, DiagConsoleLogger, DiagLogLevel } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import {
  Config,
  ConfigError,
  Console,
  Data,
  Effect,
  Layer,
  Option,
  Order,
  Predicate,
} from "effect";
import express, { type Express } from "express";
import { basename, join, resolve } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { mcpApp } from "./adapters/mcp/index.js";
import {
  clientAgentEndpoints,
  mountClientAgentEndpoints,
  mountServerEndpoint,
  papClientAgentsSetting,
} from "./adapters/pap/index.js";
import { type Conversations, createConversations } from "./conversations.js";
import { createEventStore, databaseLayer } from "./database.js";
import {
  decisionProviderLayer,
  ServerDecisionProvider,
} from "./decision-provider.js";
import { textRuleCheck } from "./firewall.js";
import { monitorServer } from "./monitoring/index.js";
import { normsLayer, ServerNorms } from "./norms/index.js";

/** The usage text, which says where the settings are described. */
const HELP_MESSAGE = [
  "Usage: sharnessd [--help]",
  "",
  "The server reads its settings from SHARNESS_* environment variables.",
  "skills/setup/references/settings.md in this package describes them.",
].join("\n");

const serverEnvironment = Config.all({
  /** The address to listen on. */
  SHARNESS_HOST: Config.nonEmptyString("SHARNESS_HOST"),
  /** The port to listen on. */
  SHARNESS_PORT: Config.port("SHARNESS_PORT"),
  /**
   * The adapters to serve, separated by commas: `mcp`, `pap` and
   * `pap-client-agents`. Each reads its own variables. `pap-client-agents` needs `mcp`.
   */
  SHARNESS_ADAPTERS: Config.array(
    Config.literal("mcp", "pap", "pap-client-agents")(),
    "SHARNESS_ADAPTERS",
  ),
  /** Optional. The directory of norms and signatures. */
  SHARNESS_DIRECTORY: Config.nonEmptyString("SHARNESS_DIRECTORY").pipe(
    Config.withDefault(undefined),
  ),
});

/**
 * What every daemon reads.
 *
 * @category Server variables
 */
type ServerVariables = Config.Config.Success<typeof serverEnvironment>;

/** Runs the command line, and prints an expected startup failure as one line. */
function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    const serving = serve().pipe(
      Effect.catchTag("StartupError", ({ message }) =>
        exitUnsuccessfully(message),
      ),
    );
    NodeRuntime.runMain(serving);
  } else if (args.length === 1 && args[0] === "--help") {
    NodeRuntime.runMain(Console.log(HELP_MESSAGE));
  } else {
    NodeRuntime.runMain(exitUnsuccessfully(HELP_MESSAGE));
  }
}

/** Starts the server and runs until the process is stopped. Fails if startup fails. */
function serve() {
  return Effect.gen(function* () {
    const server: ServerVariables = yield* serverEnvironment;
    const path = server.SHARNESS_DIRECTORY;
    const directory: DirectoryFiles =
      path === undefined ? { norms: [] } : yield* readDirectory(resolve(path));
    const serving = Effect.gen(function* () {
      const { norms } = yield* ServerNorms;
      const store = yield* createEventStore();
      const rules = [
        yield* textRuleCheck((yield* ServerDecisionProvider) ?? {}),
      ];
      const conversations = yield* createConversations(store, norms, rules);
      const monitoring = yield* monitorServer(store, directory.signatures);

      // HTTP is served in the background, and monitoring keeps the process running.
      yield* serveAdapters(server, conversations, directory.revision);
      return yield* monitoring;
    });
    const services = Layer.mergeAll(
      databaseLayer,
      decisionProviderLayer,
      normsLayer(directory.norms),
    );
    return yield* Effect.provide(serving, services);
  }).pipe(
    Effect.mapError(startupError),
    Effect.scoped,
    Effect.withSpan("serve"),
    Effect.provide(NodeFileSystem.layer),
    Effect.provide(spanExport),
  );
}

/** A startup failure. Its message says what to fix and never contains a credential. */
class StartupError extends Data.TaggedError("StartupError")<{
  readonly message: string;
}> {}

/**
 * A startup failure: the problem `error` describes, the variables to set or
 * correct, or that the database could not be opened.
 */
function startupError(
  error: string | StartupError | ConfigError.ConfigError | SqlError,
) {
  if (error instanceof StartupError) {
    return error;
  }
  if (Predicate.isString(error)) {
    return new StartupError({ message: error });
  }
  const message = ConfigError.isConfigError(error)
    ? problemsIn(error).join(" ")
    : "Could not open PostgreSQL. Check SHARNESS_DATABASE_URL.";
  return new StartupError({ message });
}

/** What to fix in the environment, one sentence for each variable. */
function problemsIn(error: ConfigError.ConfigError): readonly string[] {
  switch (error._op) {
    case "And":
      return [...problemsIn(error.left), ...problemsIn(error.right)];
    case "Or": {
      const either = problemsIn(error.left).join(" ");
      const or = problemsIn(error.right).join(" ");
      return [`${either} Or: ${or}`];
    }
    case "MissingData":
      return [`Set ${error.path.join("_")}.`];
    case "InvalidData":
    case "SourceUnavailable":
    case "Unsupported":
      return [`${error.path.join("_")}: ${error.message}.`];
    default: {
      const exhaustive: never = error;
      return exhaustive;
    }
  }
}

/** The files of the server's directory. */
interface DirectoryFiles {
  /** The texts of the `.lisp` files in `norms`, in file name order. */
  readonly norms: readonly string[];
  /** The text of each `.json` file in `signatures`, by its name without the extension. Undefined if the directory has no `signatures`. */
  readonly signatures?: ReadonlyMap<string, string>;
  /** The contents of the directory's `REVISION` file. Whoever publishes the directory writes it. */
  readonly revision?: string;
}

/**
 * Reads the norm files in `norms`, the signature files in `signatures` and
 * the revision in `REVISION`.
 */
const readDirectory = Effect.fn("readDirectory")(function* (directory: string) {
  const filesystem = yield* FileSystem.FileSystem;
  const reading = filesystem.readFileString(join(directory, "REVISION"));
  const revision = (yield* Effect.orElseSucceed(reading, () => "")).trim();
  if (revision === "") {
    yield* Effect.logWarning(
      `${directory} has no REVISION file, so its revision is unknown`,
    );
  }
  const norms = yield* readFiles(directory, "norms", ".lisp");
  const files: DirectoryFiles = {
    norms: [...(norms?.values() ?? [])],
    signatures: yield* readFiles(directory, "signatures", ".json"),
    revision: revision === "" ? undefined : revision,
  };
  return files;
});

/**
 * The text of each file with the extension directly inside the directory's
 * folder, by its name without the extension, in name order. Undefined if
 * there is no such folder.
 */
function readFiles(directory: string, name: string, extension: string) {
  const folder = join(directory, name);
  return Effect.gen(function* () {
    const filesystem = yield* FileSystem.FileSystem;
    if (!(yield* filesystem.exists(folder))) {
      return undefined;
    }
    const files = yield* filesystem.readDirectory(folder);
    const named = files.filter((file) => file.endsWith(extension));
    named.sort(Order.string);
    const texts = new Map<string, string>();
    for (const file of named) {
      const text = yield* filesystem.readFileString(join(folder, file));
      texts.set(basename(file, extension), text);
    }
    return texts;
  }).pipe(
    Effect.mapError(
      ({ message }) =>
        `The ${name} directory in SHARNESS_DIRECTORY is invalid: ${message}`,
    ),
  );
}

/** Listens on the server's host and port, and logs where. */
const serveAdapters = Effect.fn("serveAdapters")(function* (
  server: ServerVariables,
  conversations: Conversations,
  revision = "unknown",
) {
  const host = server.SHARNESS_HOST;
  const port = server.SHARNESS_PORT;
  const adapters = server.SHARNESS_ADAPTERS;
  const path = adapters.includes("mcp") ? "/mcp" : "/pap/messages";
  const app = yield* adaptersApp(server, conversations);
  yield* bind(app, host, port);
  yield* Console.log(
    `sharnessd listening on http://${host}:${port}${path} (package ${packageJson.version}, directory revision ${revision})`,
  );
});

/**
 * The application that serves each adapter in `SHARNESS_ADAPTERS`. Each
 * adapter reads its own variables. The PAP routes are answered before MCP's
 * checks of the request's host and body.
 */
function adaptersApp(server: ServerVariables, conversations: Conversations) {
  return Effect.gen(function* () {
    const { skill } = yield* ServerNorms;
    const adapters = server.SHARNESS_ADAPTERS;
    const app = express();
    if (adapters.includes("pap")) {
      yield* mountServerEndpoint(app, conversations);
    }
    if (adapters.includes("pap-client-agents")) {
      if (!adapters.includes("mcp")) {
        return yield* Effect.fail(
          "Add mcp to SHARNESS_ADAPTERS: pap-client-agents serves the Client Agents of an MCP Server Agent.",
        );
      }
      const direct = yield* papClientAgentsSetting;
      const options = { conversations, skill, ...direct };
      mountClientAgentEndpoints(app, yield* clientAgentEndpoints(options));
    }
    if (adapters.includes("mcp")) {
      const address = {
        host: server.SHARNESS_HOST,
        port: server.SHARNESS_PORT,
      };
      app.use(yield* mcpApp({ ...address, skill }, conversations));
    }
    return app;
  });
}

const bind = Effect.fn("bind")(function* (
  app: Pick<Express, "listen">,
  host: string,
  port: number,
) {
  yield* Effect.async<undefined, string>((resume) => {
    app.listen(port, host, (error) => {
      if (error === undefined) {
        resume(Effect.succeed(undefined));
        return;
      }
      const failure = Effect.fail(
        `The server could not listen on ${host}:${port}. Stop the process that uses the port, or set SHARNESS_PORT to another port.`,
      );
      resume(failure);
    });
  });
});

/**
 * Exports spans over OTLP/HTTP when `OTEL_EXPORTER_OTLP_ENDPOINT` is set,
 * and does nothing otherwise. The service name is `OTEL_SERVICE_NAME`, or
 * `sharnessd` if that is unset. OpenTelemetry reads its other settings from
 * the standard `OTEL_*` variables.
 */
const spanExport = Layer.unwrapEffect(
  Effect.gen(function* () {
    const endpoint = yield* Config.option(
      Config.nonEmptyString("OTEL_EXPORTER_OTLP_ENDPOINT"),
    );
    if (Option.isNone(endpoint)) {
      return Layer.empty;
    }
    const serviceName = yield* Config.nonEmptyString("OTEL_SERVICE_NAME").pipe(
      Config.withDefault("sharnessd"),
    );
    const tracing = NodeSdk.layer(() => {
      const exporter = new OTLPTraceExporter();
      return {
        resource: { serviceName, serviceVersion: packageJson.version },
        spanProcessor: new BatchSpanProcessor(exporter),
      };
    });
    return tracing.pipe(Layer.discard, Layer.provide(exportDiagnostics));
  }).pipe(Effect.orDie),
);

/**
 * Sends OpenTelemetry's own warnings and errors to standard error. The
 * logger is global to the process and stays installed after export stops.
 */
const exportDiagnostics = Layer.effectDiscard(
  Effect.sync(() =>
    diag.setLogger(new DiagConsoleLogger(), {
      logLevel: DiagLogLevel.WARN,
      suppressOverrideMessage: true,
    }),
  ),
);

/** Prints `line` to standard error and sets the exit status to 1. */
const exitUnsuccessfully = Effect.fnUntraced(function* (line: string) {
  yield* Console.error(line);
  process.exitCode = 1;
});

main();
