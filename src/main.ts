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
  Predicate,
  Schema,
} from "effect";
import { dirname, join, resolve } from "node:path";
import {
  authenticationSetting,
  mcpAuthentication,
} from "./adapters/mcp-authentication.js";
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
import { type Conversations, openConversations } from "./conversations.js";
import { openEvents, type Store } from "./database.js";
import {
  type DecisionProvider,
  jevClient,
  makeDecisionProvider,
} from "./decision-provider.js";
import { type FirewallRule, textRuleCheck } from "./firewall.js";
import { monitor, monitoringSetting } from "./monitoring/index.js";
import { compileNorms, messageNorm, type Norms } from "./norms.js";

/** A startup failure. Its message says what to fix and never contains a credential. */
class SettingsError extends Data.TaggedError("SettingsError")<{
  readonly message: string;
}> {}

function settingsError(message: string) {
  return new SettingsError({ message });
}

/** Fails with `message`, which says what to set, if the value is missing or invalid. */
const required = <A>(value: Config.Config<A>, message: string) =>
  Effect.mapError(value, () => settingsError(message));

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

type McpSettings = typeof mcpSettings.Type;

const decodeSettings = Schema.decodeUnknown(
  Schema.parseJson(Schema.Union(papServerSettings, mcpSettings)),
  { onExcessProperty: "error" },
);

/**
 * Reads the settings file and returns the settings with the norms compiled
 * and the decision provider built.
 *
 * `normsDirectory` is resolved relative to the settings file, not the
 * working directory. The provider's key comes from the environment variable
 * `SHARNESS_DECISION_PROVIDER_KEY`.
 */
const loadSettings = Effect.fn("loadSettings")(function* () {
  const settingsPath = yield* required(
    Config.string("SHARNESS_CONFIG_FILE"),
    "Set SHARNESS_CONFIG_FILE to the server settings file",
  );
  const filesystem = yield* FileSystem.FileSystem;
  const text = yield* Effect.mapError(
    filesystem.readFileString(settingsPath),
    invalidSettingsFile,
  );
  const file = yield* Effect.mapError(
    decodeSettings(text),
    invalidSettingsFile,
  );
  const { normsDirectory, decisionProvider: setting, ...options } = file;

  let norms = messageNorm;
  if (normsDirectory !== undefined) {
    const settingsDirectory = dirname(settingsPath);
    norms = yield* normsIn(resolve(settingsDirectory, normsDirectory));
  }
  if (norms.hasTextRules && setting === undefined) {
    return yield* settingsError(
      "The norms describe message fields. Configure a decisionProvider to judge them.",
    );
  }

  let provider: DecisionProvider | undefined;
  if (setting !== undefined) {
    const key = yield* required(
      Config.redacted(Config.nonEmptyString("SHARNESS_DECISION_PROVIDER_KEY")),
      "The settings name a decisionProvider: set SHARNESS_DECISION_PROVIDER_KEY to its key",
    );
    const client = jevClient(key, setting);
    provider = makeDecisionProvider(client);
  }
  return {
    ...options,
    norms,
    provider,
    minimumProbability: setting?.minimumProbability,
    maximumConcurrentChecks: setting?.maximumConcurrentChecks,
  };
});

function invalidSettingsFile() {
  return new SettingsError({
    message: "The server settings file is unreadable or invalid",
  });
}

/** Reads and compiles the directory’s `.lisp` files in file name order. */
const normsIn = Effect.fn("normsIn")(function* (directory: string) {
  const documents = yield* Effect.mapError(
    readNormDocuments(directory),
    ({ message }) => invalidNormsDirectory(message),
  );
  return yield* Effect.mapError(compileNorms(documents), invalidNormsDirectory);
});

