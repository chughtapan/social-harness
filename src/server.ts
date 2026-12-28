/** @file Configures and starts the services and adapters for one deployment. */
import { MemoryReplayCache } from "@datalayer/personal-agent-protocol/server";
import { FileSystem } from "@effect/platform";
import {
  Config,
  Console,
  Context,
  Effect,
  Fiber,
  Layer,
  Option,
  Order,
  Supervisor,
} from "effect";
import express, { type Express } from "express";
import { join, resolve } from "node:path";
import type { EventRegistry } from "./events.js";
import packageJson from "../package.json" with { type: "json" };
import { mcpApp } from "./adapters/mcp/index.js";
import {
  mountClientAgents,
  mountServerEndpoint,
} from "./adapters/pap/index.js";
import {
  conversationEventSchemas,
  conversationsLayer,
} from "./conversations/index.js";
import { decisionConfig } from "./decision-provider.js";
import {
  firewallConfig,
  firewallEventSchemas,
  firewallLayer,
} from "./firewall/index.js";
import { managedHarness, managementConfig } from "./management.js";
import {
  Monitoring,
  monitoringConfig,
  monitoringEventSchemas,
  monitoringLayer,
} from "./monitoring/index.js";
import { type NormsSkill, normsSkill, serverNorms } from "./norms/index.js";
import { type Files, revisionsLayer } from "./revisions.js";
import { databaseLayer, eventStoreLayer } from "./storage.js";

const NO_DIRECTORY = { files: {}, revision: "unknown" };

const EVENT_REGISTRY: EventRegistry = {
  ...conversationEventSchemas,
  ...firewallEventSchemas,
  ...monitoringEventSchemas,
};

const serverEnvironment = Config.all({
  /** The address to listen on. */
  SHARNESS_HOST: Config.nonEmptyString("SHARNESS_HOST"),
  /** The port to listen on, from 1 to 65535. */
  SHARNESS_PORT: Config.port("SHARNESS_PORT"),
  /**
   * List adapters separated by commas. Each reads its own variables.
   * `pap-client-agents` requires `mcp`.
   */
  SHARNESS_ADAPTERS: Config.array(
    Config.literal("mcp", "pap", "pap-client-agents")(),
    "SHARNESS_ADAPTERS",
  ),
  /**
   * Optional. The server reads `.lisp` files from `norms` and `.json` files
   * from `rules` and `signatures` in this directory.
   */
  SHARNESS_DIRECTORY: Config.nonEmptyString("SHARNESS_DIRECTORY").pipe(
    Config.withDefault(undefined),
  ),
});

/**
 * `sharness` requires a host, port, adapter list and PostgreSQL connection URL.
 *
 * @category Server variables
 */
type ServerVariables = Config.Config.Success<typeof serverEnvironment>;

/** With an explicit directory, validation skips listener settings. */
export const validateConfig = Effect.fn("validateConfig")(function* (
  path: Option.Option<string>,
) {
  const directory = Option.isSome(path)
    ? readDirectory(resolve(path.value))
    : (yield* serverConfig).directory;
  const { files } = yield* directory;
  const { norms, firewall, signatureNames } = yield* directoryConfig(files);
  return {
    norms: norms.map((norm) => norm.name),
    rules: [...firewall.rules.keys()],
    signatures: [...signatureNames],
  };
});

/** Runs until the process stops. */
export const serve = Effect.fn("serve")(function* () {
  const config = yield* serverConfig;
  const storage = eventStoreLayer(EVENT_REGISTRY).pipe(
    Layer.provideMerge(databaseLayer),
  );
  const running = Effect.gen(function* () {
    const management = yield* managementConfig;
    const adapters = yield* connectAdapters(config);
    const start = (validated: DirectoryConfig) =>
      startHarness(validated, adapters);
    if (!management) {
      const directory = yield* config.directory;
      const validated = yield* directoryConfig(directory.files);
      const harness = yield* start(validated);
      yield* listen(config, harness.app, directory.revision);
      return yield* harness.join;
    }
    const revisions = yield* Layer.build(revisionsLayer);
    const managed = yield* managedHarness(
      management.key,
      config.directory,
      directoryConfig,
      start,
    ).pipe(Effect.provide(revisions));
    yield* bind(managed.management, management.host, management.port);
    yield* listen(config, managed.traffic, managed.revision);
    return yield* managed.join;
  });
  return yield* Effect.provide(Effect.scoped(running), storage);
});

type DirectoryConfig = Effect.Effect.Success<
  ReturnType<typeof directoryConfig>
>;

const startHarness = Effect.fn("startHarness")(function* (
  { norms, firewall, monitoring }: DirectoryConfig,
  adapters: Adapters,
) {
  const services = Layer.mergeAll(
    conversationsLayer(norms),
    monitoringLayer(norms, monitoring),
  ).pipe(Layer.provide(firewallLayer(norms, firewall)));
  const context = yield* Layer.build(services);
  const operations = yield* Supervisor.track;
  const app = yield* adapters(normsSkill(norms)).pipe(
    Effect.provide(context),
    Effect.supervised(operations),
  );
  const monitoringService = Context.get(context, Monitoring);
  // A disconnected client may still have a write running in its adapter.
  const drain = Effect.gen(function* () {
    yield* Fiber.awaitAll(yield* operations.value);
    yield* monitoringService.drain;
  });
  return { app, join: monitoringService.join, drain };
});

