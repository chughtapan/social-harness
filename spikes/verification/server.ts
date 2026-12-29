/** @file Serves one local verification walkthrough and its live browser views. */
import {
  createServer,
  request as proxy,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile } from "node:fs/promises";
import { openHarness } from "./protocol/harness.ts";
import { ProviderProblem } from "./protocol/problem.ts";
import { SalonError, startSalon } from "./salon/index.ts";
import { Problem, Run } from "./runtime/run.ts";
import { scenarios } from "./runtime/scenarios.ts";

const host = "127.0.0.1";
const port = Number(process.env.SHARNESS_DEMO_PORT ?? 52841);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error("Choose a valid local port.");
const address = host + ":" + port;
const origin = "http://" + address;
const directory = process.env.SHARNESS_SALON_DIR;
if (!directory && !process.env.SALON_URL)
  throw new Error("Set SHARNESS_SALON_DIR to a prepared Salon checkout.");
const harness = await openHarness();

// Only the private operator process created for this disposable database is reachable.
const socketPath = process.env.SHARNESS_OPERATOR_SOCKET;
const password = process.env.SHARNESS_OPERATOR_PASSWORD;
delete process.env.SHARNESS_OPERATOR_PASSWORD;
const dashboardEnabled = Boolean(socketPath && password);
const dashboardPaths =
  /^\/(?:operator\/|(?:js|styles)\/[\w.-]+|api\/(?:overview|conversations?|alerts|deployment|telemetry|view\/[\w-]+))$/;

function dashboard(url: URL, res: ServerResponse) {
  const path = url.pathname === "/operator/" ? "/" : url.pathname;
  const upstream = proxy(
    {
      socketPath,
      path: path + url.search,
      auth: "operator:" + password,
      headers: { Host: host },
    },
    (reply) => {
      for (const key of ["content-type", "content-security-policy"]) {
        const value = reply.headers[key];
        if (value) res.setHeader(key, value);
      }
      res.writeHead(reply.statusCode ?? 502);
      reply.on("error", () => res.destroy());
      reply.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502).end("Dashboard unavailable.");
  });
  res.on("close", () => upstream.destroy());
  upstream.end();
}

const assets = new Map([
  ["/", "text/html"],
  ["/app.js", "text/javascript"],
  ["/activity.js", "text/javascript"],
  ["/review.js", "text/javascript"],
  ["/styles.css", "text/css"],
]);
type View = { customer: boolean; check?: string; observer?: string };
const observers = new Map<ServerResponse, View>();
let run: Run | undefined;
let working: Promise<void> | undefined;

function state({ customer, check, observer }: View) {
  return JSON.stringify({
    scenarios: customer ? [] : scenarios,
    provider: customer
      ? undefined
      : process.env.SHARNESS_DECISION_PROVIDER_MODEL,
    dashboard: !customer && dashboardEnabled,
    salon: "Juniper Lane",
    run: run?.snapshot(customer, check, observer) ?? null,
  });
}
function publish() {
  for (const [response, customer] of observers)
    response.write("data: " + state(customer) + "\n\n");
}

async function launch(visit: Run) {
  try {
    const { walkthrough } = await import("./runtime/walkthrough.ts");
    const salon = await startSalon(directory ?? "", visit.signal);
    visit.salonProvider = salon.provider;
    publish();
    const outcome = await walkthrough(visit, harness, salon).finally(() =>
      salon.close(),
    );
    visit.end("complete", outcome);
  } catch (error) {
    if (!visit.active) return;
    const message =
      error instanceof Problem ||
      error instanceof SalonError ||
      error instanceof ProviderProblem
        ? error.message
        : "The visit stopped before the next request. Check the local server and try again.";
    console.error("Walkthrough halted.", message);
    visit.end("error", message);
  }
}

async function read(request: IncomingMessage) {
  let size = 0;
  const parts: Buffer[] = [];
  for await (const part of request) {
    size += part.length;
    if (size > 12_000) throw new Problem("Please shorten your response.");
    parts.push(part);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Problem("Expected a JSON object.");
  return parsed as Record<string, unknown>;
}
async function post(path: string, data: Record<string, unknown>) {
  if (path === "/api/run") {
    if (run?.active)
      throw new Problem("Stop the current run before starting a new one.");
    const scenario = scenarios.find((s) => s.id === data.scenario);
    if (!scenario || (data.mode !== "interactive" && data.mode !== "auto"))
      throw new Problem("Choose a scenario and a mode.");
    run = new Run(
      scenario.id,
      data.mode,
      origin,
      publish,
      typeof data.observer === "string" ? data.observer : undefined,
    );
    publish();
    working = launch(run);
    return;
  }
  if (!run?.active || run.id !== data.runId)
    throw new Problem("This run is no longer active.");
  if (path === "/api/action") return run.submit(data);
  if (path === "/api/stop") {
    run.end(
      "stopped",
      "The walkthrough was stopped. Requests already sent to the sandbox may finish there.",
    );
    return;
  }
  throw new Problem("Unknown action.");
}

async function serve(request: IncomingMessage, res: ServerResponse) {
  const { headers, method } = request;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "script-src 'self' https://challenges.cloudflare.com",
      "frame-src https://challenges.cloudflare.com",
      "connect-src 'self' https://challenges.cloudflare.com",
      "style-src 'self'",
      "img-src 'self' data:",
    ].join("; "),
  );
  if (
    headers.host !== address ||
    (headers.origin && headers.origin !== origin)
  ) {
    res.writeHead(403).end();
    return;
  }
  const url = new URL(request.url ?? "/", origin);
  const path = url.pathname;
  const customer = {
    customer: url.searchParams.get("view") === "customer",
    check: url.searchParams.get("check") ?? undefined,
    observer: url.searchParams.get("observer") ?? undefined,
  };
  if (method === "GET") {
    if (dashboardEnabled && dashboardPaths.test(path))
      return dashboard(url, res);
    const type = assets.get(path);
    if (type) {
      const name = path === "/" ? "/index.html" : path;
      const asset = await readFile(new URL("./web" + name, import.meta.url));
      res
        .writeHead(200, { "Content-Type": type + "; charset=utf-8" })
        .end(asset);
      return;
    }
    if (path === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        Connection: "keep-alive",
      });
      observers.set(res, customer);
      res.write("data: " + state(customer) + "\n\n");
      const timer = setInterval(() => res.write(": keepalive\n\n"), 15_000);
      res.on("close", () => {
        clearInterval(timer);
        observers.delete(res);
      });
      return;
    }
    if (path === "/api/state") {
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(state(customer));
      return;
    }
  }
  if (
    method === "POST" &&
    headers.origin === origin &&
    headers["x-verification"] === "1" &&
    headers["content-type"]?.split(";")[0] === "application/json"
  ) {
    await post(path, await read(request));
    res
      .writeHead(200, { "Content-Type": "application/json" })
      .end('{"ok":true}');
    return;
  }
  res.writeHead(404).end();
}
const server = createServer((request, response) => {
  serve(request, response).catch((error) => {
    const message =
      error instanceof Problem
        ? error.message
        : "Couldn’t process this request.";
    response
      .writeHead(error instanceof Problem ? 409 : 400, {
        "Content-Type": "application/json",
      })
      .end(JSON.stringify({ error: message }));
  });
});

let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  run?.end("stopped", "The server is closing.");
  for (const observer of observers.keys()) observer.end();
  server.close();

  await working;
  await harness.dispose();
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.once(signal, () => void close());
server.once("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
  void close();
});
server.listen(port, host, () =>
  console.log("Adaptive verification is ready at " + origin + "/"),
);
