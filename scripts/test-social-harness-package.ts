/** @file Verify the installed CLI and example norm from the packed tarball. */
import { Command, FileSystem } from "@effect/platform";
import { NodeContext, NodeRuntime } from "@effect/platform-node";
import { Console, Data, Effect, Schema } from "effect";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const NORM = join("examples", "meetings", "norms", "hold-then-confirm.lisp");

const PackageManifest = Schema.parseJson(
  Schema.Struct({
    name: Schema.String,
    packageManager: Schema.String,
  }),
);

const decodePackageManifest = Schema.decodeUnknown(PackageManifest);

const checkPackedPackage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const scratch = yield* fs.makeTempDirectoryScoped({
    prefix: "sharness-social-harness-pack-",
  });
  const manifestText = yield* fs.readFileString(join(ROOT, "package.json"));
  const { name, packageManager } = yield* decodePackageManifest(manifestText);

  yield* run(ROOT, "pnpm", "pack", "--pack-destination", scratch);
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
  const sharness = join(installedModules, ".bin", "sharness");
  const help = Command.make(sharness, "--help").pipe(
    Command.workingDirectory(consumer),
  );
  const usage = yield* Command.string(help);
  if (!usage.includes("$ sharness")) {
    return yield* new PackCheckError({
      message: `expected the installed sharness --help to print its usage, got:\n${usage}`,
    });
  }

  const installedNorm = yield* fs.readFileString(
    join(installedModules, name, NORM),
  );
  const repositoryNorm = yield* fs.readFileString(join(ROOT, NORM));
  if (installedNorm !== repositoryNorm) {
    return yield* new PackCheckError({
      message: "the packed example norm differs from the repository's",
    });
  }
  yield* Console.log("social-harness package consumer check passed");
}).pipe(Effect.scoped, Effect.withSpan("packedPackageCheck"));

class PackCheckError extends Data.TaggedError("PackCheckError")<{
  readonly message: string;
}> {}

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
