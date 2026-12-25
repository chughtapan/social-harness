/**
 * @file The daemon's settings: the `SHARNESS_*` environment variables and its
 * directory of norms and signatures. They are read once, when the daemon
 * starts.
 *
 * Start at {@link Settings}.
 */
import { FileSystem } from "@effect/platform";
import {
  Config,
  type ConfigError,
  Context,
  Data,
  Effect,
  Layer,
  Option,
  Order,
  Predicate,
  Schema,
} from "effect";
import { basename, join, resolve } from "node:path";
import { signatureSettings } from "./monitoring/index.js";
import { compileNorms, messageNorms, type Norms } from "./norms/index.js";

/** The settings the daemon started with. */
export class Settings extends Context.Tag("Settings")<
  Settings,
  Effect.Effect.Success<ReturnType<typeof loadSettings>>
>() {}

/** Reads the environment variables and the directory they name. */
const loadSettings = Effect.fn("loadSettings")(function* () {
  const server: ServerVariables = yield* read(serverEnvironment);
  const path = server.SHARNESS_DIRECTORY;
  const directory: DirectoryContents =
    path === undefined
      ? { norms: messageNorms }
      : yield* readDirectory(resolve(path));
  const decisionProvider = yield* readDecisionProvider();
  if (directory.norms.hasTextRules && decisionProvider === undefined) {
    return yield* settingsError(
      "The norms describe message fields. Set SHARNESS_DECISION_PROVIDER_MODEL to the model that judges them.",
    );
  }
  if (directory.inferredNorms !== undefined && decisionProvider === undefined) {
    return yield* settingsError(
      "The directory has inferred-norms. Set SHARNESS_DECISION_PROVIDER_MODEL to the model that infers message types.",
    );
  }
  return {
    host: server.SHARNESS_HOST,
    port: server.SHARNESS_PORT,
    databaseUrl: server.SHARNESS_DATABASE_URL,
    adapters: server.SHARNESS_ADAPTERS,
    decisionProvider,
    ...directory,
  };
});

/** Reads the settings. Fails with a `SettingsError` if any is missing or invalid. */
export const settingsLayer = Layer.effect(Settings, loadSettings());

/** A startup failure. Its message says what to fix and never contains a credential. */
export class SettingsError extends Data.TaggedError("SettingsError")<{
  readonly message: string;
}> {}

/** A startup failure: the problem an adapter describes, or the variables to set or correct. */
export function startupError(error: string | ConfigError.ConfigError) {
  const isProblem = Predicate.isString(error);
  return settingsError(isProblem ? error : problemsIn(error).join(" "));
}

/** A startup failure that says `message`. */
export function settingsError(message: string) {
  return new SettingsError({ message });
}

const serverEnvironment = Config.all({
  /** The address to listen on. */
  SHARNESS_HOST: Config.nonEmptyString("SHARNESS_HOST"),
  /** The port to listen on. */
  SHARNESS_PORT: Config.port("SHARNESS_PORT"),
  /** A PostgreSQL connection URL (`postgres://user:password@host:5432/database`). */
  SHARNESS_DATABASE_URL: Config.redacted("SHARNESS_DATABASE_URL"),
  /**
   * The adapters to serve, separated by commas: `mcp`, `pap` and
   * `pap-direct`. Each reads its own variables. `pap-direct` needs `mcp`.
   */
  SHARNESS_ADAPTERS: Config.array(
    Config.literal("mcp", "pap", "pap-direct")(),
    "SHARNESS_ADAPTERS",
  ),
  /**
   * Optional. The directory of norms and signatures. Without it, the server
   * has the built-in `message` norm and no signatures.
   */
  SHARNESS_DIRECTORY: Config.nonEmptyString("SHARNESS_DIRECTORY").pipe(
    Config.withDefault(undefined),
  ),
});

/**
 * What every daemon reads.
 *
 * @category Server variables
 */
type ServerVariables = Config.Config.Success<typeof serverEnvironment>;

/** Reads the variables, and fails with the ones that are missing or invalid. */
function read<A>(variables: Config.Config<A>) {
  return Effect.mapError(variables, startupError);
}

/** What the daemon read from its directory. */
interface DirectoryContents {
  readonly norms: Norms;
  /** The norms whose message types monitoring infers. Undefined if the directory has no `inferred-norms`. */
  readonly inferredNorms?: Norms;
  /** The signatures monitoring runs. Undefined if the directory has no `signatures`. */
  readonly signatures?: typeof signatureSettings.Type;
  /** The contents of the directory's `REVISION` file. Whoever publishes the directory writes it. */
  readonly revision?: string;
}

/** Reads the norms, the signatures in `signatures` and the revision in `REVISION`. */
const readDirectory = Effect.fn("readDirectory")(function* (directory: string) {
  const filesystem = yield* FileSystem.FileSystem;
  const reading = filesystem.readFileString(join(directory, "REVISION"));
  const revision = (yield* Effect.orElseSucceed(reading, () => "")).trim();
  if (revision === "") {
    yield* Effect.logWarning(
      `${directory} has no REVISION file, so its revision is unknown`,
    );
  }
  const norms = yield* readDirectoryNorms(directory);
  const signatures = yield* Effect.mapError(
    readSignatures(join(directory, "signatures")),
    invalidDirectory("signatures"),
  );
  const contents: DirectoryContents = {
    ...norms,
    signatures,
    revision: revision === "" ? undefined : revision,
  };
  return contents;
});