const readNormDocuments = Effect.fnUntraced(function* (directory: string) {
  const filesystem = yield* FileSystem.FileSystem;
  const files = yield* filesystem.readDirectory(directory);
  const normFiles = files.filter((file) => file.endsWith(".lisp"));
  normFiles.sort(Order.string);
  const documents: string[] = [];
  for (const file of normFiles) {
    const path = join(directory, file);
    const document = yield* filesystem.readFileString(path);
    documents.push(document);
  }
  return documents;
});

function invalidNormsDirectory(reason: string) {
  return new SettingsError({
    message: `The norms directory is invalid: ${reason}`,
  });
}

type ExpressApp = ReturnType<typeof createMcpExpressApp>;

const bind = Effect.fn("bind")(function* (
  app: ExpressApp,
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
        `The server could not listen on ${host}:${port}. Stop the process that uses the port, or set another port.`,
      );
      resume(failure);
    });
  });
});

type McpAuthentication = Effect.Effect.Success<
  ReturnType<typeof mcpAuthentication>
>;

/** What answers the requests at each adapter's paths. */
interface AdapterHandlers {
  readonly mcp: McpHandler;
  readonly pap?: ClientAgentEndpoints;
}

/**
 * Serves MCP behind the configured verifier, and publishes issuer metadata
 * when available. Serves the PAP endpoint too when the settings have one:
 * the requests at its paths, which its own public host may address.
 */
const listen = Effect.fn("listen")(function* (
  { host, port, poppy }: McpSettings,
  { resource, bearerAuth, metadataRouter }: McpAuthentication,
  { mcp, pap }: AdapterHandlers,
) {
  const allowedHosts = [resource.hostname];
  if (poppy !== undefined) {
    allowedHosts.push(poppy.url.hostname);
  }
  const app = createMcpExpressApp({
    host,
    allowedHosts,
    allowedOrigins: [resource.hostname],
  });
  if (metadataRouter !== undefined) {
    app.use(metadataRouter);
  }

  const authenticate = requireBearerAuth(bearerAuth);
  const answerMcp = toNodeHandler(mcp);
  app.all("/mcp", authenticate, (request, response) =>
    answerMcp(request, response, request.body),
  );

  if (pap !== undefined) {
    const answerPap = toNodeHandler(pap);
    for (const path of pap.paths) {
      app.all(`${path}{/*rest}`, (request, response) =>
        answerPap(request, response, request.body),
      );
    }
    app.use(unreadableBody(pap.paths));
  }
  yield* bind(app, host, port);
});

/**
 * Answers a request under one of `paths` whose body the JSON parser refused
 * with PAP's `invalid_request`, instead of the framework's HTML page.
 * Express takes a handler of four parameters for an error handler.
 */
function unreadableBody(paths: readonly string[]): ErrorRequestHandler {
  return (error: unknown, request, response, next) => {
    const isUnderPath = paths.some((path) => request.path.startsWith(path));
    const isParseFailure =
      Predicate.hasProperty(error, "type") &&
      error.type === "entity.parse.failed";
    if (!isUnderPath || !isParseFailure) {
      next(error);
      return;
    }
    response.status(400).json({
      error: "invalid_request",
      error_description: "The body is not JSON.",
    });
  };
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
const exitUnsuccessfully = Effect.fnUntraced(function* (line: string) {
  yield* Console.error(line);
  process.exitCode = 1;
});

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
    const tracing = NodeSdk.layer(() => {
      const exporter = new OTLPTraceExporter();
      return {
        resource: { serviceName, serviceVersion: packageVersion },
        spanProcessor: new BatchSpanProcessor(exporter),
      };
    });
    return tracing.pipe(Layer.discard, Layer.provide(exportDiagnostics));
  }).pipe(Effect.orDie),
);

