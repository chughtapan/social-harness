/** @file Serves read-only operator views for the local event store. */
import { request as proxy, type ServerResponse } from "node:http";
const host = "127.0.0.1";
// Only the private operator process created for this disposable database is reachable.
const socketPath = process.env.SHARNESS_OPERATOR_SOCKET;
const password = process.env.SHARNESS_OPERATOR_PASSWORD;
delete process.env.SHARNESS_OPERATOR_PASSWORD;
export const dashboardEnabled = Boolean(socketPath && password);
export const dashboardPaths =
  /^\/(?:operator\/|(?:js|styles)\/[\w.-]+|api\/(?:overview|conversations?|alerts|deployment|telemetry|view\/[\w-]+))$/;

export function dashboard(url: URL, res: ServerResponse) {
  const path = url.pathname === "/operator/" ? "/" : url.pathname;
  const upstream = proxy(
    {
      socketPath,
      path: path + url.search,
      auth: "operator:" + password,
      headers: { Host: host },
    },
    (reply) => {
      for (const key of [
        "content-type",
        "content-security-policy",
        "cache-control",
        "referrer-policy",
        "x-content-type-options",
      ]) {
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
