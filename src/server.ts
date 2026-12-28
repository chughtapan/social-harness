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
  Scope,
  Supervisor,
} from "effect";
import express, { type Express } from "express";
import { basename, join, resolve } from "node:path";
import type { EventRegistry } from "./events.js";
import type { Directory } from "./revisions.js";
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
import { databaseLayer, eventStoreLayer } from "./storage.js";

const NO_DIRECTORY: Directory = {
  norms: new Map(),
  rules: new Map(),
  signatures: new Map(),
  revision: "unknown",
};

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
  const directory = yield* Option.match(path, {
    onNone: () =>
      Effect.gen(function* () {
        const config = yield* serverConfig;
        return yield* config.directory;
      }),
    onSome: (path) => readDirectory(resolve(path)),
  });
  const { norms, firewall } = yield* directoryConfig(directory);
  return {
    norms: norms.map((norm) => norm.name),
    rules: [...firewall.rules.keys()],
    signatures: [...directory.signatures.keys()],
  };
});

/** Runs until the process stops. */
export const serve = Effect.fn("serve")(function* () {
  const config = yield* serverConfig;
  const management = yield* managementConfig;
  const storage = eventStoreLayer(EVENT_REGISTRY).pipe(
    Layer.provideMerge(databaseLayer),
  );
  const running = Effect.gen(function* () {
    // Each revision owns its service scope. Only storage survives a switch.
    const context = Context.omit(Scope.Scope)(
      yield* Effect.context<Layer.Layer.Success<typeof storage>>(),
    );
    const mcp = config.adapters.includes("mcp")
      ? yield* mcpApp(config.host, config.port)
      : undefined;
    const replayCache = new MemoryReplayCache();
    const prepare = (directory: Directory) =>
      prepareGeneration(directory, {
        adapters: config.adapters,
        replayCache,
        mcp,
      }).pipe(Effect.map((build) => Effect.provide(build, context)));
    if (!management) {
      const directory = yield* config.directory;
      const build = yield* prepare(directory);
      const generation = yield* build;
      yield* listen(config, generation.app, directory.revision);
      return yield* generation.join;
    }
    const managed = yield* managedHarness(
      management,
      config.directory,
      prepare,
    );
    yield* bind(managed.management, "127.0.0.1", management.port);
    yield* listen(config, managed.traffic, managed.revision);
    return yield* managed.join;
  });
  return yield* Effect.provide(Effect.scoped(running), storage);
});

const prepareGeneration = Effect.fn("prepareGeneration")(function* (
  directory: Directory,
  connections: Connections,
) {
  const { norms, firewall, monitoring } = yield* directoryConfig(directory);
  const services = Layer.mergeAll(
    conversationsLayer(norms),
    monitoringLayer(norms, monitoring),
  ).pipe(Layer.provide(firewallLayer(norms, firewall)));
  const create = Effect.gen(function* () {
    const operations = yield* Supervisor.track;
    const app = yield* createAdapters(connections, normsSkill(norms)).pipe(
      Effect.supervised(operations),
    );
    const { join, drain } = yield* Monitoring;
    // A disconnected client may still have a write running in its adapter.
    const finish = Effect.gen(function* () {
      yield* Fiber.awaitAll(yield* operations.value);
      yield* drain;
    });
    return { app, join, drain: finish };
  });
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const context = yield* Layer.buildWithScope(services, scope);
    return yield* Effect.provide(create, context);
  });
});

/** Reports missing or invalid server settings and unreadable configuration files. */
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

const directoryConfig = Effect.fn("directoryConfig")(function* (
  directory: Directory,
) {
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
  return { norms, firewall, monitoring };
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
  const contents: Directory = {
    norms: yield* readFiles(directory, "norms", ".lisp"),
    rules: yield* readFiles(directory, "rules", ".json"),
    signatures: yield* readFiles(directory, "signatures", ".json"),
    revision: revision === "" ? NO_DIRECTORY.revision : revision,
  };
  return contents;
});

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

interface Connections {
  readonly adapters: ServerConfig["adapters"];
  readonly replayCache: MemoryReplayCache;
  readonly mcp?: Effect.Effect.Success<ReturnType<typeof mcpApp>>;
}

// Mount PAP first so MCP’s host and body checks apply only to MCP requests.
const createAdapters = Effect.fn("createAdapters")(function* (
  { adapters, mcp, replayCache }: Connections,
  skill: NormsSkill,
) {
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

const bind = Effect.fn("bind")(function* (
  app: Pick<Express, "listen">,
  host: string,
  port: number,
) {
  const server = yield* Effect.async<ReturnType<Express["listen"]>, string>(
    (resume) => {
      const listener = app.listen(port, host, (error) => {
        if (error === undefined) {
          resume(Effect.succeed(listener));
          return;
        }
        const failure = Effect.fail(
          `The server could not listen on ${host}:${port}. Stop the process that uses the port, or set SHARNESS_PORT to another port.`,
        );
        resume(failure);
      });
    },
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      server.close();
    }),
  );
});
