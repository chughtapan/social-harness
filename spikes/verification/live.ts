/** @file Connects a signed personal agent and its user to the same guarded Salon chat. */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createPublicKey } from "node:crypto";
import {
  buildCompany,
  CompanyConfig,
  CompanyAgents,
  ClientResolvers,
  companyRequestListener,
  RecordKinds,
  type CompanyAgent,
} from "@datalayer/personal-agent-protocol/server";
import { dashboardEnabled, dashboardPaths, dashboard } from "./dashboard.ts";
import { openLiveEvents } from "./runtime/live-events.ts";
import { startSalon, SalonError } from "./salon/index.ts";

const host = "127.0.0.1";
const port = 52845;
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
const events = await openLiveEvents(clientId);
if (process.env.SHARNESS_SALON_ENV)
  process.loadEnvFile(process.env.SHARNESS_SALON_ENV);
const salon = await startSalon(process.env.SHARNESS_SALON_DIR ?? "");
delete process.env.ANTHROPIC_API_KEY;
const respond: CompanyAgent["respond"] = async (turn) => {
  const id = turn.conversationId;
  const record = await company.store.get(RecordKinds.conversation, id);
  const owner = record?.value.owner;
  const parent = record?.value.parentId;
  if (
    !Array.isArray(owner) ||
    owner[0] !== clientId ||
    typeof owner[1] !== "string" ||
    turn.isDirect !== (typeof parent === "string") ||
    turn.isDirect !== (turn.author === "human" || !!turn.opening)
  )
    throw new Error("Unexpected PAP conversation");
  const user = owner[1];
  const parentId = typeof parent === "string" ? parent : undefined;
  if (!turn.opening && !turn.text)
    return [{ text: "Please send a text message." }];
  let reply: string;
  if (turn.opening) {
    reply = "What would you like to ask Juniper Lane?";
  } else {
    const text = turn.text!;
    try {
      await events.record(id, user, turn.author, text, parentId);
    } catch {
      return [
        {
          text: "Social Harness could not record the message. It was not sent.",
        },
      ];
    }
    try {
      reply = (await salon.send(parentId ?? id, text)).reply;
    } catch (error) {
      console.error(
        error instanceof SalonError ? error.message : "Salon unavailable.",
      );
      return [
        {
          text: "Social Harness could not confirm this exchange. Do not resend automatically.",
        },
      ];
    }
  }
  try {
    await events.record(id, user, "service", reply, parentId);
  } catch {
    console.error("The reply arrived but could not be recorded.");
  }
  return [{ text: reply }];
};
const config = new CompanyConfig({
  name: "Social Harness",
  domain: "verify.example",
  oauth: false,
  operations: false,
  dpopBinding: "off",
  scopes: [],
  scopeDescriptions: {},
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
  async resolve(id: string) {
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

const pap = companyRequestListener(company, {
  onError: () => console.error("PAP request failed."),
});
const server = createServer((req, res) => {
  if (
    req.headers.host !== host + ":" + port ||
    (req.headers.origin && req.headers.origin !== origin)
  )
    return res.writeHead(403).end();
  const url = new URL(req.url ?? "/", origin);
  if (
    req.method === "GET" &&
    dashboardEnabled &&
    dashboardPaths.test(url.pathname)
  )
    return dashboard(url, res);
  if (url.pathname.startsWith("/poppy/conversations")) return pap(req, res);
  res.writeHead(404).end();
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
  await events.close();
}
server.once("error", () => {
  process.exitCode = 1;
  void stop();
});
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"])
  process.once(sig, () => void stop());
