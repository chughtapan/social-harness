/** @file Configures and starts the services and adapters for one deployment. */
import { FileSystem } from "@effect/platform";
import { Config, Console, Effect, Layer, Option, Order } from "effect";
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
  firewallConfig,
  firewallEventSchemas,
  firewallLayer,
  textRuleCheck,
} from "./firewall.js";
import {
  Monitoring,
  monitoringConfig,
  monitoringEventSchemas,
  monitoringLayer,
} from "./monitoring/index.js";
import { type NormsSkill, normsSkill, serverNorms } from "./norms/index.js";
import { databaseLayer, eventStoreLayer } from "./storage.js";

/** Each map pairs a filename without its extension with the file’s contents. */
interface Directory {
  readonly norms: ReadonlyMap<string, string>;
  readonly rules: ReadonlyMap<string, string>;
  readonly signatures: ReadonlyMap<string, string>;
  /** The deployer records the directory revision in `REVISION`. */
  readonly revision: string;
}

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
   * from `rules` and `signatures` in this directory.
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

/** With an explicit directory, validation skips listener settings. */
export const validateConfig = Effect.fn("validateConfig")(function* (
  path: Option.Option<string>,
) {
  const directory = yield* Option.match(path, {
    onNone: () => Effect.map(serverConfig, (config) => config.directory),
    onSome: (path) => readDirectory(resolve(path)),
  });
  const { norms, firewall } = yield* directoryConfig(directory);
  return {
    norms: norms.map((norm) => norm.name),
    rules: [...firewall.keys()],
    signatures: [...directory.signatures.keys()],
  };
});

/** Runs until the process stops. */
export const serve = Effect.fn("serve")(function* () {
  const config = yield* serverConfig;
  const { norms, decisions, firewall, monitoring } = yield* directoryConfig(
    config.directory,
  );
  const textRule = yield* textRuleCheck(decisions);
  const services = Layer.mergeAll(
    conversationsLayer(norms),
    monitoringLayer(norms, monitoring),
  ).pipe(
    Layer.provide(firewallLayer(norms, firewall, textRule)),
    Layer.provideMerge(eventStoreLayer(EVENT_REGISTRY)),
    Layer.provideMerge(databaseLayer),
  );
  const running = Effect.gen(function* () {
    yield* serveAdapters(config, normsSkill(norms));
    const { join } = yield* Monitoring;
    return yield* join;
  });
  return yield* Effect.provide(Effect.scoped(running), services);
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
    path === undefined ? NO_DIRECTORY : yield* readDirectory(resolve(path));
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
  const firewall = yield* firewallConfig(directory.rules, signatureNames);
  const monitoring = yield* monitoringConfig(
    norms,
    directory.signatures,
    decisions,
  );
  const recordActivityFor = new Set<string>();
  for (const { signature } of firewall.values()) {
    if (signature !== undefined) {
      recordActivityFor.add(signature);
    }
  }
  return {
    norms,
    decisions,
    firewall,
    monitoring: { ...monitoring, recordActivityFor },
  };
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

// Mount PAP first so MCP’s host and body checks apply only to MCP requests.
const serveAdapters = Effect.fn("serveAdapters")(function* (
  { host, port, adapters, directory }: ServerConfig,
  skill: NormsSkill,
) {
  const app = express();
  if (adapters.includes("pap")) {
    yield* mountServerEndpoint(app);
  }
  if (adapters.includes("pap-client-agents")) {
    yield* mountClientAgents(app, skill);
  }
  if (adapters.includes("mcp")) {
    app.use(yield* mcpApp(host, port, skill));
  }
  yield* bind(app, host, port);
  const path = adapters.includes("mcp") ? "/mcp" : "/pap/messages";
  yield* Console.log(
    `sharness listening on http://${host}:${port}${path} (package ${packageJson.version}, directory revision ${directory.revision})`,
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
