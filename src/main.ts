#!/usr/bin/env node
/**
 * @file The `sharnessd` executable. It reads the settings file, compiles the
 * norms, opens the conversations with their firewall, serves the configured
 * adapters over HTTP, and runs monitoring.
 *
 * With no arguments it serves until stopped. `--help` prints the usage. Any
 * other arguments print the usage to standard error and exit with status 1.
 * An expected startup failure prints one line and exits with status 1.
 */
import type { ErrorRequestHandler } from "express";
import * as NodeSdk from "@effect/opentelemetry/NodeSdk";
import { FileSystem } from "@effect/platform";
import { NodeFileSystem, NodeRuntime } from "@effect/platform-node";
import {
  createMcpExpressApp,
  requireBearerAuth,
} from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { diag, DiagConsoleLogger, DiagLogLevel } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import {
  Config,
  Console,
  Data,
  Effect,
  Layer,
  Option,
  Order,
  Schema,
} from "effect";
import { dirname, join, resolve } from "node:path";
import {
  authenticationSetting,
  mcpAuthentication,
} from "./adapters/mcp/authentication.js";
import {
  type McpHandler,
  mcpHandler,
  packageVersion,
} from "./adapters/mcp/index.js";
import {
  type ClientAgentEndpoints,
  clientAgentEndpoints,
  clientAgentEndpointsSetting,
  serverEndpoint,
} from "./adapters/pap/index.js";
import { openConversations } from "./conversations.js";
import { openEvents } from "./database.js";
import { jevClient, makeDecisionProvider } from "./decision-provider.js";
import { textRuleCheck } from "./firewall.js";
import { monitor, monitoringSetting } from "./monitoring/index.js";
import { compileNorms, messageNorm } from "./norms/index.js";

/** A startup failure. Its message says what to fix and never contains a credential. */
class SettingsError extends Data.TaggedError("SettingsError")<{
  readonly message: string;
}> {}

const settingsError = (message: string) => new SettingsError({ message });

const decisionProviderSetting = Schema.Struct({
  model: Schema.NonEmptyTrimmedString,
  minimumProbability: Schema.optional(
    Schema.Number.pipe(Schema.between(0.5, 1)),
  ),
  timeoutMilliseconds: Schema.optionalWith(Schema.Positive.pipe(Schema.int()), {
    default: () => 15_000,
  }),
  maximumConcurrentChecks: Schema.optional(
    Schema.Int.pipe(Schema.between(1, 32)),
  ),
});

const common = {
  port: Schema.Int.pipe(Schema.between(1, 65535)),
  host: Schema.NonEmptyString,
  normsDirectory: Schema.optional(Schema.NonEmptyString),
  decisionProvider: Schema.optional(decisionProviderSetting),
  monitoring: Schema.optional(monitoringSetting),
};

/** The settings that serve `POST /pap/messages` alone. */
const papServerSettings = Schema.Struct({
  ...common,
  adapters: Schema.Struct({ pap: Schema.Struct({}) }),
});

/** The settings that serve MCP, and the PAP endpoints for Client Agents if `poppy` is set. */
const mcpSettings = Schema.Struct({
  ...common,
  authentication: authenticationSetting,
  serverAgent: Schema.Struct({
    subject: Schema.NonEmptyString,
  }),
  poppy: Schema.optional(clientAgentEndpointsSetting),
});

/** Reads and compiles the directory’s `.lisp` files in file name order. */
const normsIn = Effect.fn("normsIn")(function* (directory: string) {
  const filesystem = yield* FileSystem.FileSystem;
  return yield* filesystem.readDirectory(directory).pipe(
    Effect.flatMap((files) =>
      Effect.forEach(
        files.filter((file) => file.endsWith(".lisp")).sort(Order.string),
        (file) => filesystem.readFileString(join(directory, file)),
        { concurrency: 1 },
      ),
    ),
    Effect.mapError(({ message }) => message),
    Effect.flatMap(compileNorms),
    Effect.mapError((reason) =>
      settingsError(`The norms directory is invalid: ${reason}`),
    ),
  );
});

/**
 * Reads the settings file and returns the settings with the norms compiled
 * and the decision provider built.
 *
 * `normsDirectory` is resolved relative to the settings file, not the
 * working directory. The provider's key comes from the environment variable
 * `SHARNESS_DECISION_PROVIDER_KEY`.
 */
