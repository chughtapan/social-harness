/** @file Publishes configuration revisions and reports which revision the server is using. */
import { SqlClient } from "@effect/sql";
import {
  Cause,
  Config,
  type ConfigError,
  Effect,
  Exit,
  Fiber,
  FiberHandle,
  FiberSet,
  Option,
  Redacted,
  Schema,
  Scope,
} from "effect";
import express, { type RequestHandler } from "express";
import { timingSafeEqual } from "node:crypto";

const MANAGEMENT_PORT = Config.port("SHARNESS_MANAGEMENT_PORT");

const managementEnvironment = Config.all({
  /** Listen on 127.0.0.1 at this port (1 to 65535). Omit it to read the directory from disk at every startup. */
  SHARNESS_MANAGEMENT_PORT: MANAGEMENT_PORT,
  /** A nonempty bearer key for all management requests. Required when the port is set. */
  SHARNESS_MANAGEMENT_KEY: Config.redacted(
    Config.nonEmptyString("SHARNESS_MANAGEMENT_KEY"),
  ),
});

/**
 * With the [management API](/reference/management) enabled, `sharness` saves
 * the startup directory on first use. Later starts load the last published
 * revision from PostgreSQL and ignore changes on disk.
 *
 * @category Server variables
 */
type ManagementVariables = Config.Config.Success<typeof managementEnvironment>;

const DirectoryFiles = Schema.Record({
  key: Schema.String.pipe(
    Schema.pattern(
      /^(?:norms\/[^/\\\0]+\.lisp|(?:rules|signatures)\/[^/\\\0]+\.json)$/u,
    ),
  ),
  value: Schema.String,
});

/** File contents by path relative to the configuration directory. */
export type DirectoryFiles = typeof DirectoryFiles.Type;

const RevisionUpdate = Schema.Struct({
  /** The revision ID returned by `GET /revision`. */
  parent: Schema.String.pipe(Schema.pattern(/^[1-9]\d{0,18}$/u)),
  /** Supply the entire directory. Omitting a file removes it. */
  files: DirectoryFiles,
  /** Up to 2,000 UTF-16 code units. */
  note: Schema.optional(Schema.String.pipe(Schema.maxLength(2000))),
});

/**
 * An operator reads the configuration from `sharness` and sends back a
 * complete directory with the revision ID they read.
 *
 * With the [management port](/reference/configuration#managementvariables)
 * set to `9001`, read the directory at `http://127.0.0.1:9001/revision`.
 * Send `Authorization: Bearer KEY` on every request. Replace `KEY` with
 * the value of `SHARNESS_MANAGEMENT_KEY`. Anyone with the key can publish.
 * A missing or incorrect key returns 401.
 *
 * - `GET /revision` returns the published [revision](#revision).
 * - `PUT /revision` accepts an `application/json` body with the fields below.
 *   It returns the new revision once the server is using it.
 * - `GET /revisions` returns an array of [revision summaries](#revisionsummary),
 *   newest first.
 * - `GET /status` returns the [status](#revisionstatus) of the running server.
 *
 * Use file names relative to the deployment directory. Each value is the
 * file's text. The server accepts `.lisp` files directly under `norms/` and
 * `.json` files directly under `rules/` and `signatures/`. A rule file name
 * starts with its priority, as in `rules/10-limit.json`.
 *
 * During a reload, new sends wait for earlier sends and closures to finish
 * and for the server to prepare the next revision. If these steps take more
 * than 60 seconds, the server returns 422 and processes waiting sends under
 * the previous revision. MCP event subscriptions stay open.
 *
 * | PUT response | What to do |
 * | --- | --- |
 * | 400 | Correct the malformed JSON. |
 * | 409 | The parent is stale. Read the published revision again and reconcile your changes. |
 * | 413 | Reduce the request body to 4 MiB or less. |
 * | 422 | Read `error` for details about invalid fields or a failed reload. The previous revision stays in use. |
 *
 * @category Configuration revisions
 */
type RevisionUpdate = typeof RevisionUpdate.Type;

const decodeRevisionUpdate = Schema.decodeUnknown(RevisionUpdate, {
  onExcessProperty: "error",
});

