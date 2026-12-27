/**
 * @file The server: its norms, firewall, conversations and monitoring on one
 * database, and the adapters it serves over HTTP.
 */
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
} from "./conversations.js";
import { decisionConfig } from "./decision-provider.js";
import {
  firewallEventSchemas,
  firewallLayer,
  textRuleCheck,
} from "./firewall.js";
import {
  monitoringConfig,
  monitoringEventSchemas,
  startMonitoring,
} from "./monitoring/index.js";
import { type NormsSkill, normsSkill, serverNorms } from "./norms/index.js";
import { eventStoreLayer } from "./storage.js";

/** The files of a server's directory: the text of each norm file and signature file by its name, and the revision. */
interface Directory {
  readonly norms: ReadonlyMap<string, string>;
  readonly signatures: ReadonlyMap<string, string>;
  readonly revision: string;
}

const NO_DIRECTORY: Directory = {
  norms: new Map(),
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
  /** The port to listen on. */
  SHARNESS_PORT: Config.port("SHARNESS_PORT"),
  /**
   * The adapters to serve, separated by commas: `mcp`, `pap` and
   * `pap-client-agents`. Each reads its own variables. `pap-client-agents` needs `mcp`.
   */
  SHARNESS_ADAPTERS: Config.array(
    Config.literal("mcp", "pap", "pap-client-agents")(),
    "SHARNESS_ADAPTERS",
  ),
  /** Optional. The directory of norms and signatures. */
  SHARNESS_DIRECTORY: Config.nonEmptyString("SHARNESS_DIRECTORY").pipe(
    Config.withDefault(undefined),
  ),
});

/**
 * What every server reads.
 *
 * @category Server variables
 */
type ServerVariables = Config.Config.Success<typeof serverEnvironment>;

/** Where the server listens, and the adapters it serves there. */
type Listener = Effect.Effect.Success<typeof serverConfig>["listener"];

/** What a server is started with. */
export interface ServeOptions {
  readonly directory: Directory;
  /** The connections to the server's database, opened once the configuration is valid. */
  readonly database: Layer.Layer<
    SqlClient.SqlClient,
    string | ConfigError.ConfigError
  >;
  /** Without it the server serves no adapter. */
  readonly listener?: Listener;
}

/** Validates if a configuration is correct. */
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

/**
 * Reads the server variables and the directory they name. Fails with what to
 * fix if a variable is missing or invalid or the directory cannot be read.
 */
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

/**
 * Starts a server: checks its norms and configuration, opens the database,
 * starts monitoring and serves the listener's adapters. Returns monitoring,
 * which runs until the server stops, or nothing if the directory has no
 * signatures. Fails with what to fix if startup fails.
 */
export const serve = Effect.fn("serve")(function* (options: ServeOptions) {
  const { directory, listener } = options;
  const { norms, decisions, monitoring } = yield* directoryConfig(directory);

  const textRule = yield* textRuleCheck(decisions);
  const services = conversationsLayer(norms).pipe(
    Layer.provide(firewallLayer(norms, [textRule])),
    Layer.provideMerge(eventStoreLayer(EVENT_REGISTRY)),
    Layer.provideMerge(options.database),
  );
  const starting = Effect.gen(function* () {
    const running = monitoring && (yield* startMonitoring(norms, monitoring));
    if (listener !== undefined) {
      const skill = normsSkill(norms);
      yield* serveAdapters(listener, { skill, revision: directory.revision });
    }
    return running;
  });
  return yield* Effect.provide(starting, yield* Layer.build(services));
});

/** The config a server reads from its directory. */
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

/**
 * Reads the text of each norm file in `norms` and each signature file in
 * `signatures` by its name, and the revision in `REVISION`, which whoever
 * deploys the directory writes.
 */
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

/**
 * The text of each file with the extension directly inside the directory's
 * folder, by its name without the extension, in name order. Empty if there
 * is no such folder.
 */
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

/**
 * Serves each adapter in `SHARNESS_ADAPTERS` on the server's host and port,
 * and logs where. Each adapter reads its own variables. The PAP routes are
 * answered before MCP's checks of the request's host and body.
 */
const serveAdapters = Effect.fn("serveAdapters")(function* (
  { host, port, adapters }: Listener,
  {
    skill,
    revision,
  }: { readonly skill: NormsSkill; readonly revision: string },
) {
  const app = express();
  if (adapters.includes("pap")) {
    yield* mountServerEndpoint(app);
  }
  if (adapters.includes("pap-client-agents")) {
    yield* mountClientAgents(app, skill);
  }
  if (adapters.includes("mcp")) {
    app.use(yield* mcpApp({ host, port, skill }));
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
