/** @file Connects a local MCP host to Juniper Lane, keeping PAP sessions and device grants in memory. */
import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  AuthorizationStateStores,
  buildPapReactor,
  ConversationClient,
  DelegatedSessionSigner,
  DeviceSignInClient,
  InMemoryDelegatedKeys,
  newSessionId,
  PapSession,
  SessionFetchClient,
  SessionSigners,
  Signers,
  TokenStores,
} from "@datalayer/personal-agent-protocol";
import { JoseSigner } from "@datalayer/personal-agent-protocol/server";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const origin = process.env.DEVICE_ORIGIN;
if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin ?? ""))
  throw new Error("Set DEVICE_ORIGIN to the local PAP server.");
const issuer = "https://verify.example";
const endpoint = issuer + "/poppy/conversations";
const clientId = "https://assistant.example/agent.json";
const tenantId = "demo";

// Pin transport to loopback while signing the canonical HTTPS requests.
async function localFetch(input, init) {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin !== issuer) throw new Error("Unexpected PAP issuer.");
  return fetch(origin + url.pathname + url.search, {
    method: request.method,
    headers: request.headers,
    redirect: "error",
    body: request.body ? await request.arrayBuffer() : undefined,
    signal: request.signal,
  });
}

function memory() {
  const values = new Map();
  return {
    async put(id, value) {
      values.set(id, value);
    },
    async get(id) {
      return values.get(id);
    },
    async delete(id) {
      values.delete(id);
    },
    async take(id) {
      const value = values.get(id);
      values.delete(id);
      return value;
    },
  };
}
const signer = new JoseSigner({
  privateKey: createPrivateKey(readFileSync(process.env.VISITOR_KEY)),
  keyId: "visitor",
  algorithm: "ES256",
});
const reactor = buildPapReactor({ fetch: localFetch }, [
  {
    name: "visitor",
    version: "1",
    contributes: [
      { point: Signers, value: signer, options: { id: "client" } },
      {
        point: SessionSigners,
        value: new DelegatedSessionSigner({
          signer,
          custody: new InMemoryDelegatedKeys(),
        }),
        options: { id: "visitor" },
      },
      {
        point: AuthorizationStateStores,
        value: memory(),
        options: { id: "pending" },
      },
      { point: TokenStores, value: memory(), options: { id: "tokens" } },
    ],
  },
]);
const session = new PapSession({
  sid: newSessionId(),
  sub: newSessionId(),
  clientId,
  tenantId,
  issuer,
  protocolVersion: "1.0",
});
const visitor = new ConversationClient({
  reactor,
  transport: new SessionFetchClient({ reactor, fetch: localFetch }),
});
const device = new DeviceSignInClient({ reactor, fetch: localFetch });
const conversations = new Map();

async function begin(scope) {
  const start = await device.begin({
    issuer,
    clientId,
    tenantId,
    scopes: scope.split(" "),
    tokenEndpoint: issuer + "/oauth/token",
    deviceAuthorizationEndpoint: issuer + "/oauth/device",
    organization: { name: "Social Harness", domain: "verify.example" },
  });
  const path = "/device?user_code=" + encodeURIComponent(start.userCode);
  if (start.verificationUriComplete !== issuer + path)
    throw new Error("Unexpected device URL.");
  return {
    reference: start.reference,
    display: {
      organization: start.organizationName,
      domain: start.organizationDomain,
      url: origin + path,
      code: start.userCode,
      expires_at: start.expiresAt,
      instructions:
        "Show the person this link and matching code. Do not open it yourself. Wait for them to return, then call read_events.",
    },
  };
}

async function exchange(state, text) {
  const options = {
    session,
    token: state.token,
    cursor: state.cursor,
    wait: 5,
  };
  const message = { author: { type: "agent" }, text };
  let page;
  if (!state.id) {
    page = await visitor.start(endpoint, message, options);
    state.id = page.conversation_id;
    conversations.set(state.id, state);
  } else if (text) {
    page = await visitor.send(endpoint, state.id, message, {
      ...options,
      asOfCursor: state.cursor,
    });
  } else {
    page = await visitor.readEvents(endpoint, state.id, options);
  }
  const events = [...(page.events ?? [])];
  if (!page.events || page.working || page.has_more) {
    page = await visitor.readUntilDone(endpoint, state.id, {
      ...options,
      cursor: page.cursor ?? state.cursor,
    });
    events.push(...page.events);
  }
  const request = events.findLast((event) => event.type === "authorization");
  if (request && !page.closed) state.pending = await begin(request.scope);
  state.cursor = page.cursor;
  return {
    conversation_id: state.id,
    events,
    closed: page.closed,
    verification: state.pending?.display,
  };
}

async function turn(name, args) {
  if (name === "start_conversation") return exchange({}, args.text);
  const state = conversations.get(args.conversation_id);
  if (!state || state.busy) throw new Error("Unknown or busy conversation.");
  state.busy = true;
  try {
    if (!state.pending) return await exchange(state, args.text);
    const waiting = {
      conversation_id: state.id,
      verification: state.pending.display,
    };
    if (name !== "read_events") return waiting;
    let grant;
    try {
      grant = await device.poll(state.pending.reference);
    } catch (error) {
      if (!["access_denied", "expired_token"].includes(error.code)) throw error;
      state.pending = undefined;
      return { conversation_id: state.id, status: error.code };
    }
    if (grant.status === "pending")
      return { ...waiting, retry_at: grant.retryAt };
    state.pending = undefined;
    if (grant.missingScopes.length)
      return { conversation_id: state.id, status: "insufficient_scope" };
    state.token = grant.token;
    // The original request was accepted. Never replay its text, even if this send fails.
    return await exchange(state, "Continue the verified request.");
  } finally {
    state.busy = false;
  }
}

const server = new Server(
  { name: "juniper", version: "1.0.0" },
  {
    capabilities: { tools: {} },
    instructions:
      "Show both sides of the conversation. When verification is required, show the organization, domain, link and code to the user. Never complete their verification. Resume via read_events only when they return.",
  },
);
const tools = [
  ["start_conversation", "Ask Juniper Lane a new question.", ["text"]],
  [
    "send_message",
    "Continue an existing conversation with Juniper Lane.",
    ["conversation_id", "text"],
  ],
  [
    "read_events",
    "Read replies and resume a pending verification after the user returns.",
    ["conversation_id"],
  ],
].map(([name, description, required]) => ({
  name,
  description,
  inputSchema: {
    type: "object",
    required,
    additionalProperties: false,
    properties: Object.fromEntries(
      required.map((key) => [key, { type: "string", minLength: 1 }]),
    ),
  },
}));
server.setRequestHandler("tools/list", () => ({ tools }));
server.setRequestHandler("tools/call", async ({ params }) => {
  const tool = tools.find((item) => item.name === params.name);
  const args = params.arguments ?? {};
  try {
    if (
      !tool ||
      !tool.inputSchema.required.every(
        (key) => typeof args[key] === "string" && args[key].trim(),
      ) ||
      Object.keys(args).some((key) => !tool.inputSchema.required.includes(key))
    )
      throw new Error("Invalid tool arguments.");
    const response = await turn(tool.name, args);
    return { content: [{ type: "text", text: JSON.stringify(response) }] };
  } catch (error) {
    const code = /^[a-z_]+$/.test(error.code) ? error.code : "unconfirmed";
    return {
      isError: true,
      content: [
        {
          type: "text",
          text:
            "Juniper Lane request failed (" +
            code +
            "). Do not repeat an unconfirmed request automatically.",
        },
      ],
    };
  }
});
await server.connect(new StdioServerTransport());