/** Ignore management credentials unless the listener is enabled. */
export const managementConfig = Effect.gen(function* () {
  if (Option.isNone(yield* Config.option(MANAGEMENT_PORT))) {
    return undefined;
  }
  const variables: ManagementVariables = yield* managementEnvironment;
  return {
    host: "127.0.0.1",
    port: variables.SHARNESS_MANAGEMENT_PORT,
    key: variables.SHARNESS_MANAGEMENT_KEY,
  };
}).pipe(Effect.withSpan("managementConfig"));

/** Validate before pausing sends. Keep the previous revision if publication fails. */
export const manageDirectory = Effect.fn("manageDirectory")(function* <
  DirectoryConfig,
  Services extends {
    readonly join: Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
  },
  R,
  DirectorySource,
>(
  key: Redacted.Redacted,
  directory: Effect.Effect<
    { files: DirectoryFiles; revision: string },
    string,
    DirectorySource
  >,
  validate: (
    files: DirectoryFiles,
  ) => Effect.Effect<DirectoryConfig, StartupError>,
  start: (
    config: DirectoryConfig,
  ) => Effect.Effect<Services, StartupError, R | Scope.Scope>,
) {
  yield* createRevisionHistory;
  const saved = yield* readPublishedRevision;
  const initial = saved ?? (yield* directory);
  const initialConfig = yield* validate(initial.files);
  let scope = yield* Scope.make();
  yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
  let services = yield* Scope.extend(start(initialConfig), scope);
  const first =
    saved ?? (yield* publishRevision(null, initial.files, initial.revision));
  if (!first) {
    return yield* Effect.fail(
      "Another process initialized the configuration. Restart sharness.",
    );
  }
  let serving = first.revision;
  const monitoring = yield* FiberHandle.make<unknown, never>();
  yield* FiberHandle.run(monitoring, services.join);
  const operations = yield* FiberSet.make();
  const admission = yield* Effect.makeSemaphore(1);
  const exclusive = admission.withPermits(1);

  // Reload waits for each operation to finish or complete cancellation.
  function withRevision<A, E>(
    operation: (current: Services) => Effect.Effect<A, E>,
  ) {
    const work = Effect.suspend(() => operation(services));
    return Effect.gen(function* () {
      const fiber = yield* exclusive(FiberSet.run(operations, work));
      return yield* Fiber.join(fiber).pipe(
        Effect.onInterrupt(() => Fiber.interrupt(fiber)),
      );
    });
  }

  const updateDirectory = Effect.fn("updateDirectory")(function* (
    body: unknown,
  ) {
    const update = yield* decodeRevisionUpdate(body).pipe(
      Effect.mapError(() => "Invalid parent, files or note."),
    );
    if (update.parent !== serving) {
      return undefined;
    }
    const config = yield* validate(update.files);
    return yield* exclusive(Effect.scoped(reload(config, update)));
  });

  function reload(
    config: DirectoryConfig,
    { parent, files, note }: RevisionUpdate,
  ) {
    return Effect.gen(function* () {
      const nextScope = yield* Effect.acquireRelease(
        Scope.make(),
        (child, exit) =>
          child === scope ? Effect.void : Scope.close(child, exit),
      );
      const prepare = Effect.gen(function* () {
        yield* FiberSet.awaitEmpty(operations);
        yield* services.drain;
        const next = yield* Scope.extend(start(config), nextScope);
        yield* next.drain;
        return next;
      });
      const next = yield* Effect.timeoutFail(prepare, {
        duration: "60 seconds",
        onTimeout: () => "Reload timed out.",
      });
      // After publication, finish switching before admitting another revision-dependent conversation operation.
      const commit = Effect.gen(function* () {
        const revision = yield* publishRevision(parent, files, note);
        if (!revision) {
          return undefined;
        }
        const previous = scope;
        scope = nextScope;
        services = next;
        serving = revision.revision;
        yield* FiberHandle.run(monitoring, next.join);
        yield* Scope.close(previous, Exit.void);
        return revision;
      });
      return yield* Effect.uninterruptible(commit);
    });
  }

  const app = yield* managementApp(key, () => serving, updateDirectory);
  return {
    app,
    current: () => services,
    withRevision,
    initialRevision: serving,
    join: FiberHandle.join(monitoring),
  };
});

type StartupError = string | ConfigError.ConfigError;