/** Reads `norms` and `inferred-norms`. Without `norms` the server has the built-in `message` norm. */
export const readDirectoryNorms = Effect.fnUntraced(function* (
  directory: string,
) {
  const norms = yield* Effect.mapError(
    readNorms(join(directory, "norms")),
    invalidDirectory("norms"),
  );
  const inferredNorms = yield* Effect.mapError(
    readNorms(join(directory, "inferred-norms")),
    invalidDirectory("inferred-norms"),
  );
  return { norms: norms ?? messageNorms, inferredNorms };
});

/** Compiles the directory's `.lisp` files in file name order. Undefined if there is no such directory. */
const readNorms = Effect.fnUntraced(function* (directory: string) {
  const documents = yield* readFiles(directory, ".lisp");
  if (documents === undefined) {
    return undefined;
  }
  return yield* compileNorms([...documents.values()]);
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

/** Fails with what is wrong with one of the directories in the directory. */
function invalidDirectory(name: string) {
  return (reason: string | { readonly message: string }) => {
    const message = Predicate.isString(reason) ? reason : reason.message;
    return settingsError(
      `The ${name} directory in SHARNESS_DIRECTORY is invalid: ${message}`,
    );
  };
}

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
  return yield* decodeSignatures(Object.fromEntries(signatures));
});

const parseJson = Schema.decodeUnknown(Schema.parseJson());

const decodeSignatures = Schema.decodeUnknown(signatureSettings);

/** The settings of a configured decision provider. */
export type DecisionProviderSettings = NonNullable<
  Effect.Effect.Success<ReturnType<typeof readDecisionProvider>>
>;

/** The decision provider's settings, if its model is set. */
const readDecisionProvider = Effect.fnUntraced(function* () {
  const model = yield* read(
    Config.option(Config.string("SHARNESS_DECISION_PROVIDER_MODEL")),
  );
  if (Option.isNone(model)) {
    return undefined;
  }
  const provider: DecisionProviderVariables = yield* read(
    decisionProviderEnvironment,
  );
  return {
    model: provider.SHARNESS_DECISION_PROVIDER_MODEL,
    key: provider.SHARNESS_DECISION_PROVIDER_KEY,
    minimumProbability: provider.SHARNESS_DECISION_PROVIDER_MINIMUM_PROBABILITY,
    timeoutMilliseconds:
      provider.SHARNESS_DECISION_PROVIDER_TIMEOUT_MILLISECONDS,
    maximumConcurrentChecks:
      provider.SHARNESS_DECISION_PROVIDER_MAXIMUM_CONCURRENT_CHECKS,
  };
});

const decisionProviderEnvironment = Config.all({
  /** The model to use at Jev, the one provider supported. Setting it turns the provider on. */
  SHARNESS_DECISION_PROVIDER_MODEL: Config.nonEmptyString(
    "SHARNESS_DECISION_PROVIDER_MODEL",
  ),
  /** The provider's API key. */
  SHARNESS_DECISION_PROVIDER_KEY: Config.redacted(
    Config.nonEmptyString("SHARNESS_DECISION_PROVIDER_KEY"),
  ),
  /** From 0.5 to 1, default 0.8. The firewall blocks a message when the provider's answer is below it. */
  SHARNESS_DECISION_PROVIDER_MINIMUM_PROBABILITY: Config.number(
    "SHARNESS_DECISION_PROVIDER_MINIMUM_PROBABILITY",
  ).pipe(
    Config.validate({
      message: "Expected a number from 0.5 to 1",
      validation: (probability) => probability >= 0.5 && probability <= 1,
    }),
    Config.withDefault(undefined),
  ),
  /** Default 15000. The time all of one check's requests may take together. */
  SHARNESS_DECISION_PROVIDER_TIMEOUT_MILLISECONDS: Config.integer(
    "SHARNESS_DECISION_PROVIDER_TIMEOUT_MILLISECONDS",
  ).pipe(
    Config.validate({
      message: "Expected a positive integer",
      validation: (milliseconds) => milliseconds > 0,
    }),
    Config.withDefault(undefined),
  ),
  /** From 1 to 32, default 4. How many checks may ask the provider at once. */
  SHARNESS_DECISION_PROVIDER_MAXIMUM_CONCURRENT_CHECKS: Config.integer(
    "SHARNESS_DECISION_PROVIDER_MAXIMUM_CONCURRENT_CHECKS",
  ).pipe(
    Config.validate({
      message: "Expected an integer from 1 to 32",
      validation: (checks) => checks >= 1 && checks <= 32,
    }),
    Config.withDefault(undefined),
  ),
});

/**
 * The provider that judges the fields a norm describes. Required when a norm
 * gives a string, list or record field a description.
 *
 * @category Decision provider variables
 */
type DecisionProviderVariables = Config.Config.Success<
  typeof decisionProviderEnvironment
>;

/** What to fix in the environment, one sentence for each variable. */
function problemsIn(error: ConfigError.ConfigError): readonly string[] {
  switch (error._op) {
    case "And":
      return [...problemsIn(error.left), ...problemsIn(error.right)];
    case "Or": {
      const either = problemsIn(error.left).join(" ");
      const or = problemsIn(error.right).join(" ");
      return [`${either} Or: ${or}`];
    }
    case "MissingData":
      return [`Set ${error.path.join("_")}.`];
    case "InvalidData":
    case "SourceUnavailable":
    case "Unsupported":
      return [`${error.path.join("_")}: ${error.message}.`];
    default: {
      const exhaustive: never = error;
      return exhaustive;
    }
  }
}
