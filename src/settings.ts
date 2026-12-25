/**
 * @file The daemon's settings: its settings file, the environment variables
 * that hold its credentials, and its directory of norms and signatures. They
 * are read once, when the daemon starts.
 */
import { FileSystem } from "@effect/platform";
import {
  Config,
  Context,
  Data,
  Effect,
  Layer,
  Order,
  Predicate,
  Schema,
} from "effect";
import { basename, dirname, join, resolve } from "node:path";
import { authenticationSetting } from "./adapters/mcp/authentication.js";
import { clientAgentEndpointsSetting } from "./adapters/pap/index.js";
import { monitoringSetting } from "./monitoring/index.js";
import { compileNorms, messageNorms } from "./norms/index.js";

/** A startup failure. Its message says what to fix and never contains a credential. */
export class SettingsError extends Data.TaggedError("SettingsError")<{
  readonly message: string;
}> {}

const decisionProviderSetting = Schema.Struct({
  /** The model to use at Jev, the one provider supported. */
  model: Schema.NonEmptyTrimmedString,
  /** From 0.5 to 1, default 0.8. The firewall blocks a message when the provider's answer is below it. */
  minimumProbability: Schema.optional(
    Schema.Number.pipe(Schema.between(0.5, 1)),
  ),
  /** Default 15000. The time all of one check's requests may take together. */
  timeoutMilliseconds: Schema.optional(Schema.Positive.pipe(Schema.int())),
  /** From 1 to 32, default 4. How many checks may ask the provider at once. */
  maximumConcurrentChecks: Schema.optional(
    Schema.Int.pipe(Schema.between(1, 32)),
  ),
});

/**
 * The provider that judges the fields a norm describes. Its API key is the
 * environment variable `SHARNESS_DECISION_PROVIDER_KEY`.
 *
 * @category Decision provider setting
 */
type DecisionProviderSetting = typeof decisionProviderSetting.Type;

const serverSettings = Schema.Struct({
  /** An integer from 1 to 65535. */
  port: Schema.Int.pipe(Schema.between(1, 65535)),
  /** The address to listen on. */
  host: Schema.NonEmptyString,
  /**
   * The directory of norms and signatures, relative to the settings file.
   * Without it, the server has the built-in `message` norm and no signatures.
   */
  directory: Schema.optional(Schema.NonEmptyString),
  /** Required when a norm gives a string, list or record field a description. */
  decisionProvider: Schema.optional(decisionProviderSetting),
});

/**
 * What every settings file has.
 *
 * @category Settings file
 */
type ServerSettings = typeof serverSettings.Type;

const papServerSettings = Schema.Struct({
  /** `{ "pap": {} }`. */
  adapters: Schema.Struct({ pap: Schema.Struct({}) }),
});

/**
 * What the settings file of a daemon for an existing PAP server adds. The
 * daemon serves `POST /pap/messages` alone, to the holder of the environment
 * variable `SHARNESS_API_KEY`.
 *
 * @category Settings file
 */
type PapServerSettings = typeof papServerSettings.Type;

const mcpSettings = Schema.Struct({
  /** Who may call MCP: the holders of local tokens, or of an OAuth issuer's access tokens. */
  authentication: authenticationSetting,
  /** `subject` is the subject of the Server Agent's access token. Every other subject is a Client Agent's user. */
  serverAgent: Schema.Struct({
    subject: Schema.NonEmptyString,
  }),
  /** Serves Client Agents over the Personal Agent Protocol, while the Server Agent uses MCP. */
  poppy: Schema.optional(clientAgentEndpointsSetting),
});

/**
 * What the settings file of a daemon that serves MCP adds.
 *
 * @category Settings file
 */
type McpSettings = typeof mcpSettings.Type;

/** A decoded settings file. */
type SettingsFile = ServerSettings & (PapServerSettings | McpSettings);

const decodeSettings = Schema.decodeUnknown(
  Schema.parseJson(
    Schema.extend(serverSettings, Schema.Union(papServerSettings, mcpSettings)),
  ),
  { onExcessProperty: "error" },
);

const parseJson = Schema.decodeUnknown(Schema.parseJson());
const decodeSignatures = Schema.decodeUnknown(monitoringSetting);

/**
 * Reads the settings file `SHARNESS_CONFIG_FILE` names, the credentials it
 * calls for and its directory.
 */
