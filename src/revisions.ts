/** @file Stores validated deployment directories and their publication history. */
import { SqlClient } from "@effect/sql";
import { Effect, Schema } from "effect";

/** Each map pairs a filename without its extension with the file's contents. */
export interface Directory {
  readonly norms: ReadonlyMap<string, string>;
  readonly rules: ReadonlyMap<string, string>;
  readonly signatures: ReadonlyMap<string, string>;
  readonly revision: string;
}

const path = Schema.String.pipe(
  Schema.pattern(
    /^(?:norms\/[^/\\\0]+\.lisp|(?:rules|signatures)\/[^/\\\0]+\.json)$/u,
  ),
);
const Files = Schema.Record({ key: Schema.String, value: Schema.String });
/** Accepts only complete directory snapshots with known paths. */
export const decodeUpdate = Schema.decodeUnknown(
  Schema.Struct({
    parent: Schema.String.pipe(Schema.pattern(/^[1-9]\d{0,18}$/u)),
    files: Files.pipe(
      Schema.filter((files) => Object.keys(files).every(Schema.is(path))),
    ),
    note: Schema.optional(Schema.String.pipe(Schema.maxLength(2000))),
  }),
  { onExcessProperty: "error" },
);

interface Revision {
  readonly revision: string;
  readonly parent: string | null;
  readonly note: string | null;
  readonly files: typeof Files.Type;
}

/** Restores the file groups the server reads at startup. */
export function contents(
  files: Revision["files"],
  revision: string,
): Directory {
  const result = {
    norms: new Map<string, string>(),
    rules: new Map<string, string>(),
    signatures: new Map<string, string>(),
    revision,
  };
  for (const [key, text] of Object.entries(files).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const slash = key.indexOf("/");
    const name = key.slice(slash + 1, key.lastIndexOf("."));
    const folder = key.slice(0, slash);
    if (folder === "norms" || folder === "rules" || folder === "signatures") {
      result[folder].set(name, text);
    }
  }
  return result;
}

/** A parent can have only one successor, including the initial publication. */
export const revisions = Effect.fn("revisions")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS sharness_revisions (
    revision bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    parent bigint UNIQUE REFERENCES sharness_revisions(revision),
    files jsonb NOT NULL, note text, created_at_ms bigint NOT NULL
  )`.pipe(Effect.mapError(databaseError));
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS sharness_initial_revision ON
    sharness_revisions ((parent IS NULL)) WHERE parent IS NULL`.pipe(
    Effect.mapError(databaseError),
  );
  const current = sql<Revision>`SELECT revision::text, parent::text, files, note
    FROM sharness_revisions r ORDER BY r.revision DESC LIMIT 1`.pipe(
    Effect.mapError(databaseError),
    Effect.map((rows) => rows[0]),
  );
  const history =
    sql`SELECT revision::text, parent::text, note, created_at_ms::text
    FROM sharness_revisions r ORDER BY r.revision DESC`.pipe(
      Effect.mapError(databaseError),
    );

  function publish(
    parent: string | null,
    files: Revision["files"],
    note?: string,
  ) {
    return sql<Revision>`INSERT INTO sharness_revisions (parent, files, note, created_at_ms)
      VALUES (${parent},${JSON.stringify(files)}::jsonb,${note ?? null},(extract(epoch from clock_timestamp()) * 1000)::bigint)
      ON CONFLICT DO NOTHING RETURNING revision::text, parent::text, files, note`.pipe(
      Effect.mapError(databaseError),
      Effect.map((rows) => rows[0]),
    );
  }
  return {
    current,
    published: sql<{
      revision: string;
    }>`SELECT revision::text FROM sharness_revisions r ORDER BY r.revision DESC LIMIT 1`.pipe(
      Effect.mapError(databaseError),
      Effect.map((rows) => rows[0]?.revision),
    ),
    history,
    publish,
    seed: (directory: Directory) =>
      publish(null, snapshot(directory), directory.revision),
  };
});

function snapshot(directory: Directory) {
  const files: Record<string, string> = {};
  for (const folder of ["norms", "rules", "signatures"] as const) {
    const extension = folder === "norms" ? "lisp" : "json";
    for (const [name, text] of directory[folder]) {
      files[folder + "/" + name + "." + extension] = text;
    }
  }
  return files;
}

function databaseError() {
  return "Could not access Social Harness configuration history.";
}
