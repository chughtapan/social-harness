/**
 * @file SPIKE. Revisions of the directory the server enforces, stored as
 * events. A revision holds every file of the directory. The live revision is
 * the last one in the store.
 */
import type { SqlClient } from "@effect/sql";
import type { PgClient } from "@effect/sql-pg/PgClient";
import { Data, Effect, Either, Schema, Stream } from "effect";
import { signatureSettings } from "./monitoring/index.js";
import { compileNorms, messageNorms } from "./norms/index.js";

/** The conversation ID that revision and serving events are stored under. */
export const DIRECTORY_STREAM = "sharness:directory";

const CHANNEL = "sharness_revision";

/** The text of each file by its path, such as `norms/booking.lisp` or `signatures/haggle.json`. */
export type DirectoryFiles = Readonly<Record<string, string>>;

/** A stored revision. Its position in the event store names it. */
export interface Revision {
  readonly position: string;
  readonly files: DirectoryFiles;
  /** The revision this one replaced, or `0` for the first. */
  readonly parent: string;
  /** Why it was published, if the publisher said. */
  readonly note?: string;
  readonly timestamp: number;
}

/** The directory could not be published or served. `message` says what to fix. */
export class RevisionError extends Data.TaggedError("RevisionError")<{
  readonly reason: "stale" | "invalid";
  readonly message: string;
}> {}

const decodeSignatures = Schema.decodeUnknownEither(signatureSettings);
const parseJson = Schema.decodeUnknownEither(Schema.parseJson());

/** Compiles a directory's files into what the daemon enforces, or says what is wrong with them. */
export function compileDirectory(files: DirectoryFiles) {
  return Either.gen(function* () {
    const paths = Object.keys(files).sort();
    const unknown = paths.find(
      (path) => !/^norms\/[^/]+\.lisp$|^signatures\/[^/]+\.json$/.test(path),
    );
    if (unknown !== undefined) {
      return yield* Either.left(
        `${unknown} is neither norms/<name>.lisp nor signatures/<name>.json`,
      );
    }
    const documents = paths
      .filter((path) => path.startsWith("norms/"))
      .map((path) => files[path] ?? "");
    const norms =
      documents.length === 0
        ? messageNorms
        : yield* Either.mapLeft(
            compileNorms(documents),
            (reason) => `norms: ${reason}`,
          );
    const named: Record<string, unknown> = {};
    for (const path of paths.filter((path) => path.startsWith("signatures/"))) {
      const name = path.slice("signatures/".length, -".json".length);
      named[name] = yield* Either.mapLeft(
        parseJson(files[path]),
        () => `${path} is not JSON`,
      );
    }
    const signatures = yield* Either.mapLeft(
      decodeSignatures(named),
      (error) => `signatures: ${error.message}`,
    );
    return { norms, signatures };
  });
}

/** What the daemon enforces of one revision. */
export type CompiledDirectory = Either.Either.Right<
  ReturnType<typeof compileDirectory>
>;

interface RevisionRow {
  readonly position: string;
  readonly timestamp: string;
  readonly payload: {
    readonly files: DirectoryFiles;
    readonly parent: string;
    readonly note?: string;
  };
}

function revisionOf(row: RevisionRow): Revision {
  return {
    position: row.position,
    timestamp: Number(row.timestamp),
    ...row.payload,
  };
}

/** The revision operations of an open event store. */
export function revisionStore(sql: SqlClient.SqlClient, pg: PgClient) {
  const list = (limit: number) =>
    sql<RevisionRow>`SELECT position::text AS position, occurred_at_ms::text AS timestamp, payload
      FROM events
      WHERE conversation_id = ${DIRECTORY_STREAM} AND payload ->> 'type' = 'revision'
      ORDER BY position DESC LIMIT ${limit}`.pipe(
      Effect.map((rows) => rows.map(revisionOf)),
    );
  const latest = Effect.map(list(1), (rows) => rows[0]);

  /**
   * Stores the files as the live revision if they compile and `parent` is
   * still the live revision. Every daemon on the store is told.
   */
  const publish = Effect.fn("publishRevision")(function* (
    files: DirectoryFiles,
    parent: string,
    note?: string,
  ) {
    const compiled = compileDirectory(files);
    if (Either.isLeft(compiled)) {
      return yield* new RevisionError({
        reason: "invalid",
        message: compiled.left,
      });
    }
    const storing = Effect.gen(function* () {
      yield* sql`SELECT pg_advisory_xact_lock(1)`;
      const live = (yield* latest)?.position ?? "0";
      if (live !== parent) {
        return yield* new RevisionError({
          reason: "stale",
          message: `The live revision is ${live}, not ${parent}. Read it, apply the change to it and publish again.`,
        });
      }
      const payload = JSON.stringify({ type: "revision", files, parent, note });
      const [row] = yield* sql<{
        position: string;
      }>`INSERT INTO events (conversation_id, occurred_at_ms, payload)
        VALUES (${DIRECTORY_STREAM}, ${Date.now()}, ${payload}::jsonb)
        RETURNING position::text AS position`;
      const position = row?.position ?? "0";
      yield* sql`SELECT pg_notify(${CHANNEL}, ${position})`;
      return position;
    });
    return yield* sql.withTransaction(storing);
  });

  return {
    latest,
    list,
    publish,
    /** The position of each revision published from now on. */
    published: pg.listen(CHANNEL).pipe(Stream.orDie),
  };
}
