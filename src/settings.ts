/**
 * @file The daemon's settings: the `SHARNESS_*` environment variables and its
 * directory of norms and signatures. They are read once, when the daemon
 * starts.
 */
import { FileSystem } from "@effect/platform";
import {
  Config,
  type ConfigError,
  Context,
  Data,
  Effect,
  Either,
  Layer,
  Option,
  Order,
  Predicate,
  Record as Records,
  Schema,
} from "effect";
import { basename, join, resolve } from "node:path";
import {
  type SignatureSettings,
  signatureSettings,
} from "./monitoring/index.js";
import {
  findMessageType,
  MESSAGE_NORM,
  type Norm,
  normsSkill,
  parseNorm,
} from "./norms/index.js";

const serverEnvironment = Config.all({
  /** The address to listen on. */
  SHARNESS_HOST: Config.nonEmptyString("SHARNESS_HOST"),
  /** The port to listen on. */
  SHARNESS_PORT: Config.port("SHARNESS_PORT"),
  /** A PostgreSQL connection URL (`postgres://user:password@host:5432/database`). */
  SHARNESS_DATABASE_URL: Config.redacted("SHARNESS_DATABASE_URL"),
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
  /** Default false. Whether monitoring infers the message types of a `say`. */
  SHARNESS_INFER_MESSAGE_TYPES: Config.boolean(
    "SHARNESS_INFER_MESSAGE_TYPES",
  ).pipe(Config.withDefault(false)),
  /** Default true. Whether the server publishes the built-in `message` norm. */
  SHARNESS_PLAIN_TEXT: Config.boolean("SHARNESS_PLAIN_TEXT").pipe(
    Config.withDefault(true),
  ),
});

/**
 * What every daemon reads.
 *
 * @category Server variables
 */
type ServerVariables = Config.Config.Success<typeof serverEnvironment>;

const parseJson = Schema.decodeUnknown(Schema.parseJson());

const decodeSignatures = Schema.decodeUnknown(signatureSettings);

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
 * The provider that judges the fields a norm describes. Without it, the
 * server blocks a message that includes a described string, list or record field.
 *
 * @category Decision provider variables
 */
type DecisionProviderVariables = Config.Config.Success<
  typeof decisionProviderEnvironment
>;

/** The settings the daemon started with. */
export class Settings extends Context.Tag("Settings")<
  Settings,
  Effect.Effect.Success<ReturnType<typeof loadSettings>>
>() {}

/** Reads the environment variables and the directory they name. */
const loadSettings = Effect.fn("loadSettings")(function* () {
  const server: ServerVariables = yield* read(serverEnvironment);
  const path = server.SHARNESS_DIRECTORY;
  const { normFiles, ...directory }: DirectoryContents =
    path === undefined
      ? { normFiles: [] }
      : yield* readDirectory(resolve(path));
  const builtIn = server.SHARNESS_PLAIN_TEXT ? [MESSAGE_NORM] : [];
  const parsed = yield* Effect.mapError(
    Either.all(normFiles.map(parseNorm)),
    (reason) => settingsError(`The norms are invalid: ${reason}`),
  );
  const norms = [...builtIn, ...parsed];
  if (norms.length === 0) {
    return yield* settingsError("The norms are invalid: there is no norm");
  }
  const names = norms.map((norm) => norm.name);
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) {
    return yield* settingsError(
      `The norms are invalid: two norms are named ${repeated}`,
    );
  }
  yield* checkSignatures(norms, directory.signatures);
  const decisionProvider = yield* readDecisionProvider();
  if (server.SHARNESS_INFER_MESSAGE_TYPES && decisionProvider === undefined) {
    return yield* settingsError(
      "SHARNESS_INFER_MESSAGE_TYPES is on. Set SHARNESS_DECISION_PROVIDER_MODEL to the model that infers message types.",
    );
  }
  return {
    host: server.SHARNESS_HOST,
    port: server.SHARNESS_PORT,
    databaseUrl: server.SHARNESS_DATABASE_URL,
    adapters: server.SHARNESS_ADAPTERS,
    decisionProvider,
    inferMessageTypes: server.SHARNESS_INFER_MESSAGE_TYPES,
    norms,
    skill: normsSkill(norms),
    ...directory,
  };
});

