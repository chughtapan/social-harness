#!/usr/bin/env node
/**
 * @file The `sharness` executable. It starts the server its environment and
 * directory describe, and exports its spans and metrics.
 *
 * With no arguments it serves until stopped. `--help` prints the usage. Any
 * other arguments print the usage to standard error and exit with status 1.
 * An expected startup failure prints one line and exits with status 1.
 */
import * as NodeSdk from "@effect/opentelemetry/NodeSdk";
import { NodeFileSystem, NodeRuntime } from "@effect/platform-node";
import { diag, DiagConsoleLogger, DiagLogLevel } from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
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
import packageJson from "../package.json" with { type: "json" };
import { databaseLayer } from "./database.js";
import { serve, serverConfig } from "./server.js";

/** The usage text, which says where the configuration is described. */
const HELP_MESSAGE = [
  "Usage: sharness [--help]",
  "",
  "The server reads its configuration from SHARNESS_* environment variables.",
  "skills/setup/references/configuration.md in this package describes it.",
].join("\n");

/** Runs the command line, and prints an expected startup failure as one line. */
function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    const serving = run().pipe(Effect.catchAll(exitUnsuccessfully));
    NodeRuntime.runMain(serving);
  } else if (args.length === 1 && args[0] === "--help") {
    NodeRuntime.runMain(Console.log(HELP_MESSAGE));
  } else {
    NodeRuntime.runMain(exitUnsuccessfully(HELP_MESSAGE));
  }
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
    Effect.provide(telemetryExport),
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
 * Exports spans and metrics over OTLP/HTTP when `OTEL_EXPORTER_OTLP_ENDPOINT`
 * is set, and does nothing otherwise. The service name is `OTEL_SERVICE_NAME`,
 * or `sharness` if that is unset. OpenTelemetry reads the rest of its
 * configuration from the standard `OTEL_*` variables.
 */
const telemetryExport = Layer.unwrapEffect(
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
    // The metrics SDK leaves this variable to the application.
    const exportIntervalMillis = yield* Config.integer(
      "OTEL_METRIC_EXPORT_INTERVAL",
    ).pipe(Config.withDefault(60_000));
    const telemetry = NodeSdk.layer(() => {
      const spanExporter = new OTLPTraceExporter();
      const metricExporter = new OTLPMetricExporter();
      return {
        resource: { serviceName, serviceVersion: packageJson.version },
        spanProcessor: new BatchSpanProcessor(spanExporter),
        metricReader: new PeriodicExportingMetricReader({
          exporter: metricExporter,
          exportIntervalMillis,
        }),
      };
    });
    return telemetry.pipe(Layer.discard, Layer.provide(exportDiagnostics));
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
