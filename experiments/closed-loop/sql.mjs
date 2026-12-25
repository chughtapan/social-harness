// Runs one SQL statement against a PostgreSQL URL and prints the rows as JSON.
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const pg = require("../../node_modules/.pnpm/pg@8.20.0/node_modules/pg");
const [url, statement] = process.argv.slice(2);
const client = new pg.Client(url);
await client.connect();
const result = await client.query(statement);
console.log(JSON.stringify(result.rows ?? []));
await client.end();
