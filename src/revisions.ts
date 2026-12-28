/** @file Stores complete deployment directories in publication order. */
import { SqlClient } from "@effect/sql";
import { Context, Effect, Layer, Schema } from "effect";

const Files = Schema.Record({
  key: Schema.String.pipe(
    Schema.pattern(
      /^(?:norms\/[^/\\\0]+\.lisp|(?:rules|signatures)\/[^/\\\0]+\.json)$/u,
    ),
  ),
  value: Schema.String,
});
/** Relative paths to file contents. Omitted files disappear on publication. */
export type Files = typeof Files.Type;

const Update = Schema.Struct({
  parent: Schema.String.pipe(Schema.pattern(/^[1-9]\d{0,18}$/u)),
  files: Files,
  note: Schema.optional(Schema.String.pipe(Schema.maxLength(2000))),
});

/** Publication replaces every file, including those the publisher did not edit. */
export type Update = typeof Update.Type;

/** A publisher supplies the revision it read and the entire replacement directory. */
export const decodeUpdate = Schema.decodeUnknown(Update, {
  onExcessProperty: "error",
});

/** The initial revision has no parent. */
export interface Revision {
  readonly revision: string;
  readonly parent: string | null;
  readonly files: Files;
  readonly note: string | null;
}

/** Publication returns no revision when another writer has used the same parent. */
export type Revisions = Effect.Effect.Success<typeof createRevisions>;
/** The deployment's configuration history. */
export const Revisions = Context.GenericTag<Revisions>("Revisions");

const createRevisions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS sharness_revisions (
    revision bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    parent bigint UNIQUE REFERENCES sharness_revisions(revision),
    files jsonb NOT NULL, note text, created_at_ms bigint NOT NULL
  )`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS sharness_initial_revision ON
    sharness_revisions ((parent IS NULL)) WHERE parent IS NULL`;

  const current = sql<Revision>`SELECT revision::text, parent::text, files, note
    FROM sharness_revisions r ORDER BY r.revision DESC LIMIT 1`.pipe(
    Effect.map((rows) => rows[0]),
    Effect.mapError(databaseError),
  );
  const published = sql<{ revision: string }>`SELECT revision::text
    FROM sharness_revisions r ORDER BY r.revision DESC LIMIT 1`.pipe(
    Effect.map((rows) => rows[0]?.revision),
    Effect.mapError(databaseError),
  );
  const history =
    sql<HistoryEntry>`SELECT revision::text, parent::text, note, created_at_ms::text
    FROM sharness_revisions r ORDER BY r.revision DESC`.pipe(
      Effect.mapError(databaseError),
    );

  // A parent, including the empty history, can have only one successor.
  function publish(parent: string | null, files: Files, note?: string) {
    return sql<Revision>`INSERT INTO sharness_revisions (parent, files, note, created_at_ms)
      VALUES (${parent}, ${JSON.stringify(files)}::jsonb, ${note ?? null}, (extract(epoch from clock_timestamp()) * 1000)::bigint)
      ON CONFLICT DO NOTHING RETURNING revision::text, parent::text, files, note`.pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(databaseError),
    );
  }
  return { current, published, history, publish };
});

type HistoryEntry = Omit<Revision, "files"> & Record<"created_at_ms", string>;

function databaseError() {
  return "Could not access Social Harness configuration history.";
}

/** Creates the history on the first managed startup. */
export const revisionsLayer = Layer.effect(Revisions, createRevisions).pipe(
  Layer.mapError(databaseError),
);