const loadSettings = Effect.fn("loadSettings")(function* () {
  const settingsPath = yield* Config.string("SHARNESS_CONFIG_FILE").pipe(
    Effect.mapError(() =>
      settingsError("Set SHARNESS_CONFIG_FILE to the server settings file"),
    ),
  );
  const filesystem = yield* FileSystem.FileSystem;
  const file = yield* filesystem.readFileString(settingsPath).pipe(
    Effect.flatMap(
      Schema.decodeUnknown(
        Schema.parseJson(Schema.Union(papServerSettings, mcpSettings)),
        {
          onExcessProperty: "error",
        },
      ),
    ),
    Effect.mapError(() =>
      settingsError("The server settings file is unreadable or invalid"),
    ),
  );
  const { normsDirectory, decisionProvider: setting, ...options } = file;
  const directory =
    normsDirectory === undefined
      ? undefined
      : resolve(dirname(settingsPath), normsDirectory);
  const norms =
    directory === undefined ? messageNorm : yield* normsIn(directory);
  if (norms.hasTextRules && setting === undefined) {
    return yield* settingsError(
      "The norms describe message fields. Configure a decisionProvider to judge them.",
    );
  }
  const client =
    setting === undefined
      ? undefined
      : jevClient(
          yield* Config.redacted(
            Config.nonEmptyString("SHARNESS_DECISION_PROVIDER_KEY"),
          ).pipe(
            Effect.mapError(() =>
              settingsError(
                "The settings name a decisionProvider: set SHARNESS_DECISION_PROVIDER_KEY to its key",
              ),
            ),
          ),
          setting,
        );
  return {
    ...options,
    norms,
    provider: client && makeDecisionProvider(client),
    minimumProbability: setting?.minimumProbability,
    maximumConcurrentChecks: setting?.maximumConcurrentChecks,
  };
});

const bind = Effect.fn("bind")(function* (
  app: ReturnType<typeof createMcpExpressApp>,
  host: string,
  port: number,
) {
  yield* Effect.async<undefined, SettingsError>((resume) => {
    app.listen(port, host, (failed) => {
      resume(
        failed === undefined
          ? Effect.succeed(undefined)
          : settingsError(
              `The server could not listen on ${host}:${port}. Stop the process that uses the port, or set another port.`,
            ),
      );
    });
  });
});

/**
 * Serves MCP behind the configured verifier, and publishes issuer metadata
 * when available. Serves the PAP endpoint too when the settings have one:
 * the requests at its paths, which its own public host may address.
 */
const listen = Effect.fn("listen")(function* (
  { host, port, poppy }: typeof mcpSettings.Type,
  {
    resource,
    bearerAuth,
    metadataRouter,
  }: Effect.Effect.Success<ReturnType<typeof mcpAuthentication>>,
  handlers: {
    readonly mcp: McpHandler;
    readonly pap?: ClientAgentEndpoints;
  },
) {
  const app = createMcpExpressApp({
    host,
    allowedHosts: [
      resource.hostname,
      ...(poppy === undefined ? [] : [poppy.url.hostname]),
    ],
    allowedOrigins: [resource.hostname],
  });
  if (metadataRouter !== undefined) {
    app.use(metadataRouter);
  }
  const node = toNodeHandler(handlers.mcp);
  app.all("/mcp", requireBearerAuth(bearerAuth), (request, response) =>
    node(request, response, request.body),
  );
  if (handlers.pap !== undefined) {
    const { paths } = handlers.pap;
    const answer = toNodeHandler(handlers.pap);
    for (const path of paths) {
      app.all(`${path}{/*rest}`, (request, response) =>
        answer(request, response, request.body),
      );
    }
    app.use(unreadableBody(paths));
  }
  yield* bind(app, host, port);
});

/**
 * Answers a request under one of `paths` whose body the JSON parser refused
 * with Poppy's `invalid_request`, instead of the framework's HTML page.
 * Express takes a handler of four parameters for an error handler.
 */
function unreadableBody(paths: readonly string[]): ErrorRequestHandler {
  return (error: unknown, request, response, next) => {
    if (
      paths.some((path) => request.path.startsWith(path)) &&
      isUnparsedJson(error)
    ) {
      response.status(400).json({
        error: "invalid_request",
        error_description: "The body is not JSON.",
      });
    } else {
      next(error);
    }
  };
}

/** Whether an error is the JSON parser's refusal of a request body. */
function isUnparsedJson(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    error.type === "entity.parse.failed"
  );
}

