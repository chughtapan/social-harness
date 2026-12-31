/** @file Configures and starts the services and adapters for one deployment. */
import { FileSystem } from "@effect/platform";
import { Config, Console, Context, Effect, Layer, Option, Order } from "effect";
import express, { type Express } from "express";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import type { EventRegistry } from "./events.js";
import packageJson from "../package.json" with { type: "json" };
import { loadMcpSkill, mcpApp } from "./adapters/mcp/index.js";
import {
  mountClientAgents,
  mountServerEndpoint,
} from "./adapters/pap/index.js";
import {
  conversationEventSchemas,
  Conversations,
  conversationsLayer,
} from "./conversations/index.js";
import { decisionConfig } from "./decision-provider.js";
import {
  firewallConfig,
  firewallEventSchemas,
  firewallLayer,
} from "./firewall/index.js";
import {
  type DirectoryFiles,
  manageDirectory,
  managementConfig,
} from "./management.js";
import {
  Monitoring,
  monitoringConfig,
  monitoringEventSchemas,
  monitoringLayer,
} from "./monitoring/index.js";
import { normsSkill, serverNorms } from "./norms/index.js";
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
    const start = (validated: DirectoryConfig) =>
      startServices(validated, config.adapters.includes("mcp"));
    if (!management) {
      const directory = yield* config.directory;
      const validated = yield* directoryConfig(directory.files);
      const services = yield* start(validated);
      yield* serveAdapters(config, () => services, directory.revision).pipe(
        Effect.provideService(Conversations, services.conversations),
      );
      return yield* services.join;
    }
    const managed = yield* manageDirectory(
      management.key,
      config.directory,
      directoryConfig,
      start,
    );
    const { current, withRevision } = managed;
    // Event reads depend only on the shared store. A subscription can outlive a revision.
    const conversations = Conversations.of({
      send: (id, message) =>
        withRevision(({ conversations }) => conversations.send(id, message)),
      close: (id, participant) =>
        withRevision(({ conversations }) =>
          conversations.close(id, participant),
        ),
      state: (id) =>
        withRevision(({ conversations }) => conversations.state(id)),
      readEvents: (reader, params) =>
        current().conversations.readEvents(reader, params),
    });
    yield* serveAdapters(config, current, managed.initialRevision).pipe(
      Effect.provideService(Conversations, conversations),
    );
    yield* bind(managed.app, management.host, management.port);
    return yield* managed.join;
  });
  return yield* Effect.provide(Effect.scoped(running), storage);
});

type DirectoryConfig = Effect.Effect.Success<
  ReturnType<typeof directoryConfig>
>;

const startServices = Effect.fn("startServices")(function* (
  { norms, firewall, monitoring }: DirectoryConfig,
  usesMcp: boolean,
) {
  const services = Layer.mergeAll(
    conversationsLayer(norms),
    monitoringLayer(norms, monitoring),
  ).pipe(Layer.provide(firewallLayer(norms, firewall)));
  const context = yield* Layer.build(services);
  const skill = normsSkill(norms);
  return {
    conversations: Context.get(context, Conversations),
    ...Context.get(context, Monitoring),
    skill,
    mcpSkill: usesMcp ? yield* loadMcpSkill(skill) : undefined,
  };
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

const directoryConfig = Effect.fn("directoryConfig")(function* (
  files: DirectoryFiles,
) {
  const directory = {
    norms: new Map<string, string>(),
    rules: new Map<string, string>(),
    signatures: new Map<string, string>(),
  };
  const texts = Object.entries(files).sort(([a], [b]) => Order.string(a, b));
  for (const [path, text] of texts) {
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
    const entries = yield* filesystem.readDirectory(folder);
    const files = entries.filter((file) => file.endsWith(extension));
    for (const file of files) {
      const text = yield* filesystem.readFileString(join(folder, file));
      texts[`${name}/${file}`] = text;
    }
    return texts;
  }).pipe(
    Effect.mapError(
      ({ message }) =>
        `The ${name} directory in SHARNESS_DIRECTORY is invalid: ${message}`,
    ),
  );
}

type Services = Effect.Effect.Success<ReturnType<typeof startServices>>;

// Mount PAP first so MCP’s host and body checks apply only to MCP requests.
const serveAdapters = Effect.fn("serveAdapters")(function* (
  { host, port, adapters }: ServerConfig,
  current: () => Services,
  revision: string,
) {
  const app = express();
  const skill = () => current().skill;
  if (adapters.includes("pap")) {
    yield* mountServerEndpoint(app, skill);
  }
  if (adapters.includes("pap-client-agents")) {
    yield* mountClientAgents(app, skill);
  }
  if (adapters.includes("mcp")) {
    const currentMcpSkill = () => {
      const { mcpSkill } = current();
      assert(mcpSkill);
      return mcpSkill;
    };
    app.use(yield* mcpApp(host, port, currentMcpSkill));
  }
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