/** Defer the directory read until startup knows whether a saved revision exists. */
const serverConfig = Effect.gen(function* () {
  const server: ServerVariables = yield* serverEnvironment;
  const adapters = server.SHARNESS_ADAPTERS;
  if (adapters.includes("pap-client-agents") && !adapters.includes("mcp")) {
    return yield* Effect.fail(
      "Add mcp to SHARNESS_ADAPTERS: pap-client-agents serves the Client Agents of an MCP Server Agent.",
    );
  }
  const path = server.SHARNESS_DIRECTORY;
  const directory =
    path === undefined
      ? Effect.succeed(NO_DIRECTORY)
      : readDirectory(resolve(path));
  return {
    host: server.SHARNESS_HOST,
    port: server.SHARNESS_PORT,
    adapters,
    directory,
  };
}).pipe(Effect.withSpan("serverConfig"));

type ServerConfig = Effect.Effect.Success<typeof serverConfig>;

const directoryConfig = Effect.fn("directoryConfig")(function* (files: Files) {
  const directory = {
    norms: new Map<string, string>(),
    rules: new Map<string, string>(),
    signatures: new Map<string, string>(),
  };
  for (const [path, text] of Object.entries(files).sort(([a], [b]) =>
    Order.string(a, b),
  )) {
    const slash = path.indexOf("/");
    const folder = path.slice(0, slash);
    if (folder === "norms" || folder === "rules" || folder === "signatures") {
      directory[folder].set(path.slice(slash + 1, path.lastIndexOf(".")), text);
    }
  }
  const norms = yield* serverNorms(directory.norms);
  const decisions = yield* decisionConfig;
  const signatureNames = new Set(directory.signatures.keys());
  const firewall = yield* firewallConfig(
    directory.rules,
    signatureNames,
    decisions,
  );
  const monitoring = yield* monitoringConfig(
    norms,
    directory.signatures,
    decisions,
  );
  return { norms, firewall, monitoring, signatureNames };
});

const readDirectory = Effect.fn("readDirectory")(function* (directory: string) {
  const filesystem = yield* FileSystem.FileSystem;
  const reading = filesystem.readFileString(join(directory, "REVISION"));
  const revision = (yield* Effect.orElseSucceed(reading, () => "")).trim();
  if (revision === "") {
    yield* Effect.logWarning(
      `${directory} has no REVISION file, so its revision is unknown`,
    );
  }
  const files = {
    ...(yield* readFiles(directory, "norms", ".lisp")),
    ...(yield* readFiles(directory, "rules", ".json")),
    ...(yield* readFiles(directory, "signatures", ".json")),
  };
  return { files, revision: revision || NO_DIRECTORY.revision };
});

function readFiles(directory: string, name: string, extension: string) {
  const folder = join(directory, name);
  return Effect.gen(function* () {
    const filesystem = yield* FileSystem.FileSystem;
    const texts: Record<string, string> = {};
    if (!(yield* filesystem.exists(folder))) {
      return texts;
    }
    const files = yield* filesystem.readDirectory(folder);
    const named = files.filter((file) => file.endsWith(extension));
    for (const file of named) {
      const text = yield* filesystem.readFileString(join(folder, file));
      texts[name + "/" + file] = text;
    }
    return texts;
  }).pipe(
    Effect.mapError(
      ({ message }) =>
        `The ${name} directory in SHARNESS_DIRECTORY is invalid: ${message}`,
    ),
  );
}

type Adapters = Effect.Effect.Success<ReturnType<typeof connectAdapters>>;

const connectAdapters = Effect.fn("connectAdapters")(function* ({
  host,
  port,
  adapters,
}: ServerConfig) {
  const mcp = adapters.includes("mcp") ? yield* mcpApp(host, port) : undefined;
  const replayCache = new MemoryReplayCache();

  // Mount PAP first so MCP’s host and body checks apply only to MCP requests.
  return Effect.fn("createAdapters")(function* (skill: NormsSkill) {
    const app = express();
    if (adapters.includes("pap")) {
      yield* mountServerEndpoint(app, skill);
    }
    if (adapters.includes("pap-client-agents")) {
      yield* mountClientAgents(app, skill, replayCache);
    }
    if (mcp) {
      app.use(yield* mcp(skill));
    }
    return app;
  });
});

const listen = Effect.fn("listen")(function* (
  { host, port, adapters }: ServerConfig,
  app: Express,
  revision: string,
) {
  yield* bind(app, host, port);
  const path = adapters.includes("mcp") ? "/mcp" : "/pap/messages";
  yield* Console.log(
    `sharness listening on http://${host}:${port}${path} (package ${packageJson.version}, directory revision ${revision})`,
  );
});

type Listener = ReturnType<Express["listen"]>;

const bind = Effect.fn("bind")(function* (
  app: Pick<Express, "listen">,
  host: string,
  port: number,
) {
  const listening = Effect.async<Listener, string>((resume) => {
    const server = app.listen(port, host, (error) => {
      if (error === undefined) {
        resume(Effect.succeed(server));
        return;
      }
      const failure = Effect.fail(
        `The server could not listen on ${host}:${port}. Stop the process that uses the port or choose a different listener port.`,
      );
      resume(failure);
    });
  });
  yield* Effect.acquireRelease(listening, (server) =>
    Effect.sync(() => server.close()),
  );
});