const managementApp = Effect.fn("managementApp")(function* <R>(
  key: Redacted.Redacted,
  serving: () => string,
  updateDirectory: (
    body: unknown,
  ) => Effect.Effect<Revision | undefined, StartupError, R>,
) {
  const run = yield* FiberSet.makeRuntimePromise<R | SqlClient.SqlClient>();
  const app = express();
  const expected = Buffer.from("Bearer " + Redacted.value(key));
  app.use((request, response, next) => {
    response.set("Cache-Control", "no-store");
    const auth = Buffer.from(request.headers.authorization ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      response.sendStatus(401);
      return;
    }
    next();
  });

  let reloadFailure: string | null = null;
  const status = Effect.map(
    readPublishedId,
    (published): RevisionStatus => ({
      published,
      serving: serving(),
      reloadFailure,
    }),
  );
  function respond(
    query: Effect.Effect<unknown, string, SqlClient.SqlClient>,
  ): RequestHandler {
    return (...[, response]) =>
      run(Effect.map(query, (value) => response.json(value)));
  }
  app.get("/revision", respond(readPublishedRevision));
  app.get("/revisions", respond(readRevisionHistory));
  app.get("/status", respond(status));

  const publication = yield* Effect.makeSemaphore(1);
  app.put("/revision", express.json({ limit: "4mb" }), (request, response) => {
    const result = updateDirectory(request.body).pipe(
      Effect.matchCause({
        onFailure: (cause) => {
          const error = Option.getOrUndefined(Cause.failureOption(cause));
          reloadFailure =
            typeof error === "string"
              ? error
              : "Could not reload this revision.";
          return response.status(422).json({ error: reloadFailure });
        },
        onSuccess: (revision) => {
          if (!revision) {
            return response.status(409).json({ error: "Stale parent." });
          }
          reloadFailure = null;
          return response.json(revision);
        },
      }),
      publication.withPermits(1),
    );
    return run(result);
  });
  return app;
});

/** @category Configuration revisions */
interface RevisionStatus {
  /** The latest revision ID saved by the server. */
  readonly published: string;
  /** The revision ID the server uses for new messages. */
  readonly serving: string;
  /**
   * The `error` from the latest `422` response to `PUT /revision` since
   * startup. A successful publication clears it.
   */
  readonly reloadFailure: string | null;
}

const createRevisionHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS sharness_revisions (
    revision bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    parent bigint UNIQUE REFERENCES sharness_revisions(revision),
    files jsonb NOT NULL, note text, created_at_ms bigint NOT NULL
  )`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS sharness_initial_revision ON
    sharness_revisions ((parent IS NULL)) WHERE parent IS NULL`;
}).pipe(Effect.mapError(databaseError));

const readPublishedRevision = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [revision] =
    yield* sql<Revision>`SELECT revision::text, parent::text, files, note
    FROM sharness_revisions r ORDER BY r.revision DESC LIMIT 1`;
  return revision;
}).pipe(Effect.mapError(databaseError));

const readPublishedId = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const query = sql<{ revision: string }>`SELECT revision::text
    FROM sharness_revisions r ORDER BY r.revision DESC LIMIT 1`;
  const { revision } = yield* Effect.head(query);
  return revision;
}).pipe(Effect.mapError(databaseError));

const readRevisionHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<RevisionSummary>`SELECT revision::text, parent::text, note, created_at_ms::text
    FROM sharness_revisions r ORDER BY r.revision DESC`;
}).pipe(Effect.mapError(databaseError));

// A parent, including the empty history, can have only one successor.
const publishRevision = Effect.fn("publishRevision")(function* (
  parent: string | null,
  files: DirectoryFiles,
  note?: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [revision] =
    yield* sql<Revision>`INSERT INTO sharness_revisions (parent, files, note, created_at_ms)
    VALUES (${parent}, ${JSON.stringify(files)}::jsonb, ${note ?? null}, (extract(epoch from clock_timestamp()) * 1000)::bigint)
    ON CONFLICT DO NOTHING RETURNING revision::text, parent::text, files, note`;
  return revision;
}, Effect.mapError(databaseError));

/**
 * The first revision has no parent. Its note is the directory's `REVISION`
 * or `unknown` if that file is missing or empty.
 *
 * @category Configuration revisions
 */
interface Revision {
  readonly revision: string;
  readonly parent: string | null;
  readonly files: RevisionUpdate["files"];
  readonly note: string | null;
}

/**
 * The decimal string `created_at_ms` gives the publication time in milliseconds
 * since the Unix epoch.
 *
 * @category Configuration revisions
 */
type RevisionSummary = Omit<Revision, "files"> &
  Record<"created_at_ms", string>;

function databaseError() {
  return "Could not access Social Harness configuration history.";
}
