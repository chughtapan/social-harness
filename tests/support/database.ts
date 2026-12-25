/**
 * @file A PostgreSQL schema of its own for each test, on the server `SHARNESS_PG_TEST_URL` names.
 *
 * Start at {@link openTestDatabase}.
 */

import { SqlClient } from "@effect/sql";
import * as PgClient from "@effect/sql-pg/PgClient";
import { Config, Context, Effect, Layer, Redacted } from "effect";
import { randomBytes } from "node:crypto";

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
  return { schema, url, sql };
}, Effect.orDie);

/** The database `openTestDatabase` opens. */
export type TestDatabase = Effect.Effect.Success<
  ReturnType<typeof openTestDatabase>
>;

const serverUrl = Config.redacted("SHARNESS_PG_TEST_URL").pipe(
  Effect.catchTag("ConfigError", () =>
    Effect.dieMessage(
      "Tests that use a database need a PostgreSQL server: start one, for example with `docker run --detach --publish 127.0.0.1:5432:5432 --env POSTGRES_HOST_AUTH_METHOD=trust postgres:17`, and set SHARNESS_PG_TEST_URL to a login on it that can create schemas and roles, for example postgres://postgres@127.0.0.1:5432/postgres.",
    ),
  ),
);

/**
 * Creates a login of `database`'s tables that can read and write rows but can
 * not create objects, as the login a server serves
 * through cannot. Returns the URL that reaches the schema as that login;
 * closing the scope drops it.
 */
export const restrictedLogin = Effect.fn("restrictedLogin")(function* ({
  schema,
  url,
  sql,
}: TestDatabase) {
  const role = `runtime_${schema}`;
  const password = randomBytes(24).toString("hex");
  yield* sql`CREATE ROLE ${sql(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD ${sql.literal("'" + password + "'")}`;
  const dropLogin = Effect.gen(function* () {
    yield* sql`DROP OWNED BY ${sql(role)}`;
    yield* sql`DROP ROLE ${sql(role)}`;
  });
  yield* Effect.addFinalizer(() => Effect.orDie(dropLogin));
  yield* sql`GRANT USAGE ON SCHEMA ${sql(schema)} TO ${sql(role)}`;
  yield* sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${sql(schema)} TO ${sql(role)}`;
  yield* sql`GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${sql(schema)} TO ${sql(role)}`;
  const restricted = new URL(Redacted.value(url));
  restricted.username = role;
  restricted.password = password;
  return Redacted.make(restricted.href);
}, Effect.orDie);
