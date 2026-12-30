/** @file Connects a signed personal agent and its user to the same guarded Salon chat. */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createPublicKey, randomUUID } from "node:crypto";
import {
  buildCompany,
  CompanyConfig,
  CompanyAgents,
  ClientResolvers,
  RecordKinds,
} from "@datalayer/personal-agent-protocol/server";
import { dashboardEnabled, dashboardPaths, dashboard } from "../dashboard.ts";
import { openHarness } from "../protocol/harness.ts";
import { humanPage } from "./human.mjs";
import { checks } from "./checks.mjs";
import { startSalon } from "../salon/index.ts";

const host = "127.0.0.1";
const port = Number(process.env.SHARNESS_DEVICE_PORT ?? 52849);
const origin = "http://" + host + ":" + port;
const clientId = "https://assistant.example/agent.json";
const publicKey = process.env.SHARNESS_VISITOR_PUBLIC_KEY;
if (!publicKey)
  throw new Error(
    "Set SHARNESS_VISITOR_PUBLIC_KEY to the visitor public PEM path.",
  );
const jwk = {
  ...createPublicKey(readFileSync(publicKey)).export({ format: "jwk" }),
  kid: "visitor",
  alg: "ES256",
};
if (
  !process.env.SALON_URL &&
  (process.env.SALON_PROVIDER !== "anthropic" ||
    !process.env.SHARNESS_SALON_DIR)
)
  throw new Error("A live Salon is required.");
const harness = await openHarness();
const screen = await humanPage();
if (process.env.SHARNESS_SALON_ENV)
  process.loadEnvFile(process.env.SHARNESS_SALON_ENV);
const salon = await startSalon(process.env.SHARNESS_SALON_DIR ?? "");
delete process.env.ANTHROPIC_API_KEY;
const scopes = Array.from({ length: 48 }, () => "verify:" + randomUUID());
async function respond(turn) {
  const owner = (
    await company.store.get(RecordKinds.conversation, turn.conversationId)
  )?.value.owner;
  if (
    !Array.isArray(owner) ||
    owner[0] !== clientId ||
    !owner[1] ||
    turn.isDirect ||
    turn.author !== "agent" ||
    !turn.text
  )
    return [{ text: "This channel accepts assistant messages only." }];
  try {
    const reply = await gate.respond(turn, owner[1]);
    console.log("Service → assistant", reply.text ?? "Request verification");
    return reply.authorization
      ? [{ text: reply.text }, { authorization: reply.authorization }]
      : [reply];
  } catch (error) {
    console.error(
      "Verification could not continue:",
      error.name,
      error.message?.slice(0, 150),
    );
    return [
      {
        text: "Social Harness could not confirm the outcome. Do not retry automatically.",
      },
    ];
  }
}
const config = new CompanyConfig({
  name: "Social Harness",
  domain: "verify.example",
  oauth: true,
  device: true,
  direct: false,
  operations: false,
  dpopBinding: "off",
  scopes,
  scopeDescriptions: Object.fromEntries(
    scopes.map((s) => [s, "Review this pending Salon message."]),
  ),
  protocolVersions: ["1.0"],
  agentDescription: "Talk with Juniper Lane Salon.",
});
const metadata = {
  client_id: clientId,
  client_name: "Customer assistant",
  jwks_uri: "https://assistant.example/jwks.json",
  token_endpoint_auth_method: "private_key_jwt",
};
const resolver = {
  async resolve(id) {
    if (id !== clientId) throw new Error("Unknown visitor");
    return [metadata, { keys: [jwk] }];
  },
};
const company = buildCompany(config, {
  plugins: [
    {
      name: "handoff",
      version: "1",
      contributes: [
        {
          point: ClientResolvers,
          value: resolver,
          options: { id: "visitor", order: 0 },
        },
        {
          point: CompanyAgents,
          value: { respond },
          options: { id: "verification" },
        },
      ],
    },
  ],
});

const gate = checks({ harness, company, scopes, salon, clientId, screen });
const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (
    req.headers.host !== host + ":" + port ||
    (req.headers.origin && req.headers.origin !== origin)
  )
    return res.writeHead(403).end();
  const url = new URL(req.url, origin);
  if (url.origin !== origin) return res.writeHead(403).end();
  if (
    req.method === "GET" &&
    dashboardEnabled &&
    dashboardPaths.test(url.pathname)
  )
    return dashboard(url, res);
  if (url.pathname === "/device" && req.method === "GET") {
    const target = await gate
      .lookup(url.searchParams.get("user_code"))
      .catch(() => null);
    if (!target)
      return res.writeHead(410).end("This review is no longer available.");
    return res
      .writeHead(302, { Location: target, "Referrer-Policy": "no-referrer" })
      .end();
  }
  if (
    !url.pathname.startsWith("/poppy/conversations") &&
    !["/oauth/device", "/oauth/token"].includes(url.pathname)
  )
    return res.writeHead(404).end();
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length) > 262144) return res.writeHead(413).end();
      chunks.push(chunk);
    }
    const result = await company.handle({
      method: req.method,
      url: config.base + url.pathname + url.search,
      headers: req.headers,
      body: size ? Buffer.concat(chunks).toString() : undefined,
    });
    if (url.pathname === "/oauth/device" && result.status === 200) {
      const code = result.body.user_code;
      try {
        await gate.register(code);
      } catch {
        await company.denyDevice(code);
        return res
          .writeHead(400, { "Content-Type": "application/json" })
          .end(JSON.stringify({ error: "invalid_scope" }));
      }
    }
    res.writeHead(result.status, {
      "Content-Type": "application/json",
      ...result.headers,
    });
    res.end(JSON.stringify(result.body));
  } catch (error) {
    console.error("PAP request failed", error.name);
    res.writeHead(500).end();
  }
});
server.listen(port, host, () =>
  console.log(
    "Live PAP ready.",
    dashboardEnabled ? origin + "/operator/#explore?group=events" : "",
  ),
);
async function stop() {
  server.close();
  await salon.close();
  screen.close();
  await harness.dispose();
}
server.once("error", () => {
  process.exitCode = 1;
  void stop();
});
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"])
  process.once(sig, () => void stop());