const loadSettings = Effect.fn("loadSettings")(function* () {
  const path = yield* required(
    Config.string("SHARNESS_CONFIG_FILE"),
    "Set SHARNESS_CONFIG_FILE to the server settings file",
  );
  const databaseUrl = yield* required(
    Config.redacted("SHARNESS_DATABASE_URL"),
    "Set SHARNESS_DATABASE_URL to the database the server uses",
  );
  const filesystem = yield* FileSystem.FileSystem;
  const text = yield* Effect.mapError(
    filesystem.readFileString(path),
    invalidSettingsFile,
  );
  const file = yield* Effect.mapError(
    decodeSettings(text),
    invalidSettingsFile,
  );
  const adapters = yield* withApiKey(file);

  let directory: DirectoryContents = { norms: messageNorms };
  if (file.directory !== undefined) {
    directory = yield* readDirectory(resolve(dirname(path), file.directory));
  }
  const provider = file.decisionProvider;
  if (directory.norms.hasTextRules && provider === undefined) {
    return yield* settingsError(
      "The norms describe message fields. Configure a decisionProvider to judge them.",
    );
  }
  let decisionProvider;
  if (provider !== undefined) {
    decisionProvider = yield* withProviderKey(provider);
  }
  return { ...adapters, ...directory, databaseUrl, decisionProvider };
});

/** The settings the daemon started with. */
export class Settings extends Context.Tag("Settings")<
  Settings,
  Effect.Effect.Success<ReturnType<typeof loadSettings>>
>() {}

/** Reads the settings. Fails with a `SettingsError` if any is missing or invalid. */
export const settingsLayer = Layer.effect(Settings, loadSettings());

/** Adds the key a PAP server presents to the settings that serve one. */
const withApiKey = Effect.fnUntraced(function* (file: SettingsFile) {
  if (!("adapters" in file)) {
    return file;
  }
  const apiKey = yield* required(
    Config.redacted(Config.nonEmptyString("SHARNESS_API_KEY")),
    "Set SHARNESS_API_KEY for the PAP server",
  );
  return { ...file, apiKey };
});

/** Adds the decision provider's API key to its setting. */
const withProviderKey = Effect.fnUntraced(function* (
  provider: DecisionProviderSetting,
) {
  const key = yield* required(
    Config.redacted(Config.nonEmptyString("SHARNESS_DECISION_PROVIDER_KEY")),
    "The settings name a decisionProvider: set SHARNESS_DECISION_PROVIDER_KEY to its key",
  );
  return { ...provider, key };
});

function invalidSettingsFile() {
  return settingsError("The server settings file is unreadable or invalid");
}

/** What the daemon read from its directory. */
interface DirectoryContents {
  readonly norms: typeof messageNorms;
  /** The signatures monitoring runs. Undefined if the directory has no `signatures`. */
  readonly signatures?: typeof monitoringSetting.Type;
  /** The contents of the directory's `REVISION` file. Whoever publishes the directory writes it. */
  readonly revision?: string;
}

/**
 * Reads the norms in `norms`, the signatures in `signatures` and the revision
 * in `REVISION`. Without `norms` the server has the built-in `message` norm.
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
  const norms = yield* Effect.mapError(
    readNorms(join(directory, "norms")),
    invalidDirectory("norms"),
  );
  const signatures = yield* Effect.mapError(
    readSignatures(join(directory, "signatures")),
    invalidDirectory("signatures"),
  );
  const contents: DirectoryContents = {
    norms,
    signatures,
    revision: revision === "" ? undefined : revision,
  };
  return contents;
});

/** Compiles the directory's `.lisp` files in file name order. */
const readNorms = Effect.fnUntraced(function* (directory: string) {
  const documents = yield* readFiles(directory, ".lisp");
  if (documents === undefined) {
    return messageNorms;
  }
  return yield* compileNorms([...documents.values()]);
});

/** Decodes each `.json` file as the signature its file name names. */
const readSignatures = Effect.fnUntraced(function* (directory: string) {
  const documents = yield* readFiles(directory, ".json");
  if (documents === undefined) {
    return undefined;
  }
  const signatures = new Map<string, unknown>();
  for (const [name, text] of documents) {
    signatures.set(name, yield* parseJson(text));
  }
  return yield* decodeSignatures({
    signatures: Object.fromEntries(signatures),
  });
});

/**
 * The text of each file with the extension directly inside the directory, by
 * its name without the extension, in name order. Undefined if there is no
 * such directory.
 */
const readFiles = Effect.fnUntraced(function* (
  directory: string,
  extension: string,
) {
  const filesystem = yield* FileSystem.FileSystem;
  if (!(yield* filesystem.exists(directory))) {
    return undefined;
  }
  const files = yield* filesystem.readDirectory(directory);
  const named = files.filter((file) => file.endsWith(extension));
  named.sort(Order.string);
  const texts = new Map<string, string>();
  for (const file of named) {
    const text = yield* filesystem.readFileString(join(directory, file));
    texts.set(basename(file, extension), text);
  }
  return texts;
});

/** Fails with what is wrong with the `norms` or `signatures` directory. */
function invalidDirectory(name: string) {
  return (reason: string | { readonly message: string }) => {
    const message = Predicate.isString(reason) ? reason : reason.message;
    return settingsError(`The ${name} directory is invalid: ${message}`);
  };
}

/** Fails with `message`, which says what to set, if the value is missing or invalid. */
function required<A>(value: Config.Config<A>, message: string) {
  return Effect.mapError(value, () => settingsError(message));
}

/** A startup failure that says `message`. */
export function settingsError(message: string) {
  return new SettingsError({ message });
}
