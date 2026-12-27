#!/usr/bin/env node
/** @file The sharness CLI validates configuration or runs the server. */
import { Args, Command } from "@effect/cli";
import * as NodeSdk from "@effect/opentelemetry/NodeSdk";
import {
  NodeContext,
  NodeFileSystem,
  NodeRuntime,
} from "@effect/platform-node";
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
import { serve, serverConfig, validateConfig } from "./server.js";
import { databaseLayer } from "./storage.js";

const validateConfigCommand = Command.make(
  "validate-config",
  { directory: Args.optional(Args.directory({ name: "directory" })) },
  ({ directory }) =>
    validate(directory).pipe(Effect.catchAll(exitUnsuccessfully)),
).pipe(Command.withDescription("Validates if a configuration is correct."));

const sharness = Command.make("sharness", {}, () =>
  run().pipe(Effect.catchAll(exitUnsuccessfully)),
).pipe(
  Command.withDescription(
    [
      "The server reads its configuration from SHARNESS_* environment variables.",
      "skills/setup/references/configuration.md in this package describes it.",
    ].join(" "),
  ),
  Command.withSubcommands([validateConfigCommand]),
);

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

function validate(path: Option.Option<string>) {
  return Effect.gen(function* () {
    const { norms, signatures } = yield* validateConfig(path);
    yield* Console.log(`norms: ${norms.join(", ")}`);
    yield* Console.log(`signatures: ${signatures.join(", ") || "none"}`);
  }).pipe(
    Effect.mapError(startupMessage),
    Effect.provide(NodeFileSystem.layer),
  );
}

function run() {
  return Effect.gen(function* () {
    const config = yield* serverConfig;
    const server = yield* serve({ ...config, database: databaseLayer });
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

function startupMessage(error: string | ConfigError.ConfigError) {
  return ConfigError.isConfigError(error) ? problemsIn(error).join(" ") : error;
}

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

/** Exports spans and metrics over OTLP/HTTP when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. */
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

    const telemetry = NodeSdk.layer(() => {
      const spanExporter = new OTLPTraceExporter();
      const metricExporter = new OTLPMetricExporter();
      return {
        resource: { serviceName, serviceVersion: packageJson.version },
        spanProcessor: new BatchSpanProcessor(spanExporter),
        metricReader: new PeriodicExportingMetricReader({
          exporter: metricExporter,
        }),
      };
    });
    return telemetry.pipe(Layer.discard, Layer.provide(exportDiagnostics));
  }).pipe(Effect.orDie),
);

/** OpenTelemetry keeps this process-wide logger after export stops. */
const exportDiagnostics = Layer.effectDiscard(
  Effect.sync(() =>
    diag.setLogger(new DiagConsoleLogger(), {
      logLevel: DiagLogLevel.WARN,
      suppressOverrideMessage: true,
    }),
  ),
);

const exitUnsuccessfully = Effect.fnUntraced(function* (line: string) {
  yield* Console.error(line);
  yield* exitWithStatus(1);
});

function exitWithStatus(status: number) {
  return Effect.sync(() => {
    process.exitCode = status;
  });
}

main();
