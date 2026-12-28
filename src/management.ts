/** @file Serves configuration history and switches the running harness between revisions. */
import {
  Cause,
  Config,
  type ConfigError,
  Deferred,
  Effect,
  ExecutionStrategy,
  Exit,
  Option,
  Redacted,
  Runtime,
  Scope,
} from "effect";
import express, { type Express } from "express";
import { timingSafeEqual } from "node:crypto";
import {
  contents,
  decodeUpdate,
  type Directory,
  revisions,
} from "./revisions.js";

/** Management is opt-in and listens only on loopback. */
export const managementConfig = Effect.gen(function* () {
  const port = yield* Config.option(Config.port("SHARNESS_MANAGEMENT_PORT"));
  if (Option.isNone(port)) {
    return undefined;
  }
  const key = yield* Config.redacted(
    Config.nonEmptyString("SHARNESS_MANAGEMENT_KEY"),
  );
  const statusKey = yield* Config.option(
    Config.redacted(Config.nonEmptyString("SHARNESS_STATUS_KEY")),
  );
  return { port: port.value, key, statusKey: Option.getOrUndefined(statusKey) };
}).pipe(Effect.withSpan("managementConfig"));

interface Generation {
  readonly app: Express;
  readonly drain: Effect.Effect<void>;
  readonly join: Effect.Effect<void>;
}

type StartupError = string | ConfigError.ConfigError;
type Prepare = (
  directory: Directory,
) => Effect.Effect<
  Effect.Effect<Generation, StartupError, Scope.Scope>,
  StartupError
>;

/** The running process owns both listeners. Only the agent routes change on reload. */
export const managedHarness = Effect.fn("managedHarness")(function* <R>(
  config: NonNullable<Effect.Effect.Success<typeof managementConfig>>,
  bootstrap: Effect.Effect<Directory, string, R>,
  prepare: Prepare,
) {
  const store = yield* revisions();
  const root = yield* Effect.scope;
  const run = Runtime.runPromise(yield* Effect.runtime());
  const failure = yield* Deferred.make<never>();
  const saved = yield* store.current;
  const initial = saved
    ? contents(saved.files, saved.revision)
    : yield* bootstrap;
  let active = yield* start(root, yield* prepare(initial));
  const first = saved ?? (yield* store.seed(initial));
  if (!first) {
    return yield* Effect.fail(
      "Another process initialized the configuration. Restart sharness.",
    );
  }
  let serving = first.revision;
  let reloadFailure: string | null = null;
  const watch = (generation: typeof active) =>
    supervise(generation, failure, () => active === generation);
  yield* watch(active);

  const { traffic, exclusive } = yield* trafficRouter(() => active.app);
  const management = managementApp(config);
  const publication = yield* Effect.makeSemaphore(1);
  const update = Effect.fn("publishRevision")(function* (body: unknown) {
    const change = yield* decodeUpdate(body).pipe(
      Effect.mapError(() => "Invalid parent, files or note."),
    );
    if (change.parent !== serving) {
      return { status: 409, body: { error: "Stale parent." } };
    }
    const build = yield* prepare(contents(change.files, change.parent));
    const activate = Effect.gen(function* () {
      yield* active.drain;
      const next = yield* start(root, build);
      const commit = Effect.gen(function* () {
        const row = yield* store.publish(
          change.parent,
          change.files,
          change.note,
        );
        if (!row) {
          return { status: 409, body: { error: "Stale parent." } };
        }
        const previous = active;
        active = next;
        serving = row.revision;
        reloadFailure = null;
        yield* watch(next);
        yield* close(previous.scope);
        return { status: 200, body: row };
      });
      const ready = Effect.gen(function* () {
        yield* next.drain;
        return yield* Effect.uninterruptible(commit);
      });
      return yield* ready.pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            active === next ? Effect.void : close(next.scope),
          ),
        ),
      );
    });
    return yield* exclusive(activate).pipe(
      Effect.timeoutFail({
        duration: "60 seconds",
        onTimeout: () => "Reload timed out.",
      }),
    );
  });

  const status = Effect.map(store.current, (row) => ({
    published: row?.revision,
    serving,
    reloadFailure,
  }));
  mountReads(
    management,
    new Map<string, Effect.Effect<unknown, string>>([
      ["/revision", store.current],
      ["/revisions", store.history],
      ["/status", status],
    ]),
  );
  management.put(
    "/revision",
    express.json({ limit: "4mb" }),
    (request, response) => {
      const publishing = update(request.body).pipe(
        Effect.catchAllCause((cause) =>
          Effect.sync(() => {
            const error = Option.getOrUndefined(Cause.failureOption(cause));
            reloadFailure =
              typeof error === "string"
                ? error
                : "Could not activate this revision.";
            return { status: 422, body: { error: reloadFailure } };
          }),
        ),
        publication.withPermits(1),
      );
      return run(
        Effect.map(publishing, (result) =>
          response.status(result.status).json(result.body),
        ),
      );
    },
  );
  return {
    traffic,
    management,
    revision: serving,
    join: Deferred.await(failure),
  };
});

