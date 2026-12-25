#!/usr/bin/env node
/**
 * @file The `sharnessd` executable. It reads its environment, opens the
 * conversations with their firewall, serves the configured
 * adapters over HTTP, and runs monitoring.
 *
 * With no arguments it serves until stopped. `--help` prints the usage. Any
 * other arguments print the usage to standard error and exit with status 1.
 * An expected startup failure prints one line and exits with status 1.
 */
import * as NodeSdk from "@effect/opentelemetry/NodeSdk";
import { NodeFileSystem, NodeRuntime } from "@effect/platform-node";
import { diag, DiagConsoleLogger, DiagLogLevel } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { Config, Console, Effect, Fiber, Layer, Option } from "effect";
import express, { type Express } from "express";
import packageJson from "../package.json" with { type: "json" };
import { mcpApp } from "./adapters/mcp/index.js";
import {
  clientAgentEndpoints,
  mountClientAgentEndpoints,
  mountServerEndpoint,
  papDirectSetting,
} from "./adapters/pap/index.js";
import { type Conversations, createConversations } from "./conversations.js";
import {
  createEventStore,
  databaseConnections,
  type EventStore,
} from "./database.js";
import { jevClient, makeDecisionProvider } from "./decision-provider.js";
import { textRuleCheck } from "./firewall.js";
import { startMonitoring } from "./monitoring/index.js";
import {
  Settings,
  type SettingsError,
  settingsError,
  settingsLayer,
  startupError,
} from "./settings.js";

/** The usage text, which says where the settings are described. */
const HELP_MESSAGE = [
  "Usage: sharnessd [--help]",
  "",
  "The server reads its settings from SHARNESS_* environment variables.",
  "skills/setup/references/settings.md in this package describes them.",
].join("\n");

/** Runs the command line, and prints an expected startup failure as one line. */
function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    const serving = serve().pipe(
      Effect.catchTag("SettingsError", ({ message }) =>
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
    const { norms } = yield* Settings;
    const store = yield* Effect.mapError(
      createEventStore(),
      databaseUnavailable,
    );
    const rules = yield* firewallRules();
    const conversations = yield* createConversations(
      store,
      norms.published,
      rules,
    );
    const monitoring = yield* monitorEvents(store);

    // HTTP is served in the background, and monitoring keeps the process running.
    yield* serveAdapters(conversations);
    return yield* monitoring;
  }).pipe(
    Effect.scoped,
    Effect.withSpan("serve"),
    Effect.provide(database),
    Effect.provide(Layer.provide(settingsLayer, NodeFileSystem.layer)),
    Effect.provide(spanExport),
  );
}

/** Connects to the database the settings name. The event store and the adapters share the connections. */
const database = Layer.unwrapEffect(
  Effect.map(Settings, ({ databaseUrl }) => databaseConnections(databaseUrl)),
).pipe(Layer.mapError(databaseUnavailable));

function databaseUnavailable() {
  return settingsError(
    "Could not open PostgreSQL. Check SHARNESS_DATABASE_URL.",
  );
}

/** The rule that has the decision provider judge the fields the norms describe, if any does. */
function firewallRules() {
  return Effect.gen(function* () {
    const { norms } = yield* Settings;
    const settings = yield* decisionProvider();
    if (settings === undefined || !norms.hasTextRules) {
      return [];
    }
    return [yield* textRuleCheck(settings)];
  });
}

/** Starts monitoring, and returns an effect that waits for it. Without signatures the effect only waits. */
function monitorEvents(store: EventStore) {
  return Effect.gen(function* () {
    const { norms, signatures, inferMessageTypes } = yield* Settings;
    if (signatures === undefined) {
      return Effect.never;
    }
    const provider = yield* decisionProvider();
    const typeInference = inferMessageTypes ? provider : undefined;
    const monitoring = yield* Effect.mapError(
      startMonitoring(store, norms.published, signatures, typeInference),
      databaseUnavailable,
    );
    return Fiber.join(monitoring);
  });
}

/** The decision provider with its settings, if they are set. */
function decisionProvider() {
  return Effect.map(Settings, ({ decisionProvider: settings }) => {
    if (settings === undefined) {
      return undefined;
    }
    const client = jevClient(settings.key, settings);
    return { ...settings, provider: makeDecisionProvider(client) };
  });
}

/** Listens on the settings' host and port, and logs where. */
const serveAdapters = Effect.fn("serveAdapters")(function* (
  conversations: Conversations,
) {
  const { host, port, adapters, revision = "unknown" } = yield* Settings;
  const path = adapters.includes("mcp") ? "/mcp" : "/pap/messages";
  const app = yield* adaptersApp(conversations);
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
function adaptersApp(conversations: Conversations) {
  return Effect.gen(function* () {
    const { host, port, norms, adapters } = yield* Settings;
    const app = express();
    if (adapters.includes("pap")) {
      yield* mountServerEndpoint(app, conversations);
    }
    if (adapters.includes("pap-direct")) {
      yield* mountDirectEndpoints(app, conversations);
    }
    if (adapters.includes("mcp")) {
      app.use(yield* mcpApp({ host, port, norms }, conversations));
    }
    return app;
  }).pipe(Effect.mapError(startupError));
}

/** Serves the PAP endpoints for the Client Agents of an MCP Server Agent. */
function mountDirectEndpoints(app: Express, conversations: Conversations) {
  return Effect.gen(function* () {
    const { norms, adapters } = yield* Settings;
    if (!adapters.includes("mcp")) {
      return yield* Effect.fail(
        "Add mcp to SHARNESS_ADAPTERS: pap-direct serves the Client Agents of an MCP Server Agent.",
      );
    }
    const direct = yield* papDirectSetting;
    const options = { conversations, norms, ...direct };
    mountClientAgentEndpoints(app, yield* clientAgentEndpoints(options));
  });
}

const bind = Effect.fn("bind")(function* (
  app: Pick<Express, "listen">,
  host: string,
  port: number,
) {
  yield* Effect.async<undefined, SettingsError>((resume) => {
    app.listen(port, host, (error) => {
      if (error === undefined) {
        resume(Effect.succeed(undefined));
        return;
      }
      const failure = settingsError(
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
