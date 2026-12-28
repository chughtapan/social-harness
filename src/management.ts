/** @file Publishes validated revisions and switches agent traffic between them. */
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
  Scope,
} from "effect";
import express, { type Express, type RequestHandler } from "express";
import { timingSafeEqual } from "node:crypto";
import {
  decodeUpdate,
  type Files,
  type Revision,
  Revisions,
  type Update,
} from "./revisions.js";

const MANAGEMENT_PORT = Config.port("SHARNESS_MANAGEMENT_PORT");

const managementEnvironment = Config.all({
  /** Listen on 127.0.0.1 at this port. Omit it to load the directory from disk at every startup. */
  SHARNESS_MANAGEMENT_PORT: MANAGEMENT_PORT,
  /** Required bearer key for all management requests when the port is set. */
  SHARNESS_MANAGEMENT_KEY: Config.redacted(
    Config.nonEmptyString("SHARNESS_MANAGEMENT_KEY"),
  ),
});

/**
 * On first use the server saves the startup directory. Subsequent starts load
 * the last published revision from PostgreSQL.
 *
 * @category Server variables
 */
type ManagementVariables = Config.Config.Success<typeof managementEnvironment>;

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

/** Validate before pausing requests. Keep the old harness alive until publication succeeds. */
export const managedHarness = Effect.fn("managedHarness")(function* <A, R, B>(
  key: Redacted.Redacted,
  bootstrap: Effect.Effect<{ files: Files; revision: string }, string, B>,
  validate: (files: Files) => Effect.Effect<A, StartupError>,
  start: (config: A) => Effect.Effect<Harness, StartupError, R | Scope.Scope>,
) {
  const store = yield* Revisions;
  const saved = yield* store.latest;
  const initial = saved ?? (yield* bootstrap);
  const config = yield* validate(initial.files);
  // Close the serving revision after the listeners and their requests.
  let scope = yield* Scope.make();
  yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
  let active = yield* Scope.extend(start(config), scope);
  const first =
    saved ?? (yield* store.publish(null, initial.files, initial.revision));
  if (!first) {
    return yield* Effect.fail(
      "Another process initialized the configuration. Restart sharness.",
    );
  }
  let serving = first.revision;
  const monitor = yield* FiberHandle.make<unknown, never>();
  yield* FiberHandle.run(monitor, active.join);

  const { traffic, exclusive, drain } = yield* trafficRouter(() => active.app);
  const publish = Effect.fn("publishRevision")(function* (body: unknown) {
    const change = yield* decodeUpdate(body).pipe(
      Effect.mapError(() => "Invalid parent, files or note."),
    );
    if (change.parent !== serving) {
      return undefined;
    }
    const validated = yield* validate(change.files);
    return yield* exclusive(Effect.scoped(activate(validated, change)));
  });

  function activate(validated: A, { parent, files, note }: Update) {
    return Effect.gen(function* () {
      const candidate = yield* Effect.acquireRelease(
        Scope.make(),
        (child, exit) =>
          child === scope ? Effect.void : Scope.close(child, exit),
      );
      const ready = Effect.gen(function* () {
        yield* drain;
        yield* active.drain;
        const next = yield* Scope.extend(start(validated), candidate);
        yield* next.drain;
        return next;
      });
      const next = yield* Effect.timeoutFail(ready, {
        duration: "60 seconds",
        onTimeout: () => "Reload timed out.",
      });
      // After the insert, finish the handoff before admitting requests.
      const commit = Effect.gen(function* () {
        const row = yield* store.publish(parent, files, note);
        if (!row) {
          return undefined;
        }
        const previous = scope;
        scope = candidate;
        active = next;
        serving = row.revision;
        yield* FiberHandle.run(monitor, next.join);
        yield* Scope.close(previous, Exit.void);
        return row;
      });
      return yield* Effect.uninterruptible(commit);
    });
  }

  const management = yield* managementApp(key, () => serving, publish);
  return {
    traffic,
    management,
    revision: serving,
    join: FiberHandle.join(monitor),
  };
});

interface Harness {
  readonly app: Express;
  readonly drain: Effect.Effect<void>;
  readonly join: Effect.Effect<void>;
}

type StartupError = string | ConfigError.ConfigError;

const managementApp = Effect.fn("managementApp")(function* <R>(
  key: Redacted.Redacted,
  serving: () => string,
  publish: (
    body: unknown,
  ) => Effect.Effect<Revision | undefined, StartupError, R>,
) {
  const store = yield* Revisions;
  const run = yield* FiberSet.makeRuntimePromise<R>();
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
  const status = Effect.map(store.latestId, (published) => ({
    published,
    serving: serving(),
    reloadFailure,
  }));
  function read(query: Effect.Effect<unknown, string>): RequestHandler {
    return (...[, response]) =>
      run(Effect.map(query, (value) => response.json(value)));
  }
  app.get("/revision", read(store.latest));
  app.get("/revisions", read(store.history));
  app.get("/status", read(status));

  const publication = yield* Effect.makeSemaphore(1);
  app.put("/revision", express.json({ limit: "4mb" }), (request, response) => {
    const result = publish(request.body).pipe(
      Effect.matchCause({
        onFailure: (cause) => {
          const error = Option.getOrUndefined(Cause.failureOption(cause));
          reloadFailure =
            typeof error === "string"
              ? error
              : "Could not activate this revision.";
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

// Requests share the lock only while registering. Publication holds it through the switch.
const trafficRouter = Effect.fn("trafficRouter")(function* (
  current: () => Express,
) {
  const traffic = express();
  const requests = yield* FiberSet.make<unknown, never>();
  const admission = yield* Effect.makeSemaphore(1);
  const exclusive = admission.withPermits(1);
  const run = yield* FiberSet.makeRuntimePromise();
  traffic.use((request, response, next) => {
    const dispatch = Effect.async<undefined>((resume) => {
      function finished() {
        resume(Effect.succeed(undefined));
      }
      if (response.destroyed) {
        finished();
        return;
      }
      response.once("close", finished);
      current()(request, response, next);
    });
    return run(
      Effect.gen(function* () {
        const fiber = yield* exclusive(FiberSet.run(requests, dispatch));
        yield* Fiber.join(fiber);
      }),
    );
  });
  return { traffic, exclusive, drain: FiberSet.awaitEmpty(requests) };
});
