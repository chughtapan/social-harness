// Times the ways a directory change can reach a running daemon, on this machine.
import { spawn, execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const repo = process.argv[2];
const pgUrl = "postgres://postgres@127.0.0.1:54329/postgres";
const require = createRequire(join(repo, "package.json"));
const pg = require(join(repo, "node_modules/.pnpm/pg@8.20.0/node_modules/pg"));
const RUNS = 15;

const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const at = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
  return `median ${at(0.5).toFixed(0)} ms, p90 ${at(0.9).toFixed(0)} ms, max ${s.at(-1).toFixed(0)} ms`;
};

const work = mkdtempSync(join(tmpdir(), "reload-bench-"));
const directory = join(work, "server");
mkdirSync(join(directory, "signatures"), { recursive: true });
cpSync(join(repo, "examples/meetings/norms"), join(directory, "norms"), {
  recursive: true,
});
writeFileSync(
  join(directory, "signatures/haggle.json"),
  JSON.stringify({
    type: "threshold",
    feature: "client-message-type-load",
    messageType: { norm: "alternating-offers", type: "counter-propose" },
    threshold: 12,
  }),
);
writeFileSync(join(directory, "REVISION"), "r1\n");

const env = {
  ...process.env,
  SHARNESS_HOST: "127.0.0.1",
  SHARNESS_ADAPTERS: "mcp",
  SHARNESS_DIRECTORY: directory,
  SHARNESS_MCP_SERVER_AGENT_SUBJECT: "server",
  SHARNESS_MCP_LOCAL_TOKENS: "server=s-token,client=c-token",
  SHARNESS_DATABASE_URL: pgUrl,
  SHARNESS_DECISION_PROVIDER_MODEL: "jev-latest",
  SHARNESS_DECISION_PROVIDER_KEY: "unused-at-start",
};

function coldStart(port) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn("node", [join(repo, "dist/main.js")], {
      env: { ...env, SHARNESS_PORT: String(port) },
    });
    let out = "";
    const onData = (chunk) => {
      out += chunk;
      if (out.includes("sharnessd listening")) {
        const elapsed = performance.now() - started;
        child.kill("SIGTERM");
        child.once("exit", () => resolve(elapsed));
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code) => {
      if (!out.includes("sharnessd listening"))
        reject(new Error(`exit ${code}: ${out}`));
    });
  });
}

function bareNode() {
  const started = performance.now();
  execFileSync("node", ["-e", ""]);
  return performance.now() - started;
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe" });

async function main() {
  // 1. Process restart: a fresh daemon until it listens.
  const starts = [];
  for (let i = 0; i < RUNS; i++) starts.push(await coldStart(4400 + i));
  const nodes = [];
  for (let i = 0; i < RUNS; i++) nodes.push(bareNode());
  console.log(`daemon cold start to listening:   ${stats(starts)}`);
  console.log(`  of which an empty node process: ${stats(nodes)}`);

  // 2. Git as the carrier: commit, push to a bare repository, pull into a second clone.
  const bare = join(work, "origin.git");
  git(work, "init", "-q", "--bare", bare);
  git(directory, "init", "-q", "-b", "main");
  git(directory, "add", ".");
  git(
    directory,
    "-c",
    "user.name=b",
    "-c",
    "user.email=b@b",
    "commit",
    "-qm",
    "r1",
  );
  git(directory, "remote", "add", "origin", bare);
  git(directory, "push", "-q", "origin", "main");
  const serving = join(work, "serving");
  git(work, "clone", "-q", bare, serving);
  const commits = [];
  const pulls = [];
  for (let i = 0; i < RUNS; i++) {
    writeFileSync(join(directory, "REVISION"), `r${i + 2}\n`);
    let started = performance.now();
    git(
      directory,
      "-c",
      "user.name=b",
      "-c",
      "user.email=b@b",
      "commit",
      "-qam",
      `r${i + 2}`,
    );
    git(directory, "push", "-q", "origin", "main");
    commits.push(performance.now() - started);
    started = performance.now();
    git(serving, "pull", "-q", "--ff-only");
    pulls.push(performance.now() - started);
  }
  console.log(`git commit + push (local remote): ${stats(commits)}`);
  console.log(`git pull (local remote):          ${stats(pulls)}`);

  // 3. PostgreSQL as the carrier: write the directory as one row, a listener is notified.
  const writer = new pg.Client(pgUrl);
  const listener = new pg.Client(pgUrl);
  await writer.connect();
  await listener.connect();
  await writer.query(
    "CREATE TABLE IF NOT EXISTS bench_directory (revision text PRIMARY KEY, files jsonb NOT NULL)",
  );
  await writer.query("DELETE FROM bench_directory");
  await listener.query("LISTEN bench_directory");
  const files = Object.fromEntries(
    [
      "alternating-offers",
      "cancel-meeting",
      "client-offers",
      "hold-then-confirm",
      "reschedule-meeting",
      "server-offers",
    ].map((name) => [
      name,
      execFileSync("cat", [
        join(directory, "norms", `${name}.lisp`),
      ]).toString(),
    ]),
  );
  const notifies = [];
  for (let i = 0; i < RUNS; i++) {
    const heard = new Promise((resolve) =>
      listener.once("notification", resolve),
    );
    const started = performance.now();
    await writer.query("BEGIN");
    await writer.query("INSERT INTO bench_directory VALUES ($1, $2)", [
      `r${i}`,
      JSON.stringify(files),
    ]);
    await writer.query("SELECT pg_notify('bench_directory', $1)", [`r${i}`]);
    await writer.query("COMMIT");
    await heard;
    await listener.query(
      "SELECT files FROM bench_directory WHERE revision = $1",
      [`r${i}`],
    );
    notifies.push(performance.now() - started);
  }
  await writer.query("DROP TABLE bench_directory");
  await writer.end();
  await listener.end();
  console.log(`PostgreSQL row + notify + read:   ${stats(notifies)}`);
}

await main();
