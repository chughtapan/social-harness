#!/usr/bin/env node
/**
 * @file The `sharness` executable. It starts the server its environment and
 * directory describe, and exports its spans.
 *
 * With no arguments it serves until stopped. `validate-config` says whether
 * a server would start, without serving: on the directory it is given, or
 * with no directory on the server variables and the directory they name.
 * `--help` prints the usage. Arguments it cannot read print what is wrong
 * and exit with status 1. An expected startup failure prints one line and
 * exits with status 1.
 */
import { Args, Command } from "@effect/cli";
import * as NodeSdk from "@effect/opentelemetry/NodeSdk";
import {
  NodeContext,
  NodeFileSystem,
  NodeRuntime,
} from "@effect/platform-node";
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
} from "effect";
import { resolve } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { databaseLayer } from "./database.js";
import {
  directoryConfig,
  readDirectory,
  serve,
  serverConfig,
} from "./server.js";

const validateConfig = Command.make(
  "validate-config",
  { directory: Args.optional(Args.directory({ name: "directory" })) },
  ({ directory }) =>
    validate(Option.getOrUndefined(directory)).pipe(
      Effect.catchAll(exitUnsuccessfully),
    ),
).pipe(
  Command.withDescription(
    [
      "Says whether a server would start on a directory's norms and signatures.",
      "With no directory it reads the server variables and the directory they name.",
      "It does not read the adapter or database variables.",
    ].join(" "),
  ),
);

const sharness = Command.make("sharness", {}, () =>
  run().pipe(Effect.catchAll(exitUnsuccessfully)),
).pipe(
  Command.withDescription(
    [
      "Serves until stopped.",
      "The server reads its configuration from SHARNESS_* environment variables.",
      "skills/setup/references/configuration.md in this package describes it.",
    ].join(" "),
  ),
  Command.withSubcommands([validateConfig]),
);

/** Runs the command line. The command-line parser prints what is wrong with the arguments. */
function main() {
  const cli = Command.run(sharness, {
    name: "sharness",
    version: packageJson.version,
  });
  cli(process.argv).pipe(
    Effect.catchAll(() => exitWithStatus(1)),
    Effect.provide(NodeContext.layer),
    NodeRuntime.runMain,
  );
}

/**
 * Prints the norms and signatures a server would run from the directory at
 * `path`, or with no path from the directory the server variables name. Fails
 * with what to fix if it would not start on them.
 */
function validate(path?: string) {
  return Effect.gen(function* () {
    const directory =
      path === undefined
        ? (yield* serverConfig).directory
        : yield* readDirectory(resolve(path));
    const { norms } = yield* directoryConfig(directory);
    const published = norms.map((norm) => norm.name).join(", ");
    const signatures = [...directory.signatures.keys()].join(", ") || "none";
    yield* Console.log(`norms: ${published}\nsignatures: ${signatures}`);
  }).pipe(Effect.mapError(startupMessage));
}

/** Starts the server and runs until the process is stopped. Fails with what to fix if startup fails. */
function run() {
  return Effect.gen(function* () {
    const config = yield* serverConfig;
    const server = yield* serve({ ...config, database: databaseLayer });
    // HTTP is served in the background, and monitoring keeps the process running.
    return yield* server.monitoring === undefined
      ? Effect.never
      : Fiber.join(server.monitoring);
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
 * Exports spans over OTLP/HTTP when `OTEL_EXPORTER_OTLP_ENDPOINT` is set,
 * and does nothing otherwise. The service name is `OTEL_SERVICE_NAME`, or
 * `sharness` if that is unset. OpenTelemetry reads the rest of its configuration from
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
      Config.withDefault("sharness"),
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
  yield* exitWithStatus(1);
});

/** Sets the status the process exits with. */
function exitWithStatus(status: number) {
  return Effect.sync(() => {
    process.exitCode = status;
  });
}

main();
