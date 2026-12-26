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
  Effect,
  Fiber,
  Layer,
  Option,
  Order,
} from "effect";
import express, { type Express } from "express";
import { basename, join, resolve } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { mcpApp } from "./adapters/mcp/index.js";
import {
  mountClientAgents,
  mountServerEndpoint,
} from "./adapters/pap/index.js";
import { type Conversations, createConversations } from "./conversations.js";
import { createEventStore, databaseLayer } from "./database.js";
import { decisionConfig } from "./decision-provider.js";
import { textRuleCheck } from "./firewall.js";
import { monitoringConfig, startMonitoring } from "./monitoring/index.js";
import { type NormsSkill, normsSkill, serverNorms } from "./norms/index.js";

/** The usage text, which says where the configuration is described. */
const HELP_MESSAGE = [
  "Usage: sharnessd [--help]",
  "",
  "The server reads its configuration from SHARNESS_* environment variables.",
  "skills/setup/references/configuration.md in this package describes it.",
].join("\n");

/** The files of a server's directory: the text of each norm file and signature file by its name, and the revision. */
interface Directory {
  readonly norms: ReadonlyMap<string, string>;
  readonly signatures: ReadonlyMap<string, string>;
  readonly revision: string;
}

const NO_DIRECTORY: Directory = {
  norms: new Map(),
  signatures: new Map(),
  revision: "unknown",
};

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
 * What every server reads.
 *
 * @category Server variables
 */
type ServerVariables = Config.Config.Success<typeof serverEnvironment>;

/** Runs the command line, and prints an expected startup failure as one line. */
function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    const serving = serve().pipe(Effect.catchAll(exitUnsuccessfully));
    NodeRuntime.runMain(serving);
  } else if (args.length === 1 && args[0] === "--help") {
    NodeRuntime.runMain(Console.log(HELP_MESSAGE));
  } else {
    NodeRuntime.runMain(exitUnsuccessfully(HELP_MESSAGE));
  }
}

/** Starts the server and runs until the process is stopped. Fails with what to fix if startup fails. */
function serve() {
  return Effect.gen(function* () {
    const server: ServerVariables = yield* serverEnvironment;
    const adapters = server.SHARNESS_ADAPTERS;
    if (adapters.includes("pap-client-agents") && !adapters.includes("mcp")) {
      return yield* Effect.fail(
        "Add mcp to SHARNESS_ADAPTERS: pap-client-agents serves the Client Agents of an MCP Server Agent.",
      );
    }
    const path = server.SHARNESS_DIRECTORY;
    const directory =
      path === undefined ? NO_DIRECTORY : yield* readDirectory(resolve(path));
    const norms = yield* serverNorms(directory.norms);
    const decisions = yield* decisionConfig;
    const monitoring = yield* monitoringConfig(
      norms,
      directory.signatures,
      decisions,
    );

    const database = yield* Layer.build(databaseLayer);
    const store = yield* Effect.provide(createEventStore(), database);
    const rules = [yield* textRuleCheck(decisions)];
    const conversations = yield* createConversations(store, norms, rules);
    const serving = serveAdapters(server, conversations, {
      skill: normsSkill(norms),
      revision: directory.revision,
    });
    yield* Effect.provide(serving, database);
    if (monitoring === undefined) {
      return yield* Effect.never;
    }
    // HTTP is served in the background, and monitoring keeps the process running.
    return yield* Fiber.join(yield* startMonitoring(store, norms, monitoring));
  }).pipe(
    Effect.mapError(startupMessage),
    Effect.scoped,
    Effect.withSpan("serve"),
    Effect.provide(NodeFileSystem.layer),
    Effect.provide(spanExport),
  );
}

/** What to fix: the problem `error` describes, or the variables to set or correct. */
function startupMessage(error: string | ConfigError.ConfigError) {
  return ConfigError.isConfigError(error) ? problemsIn(error).join(" ") : error;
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

/**
 * Reads the text of each norm file in `norms` and each signature file in
 * `signatures` by its name, and the revision in `REVISION`, which whoever
 * publishes the directory writes.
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
  const contents: Directory = {
    norms: yield* readFiles(directory, "norms", ".lisp"),
    signatures: yield* readFiles(directory, "signatures", ".json"),
    revision: revision === "" ? NO_DIRECTORY.revision : revision,
  };
  return contents;
});

/**
 * The text of each file with the extension directly inside the directory's
 * folder, by its name without the extension, in name order. Empty if there
 * is no such folder.
 */
function readFiles(directory: string, name: string, extension: string) {
  const folder = join(directory, name);
  return Effect.gen(function* () {
    const filesystem = yield* FileSystem.FileSystem;
    const texts = new Map<string, string>();
    if (!(yield* filesystem.exists(folder))) {
      return texts;
    }
    const files = yield* filesystem.readDirectory(folder);
    const named = files.filter((file) => file.endsWith(extension));
    named.sort(Order.string);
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

/**
 * Serves each adapter in `SHARNESS_ADAPTERS` on the server's host and port,
 * and logs where. Each adapter reads its own variables. The PAP routes are
 * answered before MCP's checks of the request's host and body.
 */
const serveAdapters = Effect.fn("serveAdapters")(function* (
  server: ServerVariables,
  conversations: Conversations,
  {
    skill,
    revision,
  }: { readonly skill: NormsSkill; readonly revision: string },
) {
  const host = server.SHARNESS_HOST;
  const port = server.SHARNESS_PORT;
  const adapters = server.SHARNESS_ADAPTERS;
  const app = express();
  if (adapters.includes("pap")) {
    yield* mountServerEndpoint(app, conversations);
  }
  if (adapters.includes("pap-client-agents")) {
    yield* mountClientAgents(app, conversations, skill);
  }
  if (adapters.includes("mcp")) {
    app.use(yield* mcpApp({ host, port, skill }, conversations));
  }
  yield* bind(app, host, port);
  const path = adapters.includes("mcp") ? "/mcp" : "/pap/messages";
  yield* Console.log(
    `sharnessd listening on http://${host}:${port}${path} (package ${packageJson.version}, directory revision ${revision})`,
  );
});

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
 * `sharnessd` if that is unset. OpenTelemetry reads the rest of its configuration from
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
