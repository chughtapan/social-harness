/** @file Configures and starts the services and adapters for one deployment. */
import type { SqlClient } from "@effect/sql";
import { FileSystem } from "@effect/platform";
import {
  Config,
  type ConfigError,
  Console,
  Effect,
  Layer,
  Option,
  Order,
} from "effect";
import express, { type Express } from "express";
import { basename, join, resolve } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { mcpApp } from "./adapters/mcp/index.js";
import {
  mountClientAgents,
  mountServerEndpoint,
  storedAliases,
} from "./adapters/pap/index.js";
import {
  type Conversations,
  createConversations,
  registerConversationEvents,
} from "./conversations.js";
import { decisionConfig } from "./decision-provider.js";
import { createEventRegistry } from "./events.js";
import {
  type FirewallRule,
  registerFirewallEvents,
  textRuleCheck,
} from "./firewall.js";
import {
  monitoringConfig,
  registerMonitoringEvents,
  startMonitoring,
} from "./monitoring/index.js";
import { type NormsSkill, normsSkill, serverNorms } from "./norms/index.js";
import {
  createEventStore,
  type EventStore,
  registerStoreEvents,
} from "./storage.js";

/** Each map pairs a filename without its extension with the file’s contents. */
interface Directory {
  readonly norms: ReadonlyMap<string, string>;
  readonly signatures: ReadonlyMap<string, string>;
  /** The deployer records the directory revision in `REVISION`. */
  readonly revision: string;
}

const NO_DIRECTORY: Directory = {
  norms: new Map(),
  signatures: new Map(),
  revision: "unknown",
};

const serverEnvironment = Config.all({
  /** The address to listen on. */
  SHARNESS_HOST: Config.nonEmptyString("SHARNESS_HOST"),
  /** The port to listen on. */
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
   * from `signatures` in this directory.
   */
  SHARNESS_DIRECTORY: Config.nonEmptyString("SHARNESS_DIRECTORY").pipe(
    Config.withDefault(undefined),
  ),
});

/**
 * The server reads these settings before it starts any adapters.
 *
 * @category Server variables
 */
type ServerVariables = Config.Config.Success<typeof serverEnvironment>;

type Listener = Effect.Effect.Success<typeof serverConfig>["listener"];

/** Omit the listener to run the server in process without HTTP adapters. */
export interface ServeOptions {
  readonly directory: Directory;
  /** The server opens connections after validating its norms and signatures. */
  readonly database: Layer.Layer<
    SqlClient.SqlClient,
    string | ConfigError.ConfigError
  >;
  readonly listener?: Listener;
  /** These rules replace the default check of described fields after the norm check. */
  readonly rules?: readonly FirewallRule[];
}

/** With an explicit directory, validation skips listener settings. */
export const validateConfig = Effect.fn("validateConfig")(function* (
  path: Option.Option<string>,
) {
  const directory = yield* Option.match(path, {
    onNone: () => Effect.map(serverConfig, (config) => config.directory),
    onSome: (path) => readDirectory(resolve(path)),
  });
  const { norms } = yield* directoryConfig(directory);
  return {
    norms: norms.map((norm) => norm.name),
    signatures: [...directory.signatures.keys()],
  };
});

/** Reports missing or invalid server settings and unreadable configuration files. */
export const serverConfig = Effect.gen(function* () {
  const server: ServerVariables = yield* serverEnvironment;
  const adapters = server.SHARNESS_ADAPTERS;
  if (adapters.includes("pap-client-agents") && !adapters.includes("mcp")) {
    return yield* Effect.fail(
      "Add mcp to SHARNESS_ADAPTERS: pap-client-agents serves the Client Agents of an MCP Server Agent.",
    );
  }
  const path = server.SHARNESS_DIRECTORY;
  const directory =
    path === undefined ? NO_DIRECTORY : yield* readDirectory(resolve(path));
  const listener = {
    host: server.SHARNESS_HOST,
    port: server.SHARNESS_PORT,
    adapters,
  };
  return { listener, directory };
}).pipe(Effect.withSpan("serverConfig"));

/** Starts monitoring only when the directory contains signatures. */
export const serve = Effect.fn("serve")(function* (options: ServeOptions) {
  const { directory, listener } = options;
  const { norms, decisions, monitoring } = yield* directoryConfig(directory);

  const registry = createEventRegistry();
  yield* registerStoreEvents(registry);
  yield* registerConversationEvents(registry);
  yield* registerFirewallEvents(registry);
  yield* registerMonitoringEvents(registry);

  const database = yield* Layer.build(options.database);
  const store = yield* Effect.provide(createEventStore(registry), database);
  const rules = options.rules ?? [yield* textRuleCheck(decisions)];
  const conversations = yield* createConversations(store, norms, rules);
  const skill = normsSkill(norms);
  if (listener !== undefined) {
    const serving = serveAdapters(listener, conversations, {
      skill,
      revision: directory.revision,
    });
    yield* Effect.provide(serving, database);
  }
  const server: Server = {
    conversations,
    store,
    skill,
    monitoring:
      monitoring && (yield* startMonitoring(store, norms, monitoring)),
  };
  return server;
});

const directoryConfig = Effect.fn("directoryConfig")(function* (
  directory: Directory,
) {
  const norms = yield* serverNorms(directory.norms);
  const decisions = yield* decisionConfig;
  const monitoring = yield* monitoringConfig(
    norms,
    directory.signatures,
    decisions,
  );
  return { norms, decisions, monitoring };
});

interface Server {
  readonly conversations: Conversations;
  readonly store: EventStore;
  readonly skill: NormsSkill;
  readonly monitoring?: Effect.Effect.Success<
    ReturnType<typeof startMonitoring>
  >;
}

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

// Mount PAP first so MCP’s host and body checks apply only to MCP requests.
const serveAdapters = Effect.fn("serveAdapters")(function* (
  { host, port, adapters }: Listener,
  conversations: Conversations,
  {
    skill,
    revision,
  }: { readonly skill: NormsSkill; readonly revision: string },
) {
  const app = express();
  if (adapters.includes("pap")) {
    const aliases = yield* storedAliases;
    yield* mountServerEndpoint(app, conversations, skill, aliases);
  }
  if (adapters.includes("pap-client-agents")) {
    yield* mountClientAgents(app, conversations, skill);
  }
  if (adapters.includes("mcp")) {
    app.use(yield* mcpApp({ host, port, skill }, conversations));
  }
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
  yield* Effect.async<undefined, string>((resume) => {
    app.listen(port, host, (error) => {
      if (error === undefined) {
        resume(Effect.succeed(undefined));
        return;
      }
      const failure = Effect.fail(
        `The server could not listen on ${host}:${port}. Stop the process that uses the port, or set SHARNESS_PORT to another port.`,
      );
      resume(failure);
    });
  });
});