/** Starts the server and runs until the process is stopped. Fails if startup fails. */
const serve = Effect.gen(function* () {
  const url = yield* required(
    Config.redacted("SHARNESS_DATABASE_URL"),
    "Set SHARNESS_DATABASE_URL to the database the server uses",
  );
  const settings = yield* loadSettings();
  const { norms } = settings;
  const store = yield* Effect.mapError(openEvents(url), databaseUnavailable);

  const rules: FirewallRule[] = [];
  if (norms.hasTextRules) {
    const textRules = yield* textRuleCheck(norms.textRulesFor, settings);
    rules.push(textRules);
  }
  const conversations = yield* openConversations(store, norms.published, rules);
  const monitoring = yield* prepareMonitoring(
    store,
    norms,
    settings.monitoring,
  );

  // HTTP is served in the background, and monitoring keeps the process running.
  if ("adapters" in settings) {
    yield* servePapServer(settings.host, settings.port, conversations);
  } else {
    yield* serveMcp(settings, store, conversations, norms);
  }
  return yield* monitoring;
}).pipe(
  Effect.scoped,
  Effect.withSpan("serve"),
  Effect.provide(Layer.merge(NodeFileSystem.layer, spanExport)),
);

function databaseUnavailable() {
  return new SettingsError({
    message: "Could not open PostgreSQL. Check SHARNESS_DATABASE_URL.",
  });
}

/**
 * Returns the monitoring to run once the server is listening. Its history
 * ends at the last event stored now. With no setting it only waits.
 */
const prepareMonitoring = Effect.fnUntraced(function* (
  store: Store,
  norms: Norms,
  setting?: typeof monitoringSetting.Type,
) {
  if (setting === undefined) {
    return Effect.never;
  }
  const readHistory = yield* Effect.mapError(
    store.historyReader,
    databaseUnavailable,
  );
  return monitor(store, readHistory, setting, norms.published);
});

/** Serves `POST /pap/messages` alone. */
const servePapServer = Effect.fnUntraced(function* (
  host: string,
  port: number,
  conversations: Conversations,
) {
  const key = yield* required(
    Config.redacted(Config.nonEmptyString("SHARNESS_API_KEY")),
    "Set SHARNESS_API_KEY for the PAP server",
  );
  const app = serverEndpoint(conversations.sendWithId, key);
  yield* bind(app, host, port);
  yield* Console.log(
    `sharnessd listening on http://${host}:${port}/pap/messages (package ${packageVersion})`,
  );
});

/** Serves MCP, and the PAP endpoints for Client Agents if `poppy` is set. */
const serveMcp = Effect.fnUntraced(function* (
  settings: McpSettings,
  store: Store,
  conversations: Conversations,
  norms: Norms,
) {
  const { host, port, serverAgent, poppy } = settings;
  const authentication = yield* mcpAuthentication(
    settings.authentication,
    host,
    port,
    serverAgent.subject,
  ).pipe(Effect.mapError(settingsError));

  let pap: ClientAgentEndpoints | undefined;
  if (poppy !== undefined) {
    const openingEndpoints = clientAgentEndpoints({
      conversations,
      store,
      norms,
      ...poppy,
    });
    pap = yield* Effect.mapError(openingEndpoints, settingsError);
  }

  const server = {
    issuer: authentication.issuer,
    subject: serverAgent.subject,
  };
  const mcp = yield* mcpHandler(conversations, server, norms).pipe(
    Effect.mapError(({ message }) => settingsError(message)),
  );
  yield* listen(settings, authentication, { mcp, pap });
  yield* Console.log(
    `sharnessd listening on http://${host}:${port}/mcp (package ${packageVersion})`,
  );
});

/** Runs what the command line asks for. */
function runCommand(
  args: readonly string[],
): Effect.Effect<void, SettingsError> {
  if (args.length === 1 && args[0] === "--help") {
    return Console.log(HELP_MESSAGE);
  }
  if (args.length === 0) {
    return serve;
  }
  return exitUnsuccessfully(HELP_MESSAGE);
}

const args = process.argv.slice(2);
const command = runCommand(args).pipe(
  Effect.catchTag("SettingsError", ({ message }) =>
    exitUnsuccessfully(message),
  ),
  Effect.catchAll(() => exitUnsuccessfully(UNEXPLAINED_FAILURE)),
);
NodeRuntime.runMain(command);