const close = (scope: Scope.CloseableScope) => Scope.close(scope, Exit.void);

function managementApp({
  key,
  statusKey,
}: NonNullable<Effect.Effect.Success<typeof managementConfig>>) {
  const app = express();
  const expected = Buffer.from("Bearer " + Redacted.value(key));
  const reader = statusKey
    ? Buffer.from("Bearer " + Redacted.value(statusKey))
    : undefined;
  app.use((request, response, next) => {
    response.set("Cache-Control", "no-store");
    const auth = Buffer.from(request.headers.authorization ?? "");
    const matches = (value: Buffer) =>
      auth.length === value.length && timingSafeEqual(auth, value);
    const readOnly = request.method === "GET" && request.path === "/status";
    if (!matches(expected) && !(readOnly && reader && matches(reader))) {
      response.sendStatus(401);
      return;
    }
    next();
  });
  return app;
}

// A publication takes all permits. Requests already using the old generation finish first.
const trafficRouter = Effect.fn("trafficRouter")(function* (
  current: () => Express,
) {
  const traffic = express();
  const permits = Number.MAX_SAFE_INTEGER;
  const requests = yield* Effect.makeSemaphore(permits);
  const admission = yield* Effect.makeLatch(true);
  const run = Runtime.runPromise(yield* Effect.runtime());
  traffic.use((request, response, next) => {
    const dispatch = Effect.gen(function* () {
      if (response.destroyed) {
        return;
      }
      const finished = yield* Deferred.make<undefined>();
      response.once("close", onClose(finished));
      current()(request, response, next);
      yield* Deferred.await(finished);
    });
    return run(admission.whenOpen(requests.withPermits(1)(dispatch)));
  });
  function exclusive<A, E>(activate: Effect.Effect<A, E>) {
    return Effect.gen(function* () {
      yield* admission.close;
      return yield* requests.withPermits(permits)(activate);
    }).pipe(Effect.ensuring(admission.open));
  }
  return { traffic, exclusive };
});
function start(
  root: Scope.Scope,
  build: Effect.Effect<Generation, StartupError, Scope.Scope>,
) {
  return Effect.gen(function* () {
    const scope = yield* Scope.fork(root, ExecutionStrategy.sequential);
    const generation = yield* Scope.extend(build, scope).pipe(
      Effect.onError(() => close(scope)),
    );
    return { ...generation, scope };
  });
}

function supervise(
  generation: Generation & { scope: Scope.CloseableScope },
  failure: Deferred.Deferred<never>,
  current: () => boolean,
) {
  return generation.join.pipe(
    Effect.onError((cause) =>
      Effect.when(Deferred.failCause(failure, cause), current),
    ),
    Effect.forkIn(generation.scope),
  );
}

function onClose(finished: Deferred.Deferred<undefined>) {
  return () => {
    Deferred.unsafeDone(finished, Effect.succeed(undefined));
  };
}

function mountReads(
  management: Express,
  read: Map<string, Effect.Effect<unknown, string>>,
) {
  management.get([...read.keys()], (request, response) => {
    const query = read.get(request.path);
    if (!query) {
      return response.sendStatus(404);
    }
    return Effect.runPromise(
      Effect.map(query, (value) => response.json(value)),
    );
  });
}
