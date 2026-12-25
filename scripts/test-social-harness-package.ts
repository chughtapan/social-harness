/**
 * @file Packs the package, installs the tarball in a scratch project, and checks that the installed `sharnessd` prints its usage and that a shipped example norm is the repository's.
 *
 * Start at {@link checkPackedPackage}.
 */
import { Command, FileSystem } from "@effect/platform";
import { NodeContext, NodeRuntime } from "@effect/platform-node";
import { Console, Data, Effect, Schema } from "effect";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const checkPackedPackage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const scratch = yield* fs.makeTempDirectoryScoped({
    prefix: "sharness-social-harness-pack-",
  });
  const manifestText = yield* fs.readFileString(join(root, "package.json"));
  const { name, packageManager } = yield* decodePackageManifest(manifestText);

  yield* run(root, "pnpm", "pack", "--pack-destination", scratch);
  const [tarball] = yield* fs.readDirectory(scratch);
  const tarballPath = join(scratch, tarball ?? "");

  const consumer = join(scratch, "consumer");
  const consumerManifest = {
    name: "sharness-packed-consumer",
    private: true,
    packageManager,
    dependencies: { [name]: `file:${tarballPath}` },
  };
  yield* fs.makeDirectory(consumer);
  yield* fs.writeFileString(
    join(consumer, "package.json"),
    JSON.stringify(consumerManifest),
  );
  yield* run(consumer, "pnpm", "install", "--prefer-offline");

  const installedModules = join(consumer, "node_modules");
  const sharnessd = join(installedModules, ".bin", "sharnessd");
  const help = Command.make(sharnessd, "--help").pipe(
    Command.workingDirectory(consumer),
  );
  const usage = yield* Command.string(help);
  if (!usage.includes("Usage: sharnessd")) {
    return yield* new PackCheckError({
      message: `expected the installed sharnessd --help to print its usage, got:\n${usage}`,
    });
  }

  const installedNorm = yield* fs.readFileString(
    join(installedModules, name, norm),
  );
  const repositoryNorm = yield* fs.readFileString(join(root, norm));
  if (installedNorm !== repositoryNorm) {
    return yield* new PackCheckError({
      message: "the packed example norm differs from the repository's",
    });
  }
  yield* Console.log("social-harness package consumer check passed");
}).pipe(Effect.scoped, Effect.withSpan("packedPackageCheck"));

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const norm = join("examples", "meetings", "norms", "hold-then-confirm.lisp");

/** The fields of the root `package.json` that the check reads. */
const PackageManifest = Schema.parseJson(
  Schema.Struct({
    name: Schema.String,
    packageManager: Schema.String,
  }),
);

const decodePackageManifest = Schema.decodeUnknown(PackageManifest);

/** A check of the packed package that did not hold. */
class PackCheckError extends Data.TaggedError("PackCheckError")<{
  readonly message: string;
}> {}

/** Runs a command in `cwd` with its output shown, and fails unless it exits with zero. */
const run = Effect.fnUntraced(function* (
  cwd: string,
  command: string,
  ...args: readonly string[]
) {
  const shown = Command.make(command, ...args).pipe(
    Command.workingDirectory(cwd),
    Command.stdout("inherit"),
    Command.stderr("inherit"),
  );
  const exitCode = yield* Command.exitCode(shown);
  if (exitCode !== 0) {
    const commandLine = [command, ...args].join(" ");
    return yield* new PackCheckError({
      message: `${commandLine} exited with ${exitCode}`,
    });
  }
});

const checkWithNode = Effect.provide(checkPackedPackage, NodeContext.layer);
NodeRuntime.runMain(checkWithNode);
