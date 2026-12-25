#!/usr/bin/env node
/**
 * @file The `sharnessd` executable. It reads its environment, opens the
 * conversations with their firewall, serves the configured
 * adapters over HTTP, and runs monitoring.
 *
 * With no arguments it serves until stopped. `--help` prints the usage. Any
 * other arguments print the usage to standard error and exit with status 1.
 * An expected startup failure prints one line and exits with status 1.
 *
 * Start at {@link main}.
 */
import * as NodeSdk from "@effect/opentelemetry/NodeSdk";
import { NodeFileSystem, NodeRuntime } from "@effect/platform-node";
import { diag, DiagConsoleLogger, DiagLogLevel } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { Config, Console, Effect, Layer, Option } from "effect";
import express, { type Express } from "express";
import packageJson from "../package.json" with { type: "json" };
import { mcpApp } from "./adapters/mcp/index.js";
import {
  clientAgentEndpoints,
  mountClientAgentEndpoints,
  mountServerEndpoint,
  papDirectSetting,
} from "./adapters/pap/index.js";
import { type Conversations, openConversations } from "./conversations.js";
import { openEvents, type Store } from "./database.js";
import { jevClient, makeDecisionProvider } from "./decision-provider.js";
import { textRuleCheck } from "./firewall.js";
import { openMonitoring } from "./monitoring/index.js";
import {
  type DecisionProviderSettings,
  Settings,
  type SettingsError,
  settingsError,
  settingsLayer,
  startupError,
} from "./settings.js";

/** Runs the command line, and prints an expected startup failure as one line. */
function main() {
  const args = process.argv.slice(2);
  const command = runCommand(args).pipe(
    Effect.catchTag("SettingsError", ({ message }) =>
      exitUnsuccessfully(message),
    ),
  );
  NodeRuntime.runMain(command);
}

/** Runs what the command line asks for. */
function runCommand(
  args: readonly string[],
): Effect.Effect<void, SettingsError> {
  if (args.length === 1 && args[0] === "--help") {
    return Console.log(HELP_MESSAGE);
  }
  if (args.length === 0) {
    return serve();
  }
  return exitUnsuccessfully(HELP_MESSAGE);
}

/** The usage text, which lists the environment variables the server reads. */
const HELP_MESSAGE = [
  "Usage: sharnessd [--help]",
  "",
  "SHARNESS_HOST, SHARNESS_PORT: address and port to listen on",
  "SHARNESS_DATABASE_URL: PostgreSQL connection URL",
  "SHARNESS_ADAPTERS: mcp, pap and pap-direct, separated by commas",
  "SHARNESS_DIRECTORY: directory of norms and signatures",
  "SHARNESS_MCP_*, SHARNESS_PAP_*, SHARNESS_PAP_DIRECT_*: what each adapter reads",
  "SHARNESS_DECISION_PROVIDER_*: the provider that judges described fields",
  "Standard OTEL_* variables configure telemetry.",
].join("\n");

/** Starts the server and runs until the process is stopped. Fails if startup fails. */
function serve() {
  return Effect.gen(function* () {
    const { databaseUrl, norms } = yield* Settings;
    const store = yield* Effect.mapError(
      openEvents(databaseUrl),
      databaseUnavailable,
    );
    const rules = yield* firewallRules();
    const conversations = yield* openConversations(
      store,
      norms.published,
      rules,
    );
    const monitoring = yield* prepareMonitoring(store);

    // HTTP is served in the background, and monitoring keeps the process running.
    yield* serveAdapters(conversations);
    return yield* monitoring;
  }).pipe(
    Effect.scoped,
    Effect.withSpan("serve"),
    Effect.provide(Layer.provide(settingsLayer, NodeFileSystem.layer)),
    Effect.provide(spanExport),
  );
}

function databaseUnavailable() {
  return settingsError(
    "Could not open PostgreSQL. Check SHARNESS_DATABASE_URL.",
  );
}

/** The rule that has the decision provider judge the fields the norms describe, if any does. */
const firewallRules = Effect.fnUntraced(function* () {
  const { norms, decisionProvider } = yield* Settings;
  if (decisionProvider === undefined || !norms.hasTextRules) {
    return [];
  }
  const settings = withProvider(decisionProvider);
  return [yield* textRuleCheck(norms.textRulesFor, settings)];
});

/** Returns the monitoring to run once the server is listening. With no signatures it only waits. */
const prepareMonitoring = Effect.fnUntraced(function* (store: Store) {
  const { norms, inferredNorms, signatures, decisionProvider } =
    yield* Settings;
  if (signatures === undefined) {
    return Effect.never;
  }
  const typeInference =
    decisionProvider && inferredNorms
      ? { ...withProvider(decisionProvider), norms: inferredNorms.published }
      : undefined;
  return yield* Effect.mapError(
    openMonitoring(store, norms.published, signatures, typeInference),
    databaseUnavailable,
  );
});

/** The decision provider's settings with the provider they configure. */
function withProvider(settings: DecisionProviderSettings) {
  const client = jevClient(settings.key, settings);
  return { ...settings, provider: makeDecisionProvider(client) };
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
const adaptersApp = Effect.fnUntraced(function* (conversations: Conversations) {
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
}, Effect.mapError(startupError));

/** Serves the PAP endpoints for the Client Agents of an MCP Server Agent. */
const mountDirectEndpoints = Effect.fnUntraced(function* (
  app: Express,
  conversations: Conversations,
) {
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