/** The usage text, which lists the environment variables the server reads. */
const HELP_MESSAGE = [
  "Usage: sharnessd [--help]",
  "",
  "SHARNESS_CONFIG_FILE: JSON server settings file",
  "SHARNESS_API_KEY: bearer key for the PAP server integration",
  "SHARNESS_DATABASE_URL: PostgreSQL connection URL",
  "SHARNESS_DECISION_PROVIDER_KEY: API key of the decision provider the settings name",
  "Standard OTEL_* variables configure telemetry.",
].join("\n");

/** Printed when startup fails for a reason that has no message of its own. */
const UNEXPLAINED_FAILURE =
  "The server could not start. Check SHARNESS_CONFIG_FILE and SHARNESS_DATABASE_URL; run sharnessd --help for what each names.";

/** Prints `line` to standard error and sets the exit status to 1. */
const exitUnsuccessfully = (line: string) =>
  Console.error(line).pipe(
    Effect.andThen(
      Effect.sync(() => {
        process.exitCode = 1;
      }),
    ),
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
    return NodeSdk.layer(() => ({
      resource: { serviceName, serviceVersion: packageVersion },
      spanProcessor: new BatchSpanProcessor(new OTLPTraceExporter()),
    })).pipe(Layer.discard, Layer.provide(exportDiagnostics));
  }).pipe(Effect.orDie),
);

/** Starts the server and runs until the process is stopped. Fails if startup fails. */
const serve = Effect.gen(function* () {
  const url = yield* Config.redacted("SHARNESS_DATABASE_URL").pipe(
    Effect.mapError(() =>
      settingsError(
        "Set SHARNESS_DATABASE_URL to the database the server uses",
      ),
    ),
  );
  const settings = yield* loadSettings();
  const unopened = Effect.mapError(() =>
    settingsError("Could not open PostgreSQL. Check SHARNESS_DATABASE_URL."),
  );
  const store = yield* openEvents(url).pipe(unopened);
  const { norms } = settings;
  const conversations = yield* openConversations(
    store,
    norms.published,
    norms.hasTextRules
      ? [yield* textRuleCheck(norms.textRulesFor, settings)]
      : [],
  );
  // HTTP is served in the background, and this keeps the process running.
  const monitoring =
    settings.monitoring === undefined
      ? Effect.never
      : monitor(
          store,
          yield* store.historyReader.pipe(unopened),
          settings.monitoring,
        );
  if ("adapters" in settings) {
    const key = yield* Config.redacted(
      Config.nonEmptyString("SHARNESS_API_KEY"),
    ).pipe(
      Effect.mapError(() =>
        settingsError("Set SHARNESS_API_KEY for the PAP server"),
      ),
    );
    yield* bind(
      serverEndpoint(conversations.sendWithId, key),
      settings.host,
      settings.port,
    );
    yield* Console.log(
      `sharnessd listening on http://${settings.host}:${settings.port}/pap/messages (package ${packageVersion})`,
    );
    return yield* monitoring;
  }
  const { serverAgent } = settings;
  const authentication = yield* mcpAuthentication(
    settings.authentication,
    settings.host,
    settings.port,
    serverAgent.subject,
  ).pipe(Effect.mapError(settingsError));
  const pap =
    settings.poppy === undefined
      ? undefined
      : yield* clientAgentEndpoints({
          conversations,
          store,
          norms,
          ...settings.poppy,
        }).pipe(Effect.mapError(settingsError));
  const handler = yield* mcpHandler(
    conversations,
    { issuer: authentication.issuer, subject: serverAgent.subject },
    norms,
  ).pipe(Effect.mapError(({ message }) => settingsError(message)));
  yield* listen(settings, authentication, { mcp: handler, pap });
  yield* Console.log(
    `sharnessd listening on http://${settings.host}:${settings.port}/mcp (package ${packageVersion})`,
  );
  return yield* monitoring;
}).pipe(
  Effect.scoped,
  Effect.withSpan("serve"),
  Effect.provide(Layer.merge(NodeFileSystem.layer, spanExport)),
);

const args = process.argv.slice(2);
NodeRuntime.runMain(
  Effect.suspend(() => {
    if (args.length === 1 && args[0] === "--help") {
      return Console.log(HELP_MESSAGE);
    }
    if (args.length === 0) {
      return serve;
    }
    return exitUnsuccessfully(HELP_MESSAGE);
  }).pipe(
    Effect.catchTag("SettingsError", ({ message }) =>
      exitUnsuccessfully(message),
    ),
    Effect.catchAll(() => exitUnsuccessfully(UNEXPLAINED_FAILURE)),
  ),
);