/** Reads the settings. Fails with a `SettingsError` if any is missing or invalid. */
export const settingsLayer = Layer.effect(Settings, loadSettings());

/** A startup failure. Its message says what to fix and never contains a credential. */
class SettingsError extends Data.TaggedError("SettingsError")<{
  readonly message: string;
}> {}

/** A startup failure: the problem its caller describes, or the variables to set or correct. */
export function startupError(error: string | ConfigError.ConfigError) {
  const isProblem = Predicate.isString(error);
  return settingsError(isProblem ? error : problemsIn(error).join(" "));
}

/** A startup failure that says `message`. */
function settingsError(message: string) {
  return new SettingsError({ message });
}

/** Reads the variables, and fails with the ones that are missing or invalid. */
function read<A>(variables: Config.Config<A>) {
  return Effect.mapError(variables, startupError);
}

/** What the daemon read from its directory. */
interface DirectoryContents {
  /** The texts of the `.lisp` files in `norms`, in file name order. */
  readonly normFiles: readonly string[];
  /** The signatures monitoring runs. Undefined if the directory has no `signatures`. */
  readonly signatures?: SignatureSettings;
  /** The contents of the directory's `REVISION` file. Whoever publishes the directory writes it. */
  readonly revision?: string;
}

/**
 * Reads the norm files in `norms`, the signatures in `signatures` and the
 * revision in `REVISION`.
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
  const normFiles = yield* Effect.mapError(
    readFiles(join(directory, "norms"), ".lisp"),
    invalidDirectory("norms"),
  );
  const signatures = yield* Effect.mapError(
    readSignatures(join(directory, "signatures")),
    invalidDirectory("signatures"),
  );
  const contents: DirectoryContents = {
    normFiles: [...(normFiles?.values() ?? [])],
    signatures,
    revision: revision === "" ? undefined : revision,
  };
  return contents;
});

/**
 * The text of each file with the extension directly inside the directory, by
 * its name without the extension, in name order. Undefined if there is no
 * such directory.
 */
function readFiles(directory: string, extension: string) {
  return Effect.gen(function* () {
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
}

/** Fails with what is wrong with the `norms` or `signatures` directory. */
function invalidDirectory(name: string) {
  return (reason: string | { readonly message: string }) => {
    const message = Predicate.isString(reason) ? reason : reason.message;
    return settingsError(
      `The ${name} directory in SHARNESS_DIRECTORY is invalid: ${message}`,
    );
  };
}

/** Decodes each `.json` file as the signature its file name names. */
function readSignatures(directory: string) {
  return Effect.gen(function* () {
    const files = yield* readFiles(directory, ".json");
    if (files === undefined) {
      return undefined;
    }
    const signatures = new Map<string, unknown>();
    for (const [name, text] of files) {
      signatures.set(name, yield* parseJson(text));
    }
    return yield* decodeSignatures(Object.fromEntries(signatures));
  });
}

/** Fails if a signature names a norm or message type that is not published. */
function checkSignatures(
  norms: readonly Norm[],
  signatures: SignatureSettings = {},
) {
  return Effect.gen(function* () {
    for (const [signature, setting] of Records.toEntries(signatures)) {
      const { norm, messageType } = setting;
      const isPublished =
        messageType === undefined
          ? norm === undefined || norms.some(({ name }) => name === norm)
          : findMessageType(norms, messageType) !== undefined;
      if (!isPublished) {
        const named = messageType
          ? `${messageType.norm}.${messageType.type}`
          : norm;
        return yield* settingsError(
          `The signature ${signature} names ${named}, which is not published. Publish the norm or correct the signature.`,
        );
      }
    }
  });
}

/** The decision provider's settings, if its model is set. */
function readDecisionProvider() {
  return Effect.gen(function* () {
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
      minimumProbability:
        provider.SHARNESS_DECISION_PROVIDER_MINIMUM_PROBABILITY,
      timeoutMilliseconds:
        provider.SHARNESS_DECISION_PROVIDER_TIMEOUT_MILLISECONDS,
      maximumConcurrentChecks:
        provider.SHARNESS_DECISION_PROVIDER_MAXIMUM_CONCURRENT_CHECKS,
    };
  });
}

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
