/** @file A PostgreSQL schema of its own for each test, on the server `SHARNESS_PG_TEST_URL` names, and an event store on one. */

import { SqlClient } from "@effect/sql";
import * as PgClient from "@effect/sql-pg/PgClient";
import { Config, Context, Effect, Layer, Redacted } from "effect";
import { randomBytes } from "node:crypto";
import { createEventStore } from "../../src/database.js";

const serverUrl = Config.redacted("SHARNESS_PG_TEST_URL").pipe(
  Effect.catchTag("ConfigError", () =>
    Effect.dieMessage(
      "Tests that use a database need a PostgreSQL server: start one, for example with `docker run --detach --publish 127.0.0.1:5432:5432 --env POSTGRES_HOST_AUTH_METHOD=trust postgres:17`, and set SHARNESS_PG_TEST_URL to a login on it that can create schemas, for example postgres://postgres@127.0.0.1:5432/postgres.",
    ),
  ),
);

/** An event store on a test database of its own, and the connection to that database. */
export const openTestStore = Effect.fn("openTestStore")(function* () {
  const { sql } = yield* openTestDatabase();
  const opening = createEventStore();
  const store = yield* Effect.provideService(opening, SqlClient.SqlClient, sql);
  return { sql, store };
}, Effect.orDie);

/**
 * Creates an empty schema that only the caller's scope uses and connects to
 * it as the login of `SHARNESS_PG_TEST_URL`; closing the scope drops the
 * schema. `url` reaches the same schema from another connection or process.
 */
export const openTestDatabase = Effect.fn("openTestDatabase")(function* () {
  const schema = `test_${randomBytes(8).toString("hex")}`;
  const serverLogin = yield* serverUrl;
  const located = new URL(Redacted.value(serverLogin));
  located.searchParams.set(
    "options",
    `-c search_path=${schema} -c synchronous_commit=off`,
  );
  const url = Redacted.make(located.href);
  const connection = yield* Layer.build(PgClient.layer({ url }));
  const sql = Context.get(connection, SqlClient.SqlClient);
  yield* sql`CREATE SCHEMA ${sql(schema)}`;
  yield* Effect.addFinalizer(() =>
    sql`DROP SCHEMA ${sql(schema)} CASCADE`.pipe(Effect.orDie),
  );
  return { url, sql };
}, Effect.orDie);
